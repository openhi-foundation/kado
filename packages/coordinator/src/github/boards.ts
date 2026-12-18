import {
  BoardName,
  workflowColumns,
  type BoardSettings,
  type BoardState,
} from "@kado/protocol";
import type { JsonValue } from "@kado/protocol";
import {
  boardName,
  type BoardRecord,
  type Coordinator,
  type HoldRecord,
  type RepositoryRecord,
  type ResolvedBoard,
} from "../coordinator";
import { CoordinatorError } from "../errors";
import { boardOwner } from "../substrate/utils/strings";
import { GitHubError, type GitHubApp } from "./app";

interface Field {
  readonly __typename: string;
  readonly id: string;
  readonly name: string;
  readonly options?: Array<{ id: string; name: string }>;
}

interface Iteration {
  readonly id: string;
  readonly startDate: string;
  readonly duration: number;
}

/** The payload of a `projects_v2_item` webhook, as far as Kado reads it. */
export interface ProjectItemEvent {
  readonly action?: string;
  readonly projects_v2_item?: {
    readonly node_id: string;
    readonly project_node_id: string;
    readonly content_node_id?: string | null;
  };
  /** On "edited": the field that changed and, for single selects, its option. */
  readonly changes?: {
    readonly field_value?: {
      readonly field_node_id?: string;
      readonly to?: { readonly name?: string } | string | null;
    };
  };
}

/**
 * A card that just entered its board's Testing column. `entry` names this
 * entry alone, so the QA it starts runs once however often it's reported.
 */
export interface TestingEntry {
  readonly contentId: string;
  readonly board: string;
  readonly entry: string;
}

/** The entry, when a card's recorded column just became Testing. */
const enteredTesting = (
  board: BoardRecord,
  contentId: string,
  column: string | null | undefined,
  before: { previous?: string | null; previousAt?: string },
): TestingEntry | undefined => {
  const testing = board.settings.columns.testing;
  if (!testing || column !== testing || before.previous === testing) {
    return undefined;
  }
  return {
    contentId,
    board: board.board,
    entry: `${contentId}:${board.board.toLowerCase()}:${before.previousAt ?? "new"}`,
  };
};

export interface BoardSetResult {
  readonly record: BoardRecord;
  /** Cards recorded from the board as it is now. */
  readonly indexed: number;
  /**
   * Cards whose issue or PR the board owner's installation can't read,
   * including ones GitHub leaves out of the listing.
   */
  readonly unreadable: number;
}

const PROJECT = `query($owner: String!, $number: Int!) {
  repositoryOwner(login: $owner) {
    ... on ProjectV2Owner {
      projectV2(number: $number) {
        id
        title
        fields(first: 100) {
          nodes {
            __typename
            ... on ProjectV2FieldCommon { id name }
            ... on ProjectV2SingleSelectField { options { id name } }
          }
        }
      }
    }
  }
}`;

