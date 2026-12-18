import type {
  CreateTaskInput,
  HoldRecord,
  BoardRecord,
} from "../../../coordinator";
import type { CardCase } from "../../card-rules";
import type { Intake } from "../context";
import { HOLD_MARKER, ownerOfTask } from "./hold-message";
import { boardName } from "../../../coordinator";
import { errorMessage } from "../../../substrate/utils/strings";
import { byRules } from "./rules";

export interface GateCheck {
  contentId: string;
  task: CreateTaskInput;
  event: CardCase["event"];
  reserved?: number;
}

export type HoldMessage = Required<Pick<HoldRecord, "reason" | "body">> & {
  ready: false;
};

export type GateResult = HoldMessage | { ready: true; plan?: boolean };

function readyNames(boards: BoardRecord[]) {
  return [...new Set(boards.flatMap((b) => b.settings.ready ?? []))];
}

async function settling(
  ctx: Intake,
  owner: string,
): Promise<HoldMessage | undefined> {
  const waitingFor = await ctx.projects.readyBoardsOf(owner);

  if (!waitingFor.length) {
    return undefined;
  }

  return {
    ready: false,
    reason: "settling",
    body: [
      HOLD_MARKER,
      `This isn't on ${waitingFor.map(boardName).join(" or ")} yet. I'll start once it's in ${readyNames(waitingFor).join(" or ")}, or in a minute if it stays off the board.`,
    ].join("\n"),
  };
}

async function checkPlaces(
  ctx: Intake,
  args: GateCheck,
  gated: BoardRecord[],
): Promise<HoldMessage | { plan: true } | undefined> {
  const owner = ownerOfTask(args.task);

  if (!gated.length) {
    return args.event === "assigned" && owner
      ? settling(ctx, owner)
      : undefined;
  }

  let places;

  try {
    places = await ctx.projects.gatedPlaces(args.contentId, owner);
  } catch (error) {
    ctx.log({
      msg: "kado.board_gate_unverified",
      boards: gated.map((b) => b.board),
      error: errorMessage(error),
    });

    return unreadable(gated);
  }

  return byRules(ctx, args, places);
}

function unreadable(gated: BoardRecord[]): HoldMessage {
  const ready = readyNames(gated);

  return {
    ready: false,
    reason: "unverified",
    body: [
      HOLD_MARKER,
      `I can't read ${gated.map(boardName).join(" or ")} to check this card's column. I'll keep checking${ready.length ? `, and start once it's in ${ready.join(" or ")}` : ""}.`,
    ].join("\n"),
  };
}

async function capacity(
  ctx: Intake,
  { task, reserved = 0 }: GateCheck,
  boards: BoardRecord[],
): Promise<HoldMessage | undefined> {
  const owner = ownerOfTask(task);
  const room = await ownerRoom(ctx, owner);

  if (!room || !(room.used + reserved >= room.limit)) {
    return undefined;
  }

  return fullMessage(boards, room.limit);
}

async function ownerRoom(ctx: Intake, owner?: string) {
  return owner ? await ctx.coordinator?.pools?.drinking(owner) : undefined;
}

function fullMessage(boards: BoardRecord[], limit: number): HoldMessage {
  const column =
    boards.find((b) => b.settings.columns.working)?.settings.columns.working ??
    "My working column";

  return {
    ready: false,
    reason: "full",
    body: [
      HOLD_MARKER,
      `${column} is full: I have ${limit} cards there, two for each of my workers. This stays where it is until one of them finishes, then I'll start.`,
    ].join("\n"),
  };
}

export async function readiness(
  ctx: Intake,
  args: GateCheck,
): Promise<GateResult> {
  const boards = await ctx.projects.boardsFor(args.contentId);

  const gated = boards.filter(
    (b) => b.settings.ready || b.settings.rules?.trim(),
  );

  const held = await checkPlaces(ctx, args, gated);

  if (held && "ready" in held) {
    return held;
  }

  return (await capacity(ctx, args, boards)) ?? { ready: true, ...held };
}