const ITEMS = `query($id: ID!, $after: String) {
  node(id: $id) {
    ... on ProjectV2 {
      items(first: 100, after: $after) {
        totalCount
        nodes {
          id
          content {
            __typename
            ... on Issue { id }
            ... on PullRequest { id }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

const MOVE = `mutation($project: ID!, $item: ID!, $field: ID!, $value: ProjectV2FieldValue!) {
  updateProjectV2ItemFieldValue(
    input: { projectId: $project, itemId: $item, fieldId: $field, value: $value }
  ) { projectV2Item { id } }
}`;

const SPRINT = `query($item: ID!, $field: ID!, $name: String!) {
  item: node(id: $item) {
    ... on ProjectV2Item {
      fieldValueByName(name: $name) {
        ... on ProjectV2ItemFieldIterationValue { iterationId }
      }
    }
  }
  field: node(id: $field) {
    ... on ProjectV2IterationField {
      configuration { iterations { id startDate duration } }
    }
  }
}`;

const OPTIONS = `query($field: ID!) {
  node(id: $field) {
    ... on ProjectV2SingleSelectField { options { id name } }
  }
}`;

const COLUMN = `query($item: ID!, $name: String!) {
  node(id: $item) {
    ... on ProjectV2Item {
      fieldValueByName(name: $name) {
        ... on ProjectV2ItemFieldSingleSelectValue { name }
      }
    }
  }
}`;

/**
 * The column an "edited" event moved a card to, when the board's column field
 * is what changed: the option's name, or null when it was cleared. Undefined
 * when the event says nothing about the column.
 */
const columnChange = (
  event: ProjectItemEvent,
  fieldId: string,
): string | null | undefined => {
  const change = event.changes?.field_value;
  if (event.action !== "edited" || change?.field_node_id !== fieldId) {
    return undefined;
  }
  const to = change.to;
  if (to === null || to === undefined) return null;
  return typeof to === "string" ? to : (to.name ?? null);
};

/** Where a card sits on a board that gates work on ready columns. */
export interface CardPlace {
  readonly board: string;
  /** What people call the board. */
  readonly name: string;
  /** The card's column, or undefined when it has none yet. */
  readonly column?: string;
  readonly ready: ReadonlyArray<string>;
  /** Kado's own later columns (testing, review, blocked) on the board. */
  readonly later?: ReadonlyArray<string>;
  /** How the board's cards are worked, in its own words, when it says. */
  readonly rules?: string;
}

/**
 * A user token for the account people assign issues to. An installation only
 * sees its own organization, so a card whose issue is elsewhere can be read
 * and moved only as a user who is a member of both.
 */
export interface AccountToken {
  /** The current token, or undefined when the account isn't connected. */
  token(): Promise<string | undefined>;
}

export type Query = <T>(
  query: string,
  variables: Record<string, JsonValue>,
) => Promise<T>;

/** GitHub refused the account's token for this card, rather than failing. */
const refused = (error: unknown): boolean =>
  (error instanceof GitHubError && [401, 403, 404].includes(error.status)) ||
  (error instanceof Error &&
    /permission|forbidden|not accessible|could not resolve/i.test(
      error.message,
    ));

/** The iteration whose days include `today` (YYYY-MM-DD), if any. */
export const currentIteration = (
  iterations: ReadonlyArray<Iteration>,
  today: string,
): Iteration | undefined =>
  iterations.find((it) => {
    const start = Date.parse(`${it.startDate}T00:00:00Z`);
    const now = Date.parse(`${today}T00:00:00Z`);
    return now >= start && now < start + it.duration * 86_400_000;
  });

/**
 * The text the agent gets for an issue on these boards: each board's notes,
 * and its ticket rules when it has any.
 */
export const boardNotes = (boards: ReadonlyArray<BoardRecord>): string => {
  const sections = boards.map((b) => {
    const rules = [
      b.settings.issues.labels === "required"
        ? "- Every ticket you write or edit carries labels, picked only from that repository's existing labels. Never create a label."
        : undefined,
      b.settings.issues.type === "required"
        ? "- Every ticket you write or edit has an issue type when its organization defines issue types, picked only from that organization's own types."
        : undefined,
      b.settings.issues.sprint === "current"
        ? `- Tickets you create go in the current ${b.settings.issues.sprintField}.`
        : undefined,
    ].filter(Boolean);
    return [
      `## Board ${b.board}`,
      ...(rules.length ? ["", ...rules] : []),
      ...(b.settings.notes.trim() ? ["", b.settings.notes.trim()] : []),
    ].join("\n");
  });
  return sections.join("\n\n");
};

/**
 * Project boards Kado follows. A board belongs to one account but can hold
 * issues from others, so everything here acts through the board owner's
 * installation, and cards are found from `projects_v2_item` events rather
 * than from the issue.
 */
export class GitHubBoards {
  public constructor(
    private readonly app: GitHubApp,
    private readonly coordinator: Coordinator,
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
    private readonly today: () => string = () =>
      new Date().toISOString().slice(0, 10),
    private readonly account?: AccountToken,
  ) {}

  /**
   * How to read and change a board's cards for an issue in `owner`: the
   * board owner's installation for its own issues, the account's token for
   * other organizations', or undefined when neither can.
   */
  public async queryFor(
    board: BoardRecord,
    owner: string | undefined,
  ): Promise<{ query: Query; asAccount: boolean } | undefined> {
    const projectOwner = boardOwner(board.board);
    if (!owner || owner.toLowerCase() === projectOwner.toLowerCase()) {
      const installationId = await this.app.installationFor(projectOwner);
      return {
        query: (q, v) => this.app.graphql(installationId, q, v),
        asAccount: false,
      };
    }
    const token = await this.account?.token();
    if (!token) return undefined;
    return {
      query: (q, v) => this.app.graphqlAs(token, q, v),
      asAccount: true,
    };
  }

  /**
   * Boards with a card for this issue that Kado can't move: the issue is in
   * another organization and no account token is connected.
   */
  public async unmovable(
    contentId: string,
    owner: string,
  ): Promise<Array<string>> {
    const boards = await this.boardsFor(contentId);
    if (boards.length === 0) return [];
    const crossOrg = boards.filter(
      (b) => boardOwner(b.board).toLowerCase() !== owner.toLowerCase(),
    );
    if (crossOrg.length === 0 || (await this.account?.token())) return [];
    return crossOrg.map((b) => b.board);
  }

  /**
   * Check the settings against the board, store them, record its cards.
   * Check-ins are set apart, with checkin_here: settings without one keep
   * the board's, whether they came from a proposal or `kado board set`.
   */
  public async set(
    board: string,
    settings: BoardSettings,
  ): Promise<BoardSetResult> {
    BoardName.parse(board);
    const project = await this.resolve(board, settings);
    const checkin =
      settings.checkin ??
      (await this.coordinator.listBoards()).find(
        (b) => b.board.toLowerCase() === board.toLowerCase(),
      )?.settings.checkin;
    const record = await this.coordinator.putBoard(
      board,
      checkin ? { ...settings, checkin } : settings,
      project,
    );
    const { indexed, unreadable } = await this.backfill(board, project);
    return { record, indexed, unreadable };
  }

  /**
   * Keep the card index current; boards nobody configured are ignored.
   * Returns the card when this event moved it into the Testing column.
   */
  public async onItemEvent(
    event: ProjectItemEvent,
  ): Promise<Array<TestingEntry>> {
    const item = event.projects_v2_item;
    if (!item?.content_node_id) return [];
    const board = (await this.coordinator.listBoards()).find(
      (b) => b.project.projectId === item.project_node_id,
    );
    if (!board) return [];
    if (event.action === "deleted" || event.action === "archived") {
      await this.coordinator.removeBoardItem(item.content_node_id, board.board);
      return [];
    }
    const column = columnChange(event, board.project.fieldId);
    const before = await this.coordinator.putBoardItem(
      item.content_node_id,
      board.board,
      item.node_id,
      column,
    );
    const entered = enteredTesting(board, item.content_node_id, column, before);
    return entered ? [entered] : [];
  }

  /** The board whose column this event moved a card in, if it did. */
  public async columnMovedOn(
    event: ProjectItemEvent,
  ): Promise<string | undefined> {
    const board = (await this.coordinator.listBoards()).find(
      (b) => b.project.projectId === event.projects_v2_item?.project_node_id,
    );
    return board && columnChange(event, board.project.fieldId) !== undefined
      ? board.board
      : undefined;
  }

  /** A repository's conventions, when it has a process file. */
  public repositorySettings(
    name: string,
  ): Promise<RepositoryRecord | undefined> {
    return this.coordinator.getRepository(name);
  }

  public hold(contentId: string): Promise<HoldRecord | undefined> {
    return this.coordinator.getHold(contentId);
  }

  public putHold(hold: Omit<HoldRecord, "updatedAt">): Promise<void> {
    return this.coordinator.putHold(hold);
  }

  public holds(): Promise<Array<HoldRecord>> {
    return this.coordinator.listHolds();
  }

  public removeHold(contentId: string): Promise<boolean> {
    return this.coordinator.removeHold(contentId);
  }

  /** The configured boards an issue or PR has a card on. */
  public async boardsFor(contentId: string): Promise<Array<BoardRecord>> {
    const items = await this.coordinator.boardItems(contentId);
    if (items.length === 0) return [];
    const boards = await this.coordinator.listBoards();
    return boards.filter((b) => items.some((i) => i.board === b.board));
  }

  /** The boards an organization owns that start work only from ready columns. */
  public async readyBoardsOf(owner: string): Promise<Array<BoardRecord>> {
    return (await this.coordinator.listBoards()).filter(
      (b) =>
        boardOwner(b.board).toLowerCase() === owner.toLowerCase() &&
        Boolean(b.settings.ready?.length),
    );
  }

  /**
   * Where an issue's cards sit on the boards that gate work, with ready
   * columns or rules. Empty when none do. Throws when GitHub can't be read.
   */
  public async gatedPlaces(
    contentId: string,
    owner?: string,
  ): Promise<Array<CardPlace>> {
    const items = await this.coordinator.boardItems(contentId);
    if (items.length === 0) return [];
    const boards = await this.coordinator.listBoards();
    const places: Array<CardPlace> = [];
    for (const item of items) {
      const board = boards.find((b) => b.board === item.board);
      const ready = board?.settings.ready;
      const rules = board?.settings.rules?.trim();
      if (!board || (!ready && !rules)) continue;
      const via = await this.queryFor(board, owner);
      let live: string | undefined;
      if (via) {
        try {
          const data = await via.query<{
            node: { fieldValueByName: { name?: string } | null } | null;
          }>(COLUMN, { item: item.itemId, name: board.settings.field });
          live = data.node?.fieldValueByName?.name;
        } catch (error) {
          // A refused account token falls back to the recorded column; the
          // board owner's own installation failing means it can't be read.
          if (!via.asAccount || !refused(error)) throw error;
        }
      }
      places.push({
        board: board.board,
        name: boardName(board),
        // GitHub hides the column of a card whose issue this installation
        // can't read; the last column a webhook reported stands in for it.
        column: live ?? item.column ?? undefined,
        ready: ready ?? [],
        later: [
          board.settings.columns.testing,
          board.settings.columns.review,
          board.settings.columns.blocked,
        ].filter((c): c is string => Boolean(c)),
        ...(rules ? { rules } : {}),
      });
    }
    return places;
  }

  /**
   * The label for a blocked card, when one of the boards the issue is on
   * has a blocked column; undefined when none does.
   */
  public async blockedLabel(contentId: string): Promise<string | undefined> {
    const items = await this.coordinator.boardItems(contentId);
    if (items.length === 0) return undefined;
    const boards = await this.coordinator.listBoards();
    for (const item of items) {
      const board = boards.find((b) => b.board === item.board);
      if (board?.settings.columns.blocked) {
        return board.settings.blockedLabel ?? "blocked";
      }
    }
    return undefined;
  }

  /**
   * Move an issue's cards to the column each board names for this state.
   * Logs and skips board move errors unless `opts.throwOnError` is set
   * (coordinator and board lookup errors still propagate).
   * Returns the cards this moved into a Testing column.
   */
  public async move(
    contentId: string,
    /** "ready": back to the board's first ready column, to wait there. */
    state: BoardState | "ready",
    opts: { throwOnError?: boolean; owner?: string } = {},
  ): Promise<Array<TestingEntry>> {
    const entries: Array<TestingEntry> = [];
    const items = await this.coordinator.boardItems(contentId);
    if (items.length === 0) return entries;
    const boards = await this.coordinator.listBoards();
    for (const item of items) {
      const board = boards.find((b) => b.board === item.board);
      if (!board) continue;
      const via = await this.queryFor(board, opts.owner);
      if (!via) {
        // Another organization's issue, and no account token: people move it.
        this.log({
          msg: "kado.board_move_skipped",
          board: board.board,
          state,
          reason: "cross_org",
        });
        continue;
      }
      try {
        const column = await this.moveOne(via.query, board, item.itemId, state);
        if (column) {
          const before = await this.coordinator.putBoardItem(
            contentId,
            board.board,
            item.itemId,
            column,
          );
          const entered =
            state === "testing"
              ? enteredTesting(board, contentId, column, before)
              : undefined;
          if (entered) entries.push(entered);
        }
      } catch (error) {
        if (via.asAccount && refused(error)) {
          // The account isn't a member of both organizations.
          this.log({
            msg: "kado.board_move_skipped",
            board: board.board,
            state,
            reason: "account_refused",
            error: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        // Reconciling callers retry; delivery logs and carries on.
        if (opts.throwOnError) throw error;
        this.log({
          msg: "kado.board_move_failed",
          board: board.board,
          state,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return entries;
  }

  /**
   * The boards an issue has a card on, with their settings and the column
   * each card was last seen in.
   */
  public async workflowPlaces(
    contentId: string,
  ): Promise<
    Array<{ board: string; settings: BoardSettings; column?: string }>
  > {
    const items = await this.coordinator.boardItems(contentId);
    if (items.length === 0) return [];
    const boards = await this.coordinator.listBoards();
    const places = [];
    for (const item of items) {
      const found = boards.find((b) => b.board === item.board);
      if (found) {
        places.push({
          board: item.board,
          settings: found.settings,
          ...(item.column ? { column: item.column } : {}),
        });
      }
    }
    return places;
  }

  /**
   * Put a card in a column its board's workflow or ready config names, on one
   * board. Returns true if the card moved on GitHub, false if it was already
   * there or skipped for a cross-org card without an account token. Throws
   * when GitHub can't be written, so a handoff that failed is retried.
   */
  public async moveToColumn(
    contentId: string,
    board: string,
    column: string,
    owner?: string,
  ): Promise<boolean> {
    const item = (await this.coordinator.boardItems(contentId)).find(
      (i) => i.board === board,
    );
    const record = (await this.coordinator.listBoards()).find(
      (b) => b.board === board,
    );
    if (!item || !record) {
      throw new CoordinatorError(
        "not_found",
        `${board} has no column "${column}" to move the card to`,
      );
    }
    const via = await this.queryFor(record, owner);
    if (!via) {
      this.log({
        msg: "kado.board_move_skipped",
        board,
        reason: "cross_org",
        column,
      });
      return false;
    }
    let optionId: string | undefined = record.project.options[column];
    if (!optionId && record.settings.ready?.includes(column)) {
      const field = await via.query<{
        node: { options?: Array<{ id: string; name: string }> } | null;
      }>(OPTIONS, { field: record.project.fieldId });
      optionId = field.node?.options?.find((o) => o.name === column)?.id;
    }
    if (!optionId) {
      throw new CoordinatorError(
        "not_found",
        `${board} has no column "${column}" to move the card to`,
      );
    }
    const current = await via.query<{
      node: { fieldValueByName: { name?: string } | null } | null;
    }>(COLUMN, { item: item.itemId, name: record.settings.field });
    const moved = current.node?.fieldValueByName?.name !== column;
    if (moved) {
      await via.query(MOVE, {
        project: record.project.projectId,
        item: item.itemId,
        field: record.project.fieldId,
        value: { singleSelectOptionId: optionId },
      });
    }
    await this.coordinator.putBoardItem(contentId, board, item.itemId, column);
    return moved;
  }

  /** Move one card; returns the column it's now in, if the board has one. */
  private async moveOne(
    query: Query,
    board: BoardRecord,
    itemId: string,
    state: BoardState | "ready",
  ): Promise<string | undefined> {
    const { project, settings } = board;
    if (state === "working" && settings.issues.sprint === "current") {
      await this.fillSprint(query, board, itemId);
    }
    const column =
      state === "ready" ? settings.ready?.[0] : settings.columns[state];
    if (!column) return undefined;
    let optionId: string | undefined = project.options[column];
    if (!optionId && state === "ready") {
      // Boards set up before ready columns were recorded: look it up.
      const field = await query<{
        node: { options?: Array<{ id: string; name: string }> } | null;
      }>(OPTIONS, { field: project.fieldId });
      optionId = field.node?.options?.find((o) => o.name === column)?.id;
    }
    if (!optionId) return undefined;
    // Already there: nothing to write, however often this is asked.
    const current = await query<{
      node: { fieldValueByName: { name?: string } | null } | null;
    }>(COLUMN, { item: itemId, name: settings.field });
    const now = current.node?.fieldValueByName?.name;
    if (now === column) return column;
    // Columns Kado doesn't work in (a Fridge, a Basement, Done) are people's
    // to move cards out of; Kado only moves cards among its own and the
    // ready columns, or onto the board.
    const kados = [
      ...Object.values(settings.columns),
      ...(settings.ready ?? []),
    ].filter(Boolean);
    if (now && !kados.includes(now)) {
      this.log({
        msg: "kado.board_move_skipped",
        board: board.board,
        state,
        reason: "people_column",
        column: now,
      });
      return undefined;
    }
    await query(MOVE, {
      project: project.projectId,
      item: itemId,
      field: project.fieldId,
      value: { singleSelectOptionId: optionId },
    });
    return column;
  }

  private async fillSprint(query: Query, board: BoardRecord, itemId: string) {
    const fieldId = board.project.sprintFieldId;
    if (!fieldId) return;
    const data = await query<{
      item: { fieldValueByName: { iterationId?: string } | null } | null;
      field: { configuration: { iterations: Array<Iteration> } } | null;
    }>(SPRINT, {
      item: itemId,
      field: fieldId,
      name: board.settings.issues.sprintField,
    });
    if (data.item?.fieldValueByName?.iterationId) return;
    const current = currentIteration(
      data.field?.configuration.iterations ?? [],
      this.today(),
    );
    if (!current) return;
    await query(MOVE, {
      project: board.project.projectId,
      item: itemId,
      field: fieldId,
      value: { iterationId: current.id },
    });
  }

  private async resolve(
    board: string,
    settings: BoardSettings,
  ): Promise<ResolvedBoard> {
    const owner = boardOwner(board);
    const number = Number(board.slice(owner.length + 1));
    const installationId = await this.app.installationFor(owner);
    const data = await this.app.graphql<{
      repositoryOwner: {
        projectV2: {
          id: string;
          title?: string;
          fields: { nodes: Array<Field> };
        } | null;
      } | null;
    }>(installationId, PROJECT, { owner, number });
    const project = data.repositoryOwner?.projectV2;
    if (!project) {
      throw new CoordinatorError("not_found", `no project board ${board}`);
    }
    const fields = project.fields.nodes.filter((f) => f?.id);
    const status = fields.find((f) => f.name === settings.field);
    if (status?.__typename !== "ProjectV2SingleSelectField") {
      throw new CoordinatorError(
        "bad_request",
        `${board} has no single-select field "${settings.field}"`,
      );
    }
    const options: Record<string, string> = {};
    if (settings.replenish && !settings.ready?.length) {
      throw new CoordinatorError(
        "bad_request",
        `${board} needs at least one ready column to replenish`,
      );
    }
    for (const column of settings.ready ?? []) {
      const option = status.options?.find((o) => o.name === column);
      if (!option) {
        throw new CoordinatorError(
          "bad_request",
          `"${settings.field}" on ${board} has no ready column "${column}"; it has ${(status.options ?? []).map((o) => `"${o.name}"`).join(", ")}`,
        );
      }
      options[column] = option.id;
    }
    // Columns the board's workflow map or replenish policy names must exist
    // on the board so moves and sweeps never target missing options.
    const named = [
      ...Object.values(settings.columns),
      ...(settings.workflow ? workflowColumns(settings.workflow) : []),
      ...(settings.replenish?.from ?? []),
    ];
    for (const column of named) {
      const option = status.options?.find((o) => o.name === column);
      if (!option) {
        throw new CoordinatorError(
          "bad_request",
          `"${settings.field}" on ${board} has no column "${column}"; it has ${(status.options ?? []).map((o) => `"${o.name}"`).join(", ")}`,
        );
      }
      options[column] = option.id;
    }
    let sprintFieldId: string | undefined;
    if (settings.issues.sprint === "current") {
      const sprint = fields.find((f) => f.name === settings.issues.sprintField);
      if (sprint?.__typename !== "ProjectV2IterationField") {
        throw new CoordinatorError(
          "bad_request",
          `${board} has no iteration field "${settings.issues.sprintField}"`,
        );
      }
      sprintFieldId = sprint.id;
    }
    return {
      projectId: project.id,
      ...(project.title ? { title: project.title } : {}),
      fieldId: status.id,
      options,
      ...(sprintFieldId ? { sprintFieldId } : {}),
    };
  }

  private async backfill(board: string, project: ResolvedBoard) {
    const installationId = await this.app.installationFor(boardOwner(board));
    let indexed = 0;
    let unreadable = 0;
    let seen = 0;
    let total = 0;
    let after: string | null = null;
    do {
      const data: {
        node: {
          items: {
            totalCount: number;
            nodes: Array<{
              id: string;
              content: { __typename: string; id?: string } | null;
            }>;
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        } | null;
      } = await this.app.graphql(installationId, ITEMS, {
        id: project.projectId,
        after,
      });
      const items = data.node?.items;
      if (!items) break;
      total = items.totalCount;
      seen += items.nodes.length;
      for (const item of items.nodes) {
        if (item.content?.id) {
          await this.coordinator.putBoardItem(item.content.id, board, item.id);
          indexed++;
        } else if (item.content?.__typename !== "DraftIssue") {
          unreadable++;
        }
      }
      after = items.pageInfo.hasNextPage ? items.pageInfo.endCursor : null;
    } while (after);
    // Cards on issues from accounts the board owner's installation can't see
    // are left out of the listing altogether; only the total counts them.
    return { indexed, unreadable: unreadable + Math.max(0, total - seen) };
  }
}
