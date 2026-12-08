import { isTerminal } from "@kado/protocol";
import {
  compareCheckin,
  dmText,
  groupByPerson,
  unansweredNudges,
  URGENT_REASONS,
  type UrgentReason,
} from "../checkins/changes";
import {
  isWorkingTime,
  isWorkingTimeFor,
  localTime,
  workingDaysSince,
} from "../checkins/hours";
import {
  closeWithEvidence,
  draftLimitRequest,
  limitItem,
  limitStatus,
  readyToRelease,
} from "../checkins/pm";
import type { Coordinator, PullRequestRecord } from "../coordinator";
import type { OrgMemoryProvider } from "../memory-provider";
import {
  conversationOf,
  Refused,
  trim,
  type AssistantContext,
  type Tool,
} from "./assistant";
import { parseRef, type AssistantGitHub } from "./github";
import { asksToMerge, mergeReadiness } from "./readiness";
import {
  forSlack,
  refsToFix,
  unlinkedMessage,
  workspaceRepositories,
} from "../slack/api";

// REST can't change a PR's draft state; GraphQL can.
const TO_READY = `mutation($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) {
    pullRequest { isDraft }
  }
}`;

/** Nudges one check-in may send, and working days between nudges on one item. */
export const NUDGES_PER_CHECKIN = 5;
export const NUDGE_EVERY_WORKING_DAYS = 2;
/** The column Kado never works in, where cards wait on something else. */
const FRIDGE = "fridge";
/** Deployments that count as evidence. */
const PRODUCTION = /^prod(uction)?$/i;
/** Times a check-in may restart Kado's own work on one issue. */
export const MAX_RETRIES = 2;

const str = (description: string) => ({ type: "string", description });
/** Boards go by their names; "owner/number" works too. */
const BOARD = "the board's name, as people call it (or owner/number)";
const object = (
  properties: Record<string, unknown>,
  required: Array<string> = [],
) => ({ type: "object", properties, required });
const logins = (description: string) => ({
  type: "array",
  items: { type: "string" },
  description,
});

/**
 * Tools for keeping work moving, like a teammate would: see where every card
 * stands, read what's been said, and nudge, ask for reviews or restart
 * Kado's own work. Everything that acts is limited in code: followed
 * boards only, working hours only, a few nudges per check-in and one per
 * item every couple of working days.
 */
export const checkinTools = (deps: {
  readonly github: AssistantGitHub;
  readonly coordinator: Coordinator;
  readonly memory?: OrgMemoryProvider;
  readonly now?: () => Date;
  /** Send a DM to a Slack person. */
  readonly direct?: (
    team: string,
    user: string,
    text: string,
  ) => Promise<string>;
}): Array<Tool> => {
  const { github, coordinator } = deps;
  const now = deps.now ?? (() => new Date());
  const asWho = (c: AssistantContext) => (c.checkin ? null : c.login);

  /** Whether a login administers the Kado org of a GitHub organization. */
  const isAdminOf = async (owner: string, login: string | undefined) => {
    if (!login) return false;
    const scope = await coordinator.kadoOrgFor({ githubOwner: owner });
    if (coordinator.kadoOrgs.isAdmin(scope, login)) return true;
    try {
      await github.requireOrgOwner(owner, login);
      return true;
    } catch {
      return false;
    }
  };

  /** The item must be on a board Kado follows, in this workspace. */
  const followed = async (c: AssistantContext, ref: string) => {
    const { owner, repo, number } = parseRef(ref);
    github.visibleOwner(c.owners, owner);
    if (!c.checkin) {
      await github.requireRole(`${owner}/${repo}`, c.login, "read");
    }
    const issue = await github.issue(ref);
    const boards = new Set(
      (await coordinator.listBoards()).map((b) => b.board),
    );
    const on = (await coordinator.boardItems(issue.node_id)).filter((i) =>
      boards.has(i.board),
    );
    if (on.length === 0) {
      throw new Refused(`${ref} isn't on a board Kado follows`);
    }
    return { owner, repo, number, nodeId: issue.node_id, state: issue.state };
  };

  const readinessOf = (ref: string, c: AssistantContext) =>
    mergeReadiness(github, ref, c.owners);

  /** Nobody is told a PR is ready to merge unless GitHub would take it. */
  const refuseUnreadyMerge = async (
    item: string,
    text: string,
    c: AssistantContext,
  ) => {
    if (!asksToMerge(text)) return;
    const ready = await readinessOf(item, c).catch(() => undefined);
    if (!ready) {
      throw new Refused(
        `${item} isn't a PR Kado can check, so it can't be called ready to merge`,
      );
    }
    if (!ready.ready) {
      throw new Refused(
        `${item} isn't ready to merge: ${ready.blockers.map((b) => b.detail).join("; ")}. Ask for the human step in the way instead, with its link`,
      );
    }
  };

  /** Every open card on a board with where Kado stands on it. */
  const overview = async (
    board: string,
    c: AssistantContext,
    only?: string,
  ) => {
    let items = (await github.items(board, asWho(c))).filter(
      (i) => !i.archived && i.state !== "CLOSED" && i.state !== "MERGED",
    );
    if (only) {
      const col = only.toLowerCase();
      items = items.filter((i) =>
        Object.values(i.columns).some((v) => v.toLowerCase() === col),
      );
    }
    const cards = [];
    for (const item of items.slice(0, 60)) {
      const kado: Record<string, unknown> = {};
      if (item.contentId) {
        const task = await coordinator.taskForConversation(
          `github:${item.contentId}`,
        );
        if (task) {
          const last = await coordinator.getAssignment(
            task.assignmentIds.at(-1)!,
          );
          kado.run = last
            ? {
                state: last.state,
                ...(last.reason ? { reason: last.reason } : {}),
                updatedAt: last.updatedAt,
                finished: isTerminal(last.state),
              }
            : "none";
          // A worker that gave up, or a stop the Lead couldn't resolve.
          if (task.urgent) {
            kado.urgent = {
              kind: task.urgent.kind,
              reason: task.urgent.reason,
              since: task.urgent.at,
            };
          }
          if (task.waiting?.on?.length) {
            kado.waitingOn = task.waiting.on;
          } else if (task.waiting) {
            kado.waitingForAnswer = true;
          }
          if (task.pullRequestNumber) kado.pr = task.pullRequestNumber;
        }
      }
      if (item.kind === "PullRequest" && item.issue) {
        const { owner, repo, number } = parseRef(item.issue);
        const pr = await coordinator.getPullRequest(`${owner}/${repo}`, number);
        if (pr) {
          kado.kadosPr = true;
          if (pr.applied) kado.phase = pr.applied.phase;
          if (pr.fix) kado.fix = pr.fix.state;
          if (pr.followUp?.pending.length) {
            kado.feedbackWaiting = pr.followUp.pending.length;
          }
          if (pr.followUp?.paused) kado.leftToPeople = true;
        }
      }
      if (item.issue) {
        const done = await coordinator.getCheckinItem(item.issue);
        if (done.lastNudgeAt) kado.lastNudgeAt = done.lastNudgeAt;
      }
      const { itemId: _i, contentId: _c, ...card } = item;
      cards.push({ ...card, kado });
    }
    return { items, cards };
  };

  /**
   * The facts a card's move is judged by, not the model's wording: its
   * column, run, PR validation and who it waits on.
   */
  const factsOf = (card: Record<string, any>): string => {
    const kado = (card.kado ?? {}) as Record<string, any>;
    return JSON.stringify([
      Object.entries(card.columns ?? {}).sort(),
      card.state ?? null,
      kado.run?.state ?? kado.run ?? null,
      kado.run?.reason ?? null,
      [...(kado.waitingOn ?? [])].sort(),
      kado.waitingForAnswer ?? false,
      kado.kadosPr ?? false,
      kado.phase ?? null,
      kado.fix ?? null,
      kado.feedbackWaiting ?? 0,
      kado.leftToPeople ?? false,
      kado.urgent?.kind ?? null,
    ]);
  };

  return [
    {
      spec: {
        name: "board_overview",
        description:
          "Every open card on a board with where Kado stands on it: its run (queued, running, waiting for an answer or on other issues and PRs to land, finished or none), its PR's validation and fix state, feedback waiting, and when Kado last nudged anyone. Start a check-in here.",
        inputSchema: object(
          {
            board: str(BOARD),
            column: str("only cards in this column"),
          },
          ["board"],
        ),
      },
      run: async (input, c) => {
        const board = String(input.board);
        github.visibleOwner(c.owners, board.split("/")[0]);
        const { items, cards } = await overview(
          board,
          c,
          input.column ? String(input.column) : undefined,
        );
        // Near its share of the budget the Lead does less, and the check-in says so.
        const lead = await coordinator
          .leadSpend(board.split("/")[0])
          .catch(() => undefined);
        return {
          board,
          total: items.length,
          cards,
          ...(lead?.near || lead?.over
            ? {
                lead: {
                  note: lead.over
                    ? "The Lead has used its share of the monthly budget: it answers nothing and reads no PRs until the month turns or the share is raised."
                    : "The Lead is near its share of the monthly budget: it answers questions but skips sweeps and PR reviews.",
                  spentUsd: Math.round(lead.spentUsd * 100) / 100,
                  budgetUsd: Math.round(lead.budgetUsd * 100) / 100,
                },
              }
            : {}),
        };
      },
    },
    {
      spec: {
        name: "checkin_changes",
        description:
          "Compare the cards you found with what the last check-in on this board reported, and remember them for the next one. Pass every open card worth reporting: its item, its state in a few words and the GitHub logins it's waiting on. Returns what's new, moved, resolved and unchanged, who each ask is waiting on (one entry per person) and whether this is the first check-in of the day. When `silent` is true, say nothing new: your final message is the nothing-to-report line. Say only what changed; on the first check-in of the day, give the full picture.",
        inputSchema: object(
          {
            board: str(BOARD),
            items: {
              type: "array",
              items: object(
                {
                  item: str("owner/repo#number"),
                  state: str("where it stands, in a few words"),
                  waitingOn: logins("GitHub logins it's waiting on, if any"),
                },
                ["item", "state"],
              ),
            },
          },
          ["board", "items"],
        ),
      },
      run: async (input, c) => {
        if (!c.checkin) throw new Refused("only a check-in keeps its report");
        const board = String(input.board);
        github.visibleOwner(c.owners, board.split("/")[0]);
        const items = ((input.items as Array<Record<string, unknown>>) ?? [])
          .map((i) => ({
            item: String(i.item),
            state: String(i.state ?? ""),
            waitingOn: ((i.waitingOn as Array<unknown>) ?? []).map((p) =>
              String(p).replace(/^@/, ""),
            ),
          }))
          .slice(0, 200);
        // Moved is judged by the board's facts; the wording is for display.
        const cards = new Map(
          (await overview(board, c).catch(() => ({ cards: [] }))).cards.map(
            (card: any) => [String(card.issue ?? "").toLowerCase(), card],
          ),
        );
        const withFacts = items.map((i) => {
          const card = cards.get(i.item.toLowerCase());
          return card ? { ...i, facts: factsOf(card) } : i;
        });
        // Nobody is told a PR is ready to merge unless GitHub would take it.
        for (const i of items) {
          await refuseUnreadyMerge(i.item, i.state, c);
        }
        const at = now();
        const hours = await coordinator.getOrgSettings(board.split("/")[0]);
        const day = localTime(at, hours.timeZone).date;
        const previous = await coordinator.getCheckinReport(board);
        const changes = compareCheckin(previous, withFacts, day);
        const report = { board, day, items: withFacts, at: at.toISOString() };
        // Kept once the check-in posts, so a failed run doesn't hide the
        // full picture from the next one.
        if (c.assignmentId) {
          await coordinator.putPendingCheckinReport(c.assignmentId, report);
        } else {
          await coordinator.putCheckinReport(report);
        }
        const reported = changes.first
          ? withFacts
          : [...changes.new, ...changes.moved.map((m) => m.after)];
        // Remember who was asked, so their reply (channel or DM) counts.
        const groups = groupByPerson(reported);
        const found = await coordinator.slackMentions(
          c.team,
          groups.map((g) => g.person),
        );
        for (const g of groups) {
          const who = found.get(g.person.toLowerCase());
          if (who) await coordinator.addCheckinAsks(c.team, who.user, g.items);
        }
        return {
          ...changes,
          unchanged: changes.first
            ? changes.unchanged
            : changes.unchanged.length,
          waitingOn: groups,
        };
      },
    },
    {
      spec: {
        name: "urgent_dm",
        description:
          "DM one person about urgent items, on top of the channel line. Urgent means: it blocks a release or prod; a security fix has red CI; a run stopped waiting on their answer; or they've been nudged twice with no reply. Put all of one person's urgent items in one call: at most one DM per person per check-in, and only in their working hours (pass their timeZone if you know it from kado-notes). The DM says what's needed, your pick and the link, nothing else. Their reply counts the same as a reply in the channel.",
        inputSchema: object(
          {
            person: str("GitHub login"),
            taskId: str("the stopped run waiting on them, if any"),
            timeZone: str("their IANA time zone, if it differs from the org's"),
            items: {
              type: "array",
              items: object(
                {
                  item: str("owner/repo#number"),
                  reason: { type: "string", enum: [...URGENT_REASONS] },
                  ask: str("what's needed from them, as a question"),
                  pick: str('what you\'d do, e.g. "bump it"'),
                  url: str(
                    "link to what they act on: for a merge, review or answer on a PR, the PR itself (its /pull/ URL), not the run's issue",
                  ),
                  title: str("the item's title"),
                },
                ["item", "reason", "ask", "pick", "url"],
              ),
            },
          },
          ["person", "items"],
        ),
      },
      run: async (input, c) => {
        if (!c.checkin) throw new Refused("only a check-in sends these DMs");
        const person = String(input.person).replace(/^@/, "");
        const items = ((input.items as Array<Record<string, unknown>>) ?? [])
          .slice(0, 10)
          .map((i) => ({
            item: String(i.item),
            reason: String(i.reason) as UrgentReason,
            ask: String(i.ask ?? ""),
            pick: String(i.pick ?? ""),
            url: String(i.url ?? ""),
            ...(i.title ? { title: String(i.title) } : {}),
          }));
        if (!items.length) throw new Refused("name what's urgent");
        if (!deps.direct) throw new Refused("DMs aren't set up here");
        for (const i of items) {
          await refuseUnreadyMerge(`${i.item}`, `${i.ask} ${i.pick}`, c);
          if (!URGENT_REASONS.includes(i.reason)) {
            throw new Refused(`${i.item} isn't urgent: ${i.reason}`);
          }
          if (!i.ask || !i.pick || !i.url) {
            throw new Refused(`${i.item} needs an ask, your pick and a link`);
          }
          const { owner, repo, number } = parseRef(i.item);
          github.visibleOwner(c.owners, owner);
          const link = new RegExp(
            `^https://github\\.com/${owner}/${repo}/(issues|pull)/${number}(?:[/?#].*)?$`,
            "i",
          );
          if (!link.test(i.url)) {
            throw new Refused(`${i.item}'s link doesn't go to it`);
          }
          if (
            /\b(merge|review)/i.test(`${i.ask} ${i.pick}`) &&
            !/\/pull\/\d+/.test(i.url)
          ) {
            throw new Refused(
              `${i.item} isn't a PR: a merge or review ask is about the PR itself, so give its owner/repo#N and its /pull/ link, with the run's issue only as a second link in the ask`,
            );
          }
          if (i.reason === "nudged_twice_no_reply") {
            const done = await coordinator.getCheckinItem(i.item);
            if (unansweredNudges(done.actions) < 2) {
              throw new Refused(
                `${i.item} hasn't been nudged twice unanswered`,
              );
            }
          }
        }
        const hours = await coordinator.getOrgSettings(
          parseRef(items[0].item).owner,
        );
        const timeZone = input.timeZone ? String(input.timeZone) : undefined;
        try {
          isWorkingTimeFor(hours, now(), timeZone);
        } catch {
          throw new Refused(`${timeZone} isn't a time zone`);
        }
        if (!isWorkingTimeFor(hours, now(), timeZone)) {
          throw new Refused(
            `it's outside ${person}'s working hours; leave it to the channel line`,
          );
        }
        const who = (await coordinator.slackMentions(c.team, [person])).get(
          person.toLowerCase(),
        );
        if (!who) {
          throw new Refused(`${person} isn't linked to anyone in Slack`);
        }
        let taskId: string | undefined;
        if (input.taskId) {
          taskId = String(input.taskId);
          const task = await coordinator.getTask(taskId);
          if (!task) throw new Refused(`there's no run ${taskId}`);
          const ctx = task.source.context ?? {};
          github.visibleOwner(c.owners, String(ctx.owner));
          const live = task.waiting
            ? true
            : (await coordinator.activeAssignment(task))?.state ===
              "waiting_for_input";
          if (!live) throw new Refused(`${taskId} isn't waiting on anyone`);
          if (ctx.slackUser !== who.user) {
            await github.requireRole(
              `${String(ctx.owner)}/${String(ctx.repo)}`,
              person,
              "write",
            );
          }
        }
        const text = forSlack(dmText(items), new Map(), {
          repositories: await workspaceRepositories(coordinator, c.team),
        });
        const unlinked = refsToFix(`dm:${c.team}:${person}`, text);
        if (unlinked.length) throw new Refused(unlinkedMessage(unlinked));
        if (
          c.assignmentId &&
          (await coordinator.hasCheckinDm(c.assignmentId, person))
        ) {
          throw new Refused(
            `${person} has had a DM this check-in; one DM carries all their urgent items`,
          );
        }
        const channel = await deps.direct(c.team, who.user, text);
        // Claimed once it went out, so a failed send can be retried.
        if (
          c.assignmentId &&
          !(await coordinator.takeCheckinDm(c.assignmentId, person))
        ) {
          throw new Refused(
            `${person} has had a DM this check-in; one DM carries all their urgent items`,
          );
        }
        // Saved as a chat, so a reply carries the DM's context; and as the
        // latest DM, so the reply reaches a run waiting on them.
        const conversation = conversationOf({
          team: c.team,
          channel,
          threadTs: "dm",
        });
        const chat = await coordinator.getChat(conversation);
        await coordinator.putChat(
          conversation,
          trim([
            ...(chat?.messages ?? []),
            {
              role: "user",
              content: [{ text: "(Kado's urgent check-in DM)" }],
            },
            { role: "assistant", content: [{ text }] },
          ]),
          who.user,
        );
        await coordinator.putUrgentDm(c.team, who.user, {
          channel,
          ...(taskId ? { taskId } : {}),
        });
        await coordinator.addCheckinAsks(
          c.team,
          who.user,
          items.map((i) => i.item),
        );
        for (const i of items) {
          await coordinator.noteCheckinAction(i.item, "dm", i.ask);
        }
        return { dm: person, items: items.map((i) => i.item) };
      },
    },
    {
      spec: {
        name: "item_activity",
        description:
          "What's been said on an issue or PR lately: its description (body, cut at 20,000 characters), comments, reviews and review comments with who and when (each cut at 4,000 characters, except Kado's own, which are kept up to 20,000; when the total passes 60,000 the oldest are shortened first), the PR's requested reviewers, draft and merge state, and who spoke last.",
        inputSchema: object({ item: str("owner/repo#number") }, ["item"]),
      },
      run: async (input, c) => {
        const ref = String(input.item);
        const { owner, repo } = parseRef(ref);
        github.visibleOwner(c.owners, owner);
        if (!c.checkin) {
          await github.requireRole(`${owner}/${repo}`, c.login, "read");
        }
        return github.activity(ref);
      },
    },
    {
      spec: {
        name: "merge_readiness",
        description:
          "Whether GitHub would merge a PR right now, or each thing in the way: draft, reviews missing or changes requested, checks failing or running, behind its base or conflicting, unresolved review threads, and PRs it depends on (in any repository of the workspace, such as a PR in another repo its description says it depends on) that aren't merged. Check this before telling anyone a PR is ready to merge; only `ready: true` is.",
        inputSchema: object({ pull: str("owner/repo#number") }, ["pull"]),
      },
      run: async (input, c) => {
        const { owner } = parseRef(String(input.pull));
        github.visibleOwner(c.owners, owner);
        if (!c.checkin) {
          const { repo } = parseRef(String(input.pull));
          await github.requireRole(`${owner}/${repo}`, c.login, "read");
        }
        const { facts: _facts, ...readiness } = await readinessOf(
          String(input.pull),
          c,
        );
        return readiness;
      },
    },
    {
      spec: {
        name: "clear_blockers",
        description:
          "Before asking anyone to merge Kado's own PR, clear what Kado can: mark it ready for review when it's a draft with approvals and green checks, bring its branch up to date, and rerun a failed check that looks flaky (once). Follows its dependencies into other repositories and does the same on Kado's PRs there. Returns the readiness afterwards and what's left: `next` names the tools for the rest (request_review when nobody is asked, retry_work for stalled follow-ups) and the human steps nothing here can do.",
        inputSchema: object({ pull: str("owner/repo#number") }, ["pull"]),
      },
      run: async (input, c) => {
        if (!c.checkin) throw new Refused("only a check-in clears these");
        const ref = String(input.pull);
        github.visibleOwner(c.owners, parseRef(ref).owner);
        const done: Array<string> = [];
        const left: Array<string> = [];
        const seen = new Set<string>();
        const fix = async (target: string) => {
          if (seen.has(target.toLowerCase())) return;
          seen.add(target.toLowerCase());
          const { owner, repo, number } = parseRef(target);
          github.visibleOwner(c.owners, owner);
          const r = await readinessOf(target, c);
          for (const b of r.blockers) {
            if (b.kind === "dependency" && b.pull) {
              try {
                await fix(b.pull);
              } catch (error) {
                if (!(error instanceof Refused)) throw error;
              }
            }
          }
          if (r.state !== "open") return;
          const kados = await coordinator.getPullRequest(
            `${owner}/${repo}`,
            number,
          );
          if (!kados) return;
          const kinds = new Set(r.blockers.map((b) => b.kind));
          const wontBlockReady = [...kinds].every((k) =>
            ["draft", "behind", "unknown"].includes(k),
          );
          if (kinds.has("draft") && wontBlockReady && r.facts.nodeId) {
            // Approved and green: the draft is the only thing left to clear.
            if (r.facts.approved) {
              await github.ownerGraphql(owner, TO_READY, {
                id: r.facts.nodeId,
              });
              done.push(`marked ${target} ready for review`);
              await coordinator.noteCheckinAction(
                target,
                "ready",
                "marked ready for review",
              );
            }
          }
          if (kinds.has("behind")) {
            await github
              .issueRequest(
                owner,
                repo,
                "PUT",
                `/pulls/${number}/update-branch`,
                { expected_head_sha: r.facts.headSha },
              )
              .then(() => done.push(`brought ${target}'s branch up to date`))
              .catch(() =>
                left.push(`${target} couldn't be brought up to date`),
              );
          }
          if (kinds.has("checks_failing") && r.facts.flaky) {
            const { workflow_runs: runs = [] } = (await github.issueRequest(
              owner,
              repo,
              "GET",
              `/actions/runs?head_sha=${r.facts.headSha}&per_page=50`,
            )) as {
              workflow_runs?: Array<{
                id: number;
                name: string;
                conclusion: string | null;
              }>;
            };
            for (const run of runs.filter((x) =>
              ["failure", "timed_out", "cancelled", "startup_failure"].includes(
                x.conclusion ?? "",
              ),
            )) {
              await github
                .issueRequest(
                  owner,
                  repo,
                  "POST",
                  `/actions/runs/${run.id}/rerun-failed-jobs`,
                )
                .then(() => done.push(`reran ${run.name} on ${target}`))
                .catch(() =>
                  left.push(`${run.name} on ${target} wouldn't rerun`),
                );
            }
          }
          if (
            kinds.has("review_missing") &&
            !r.facts.requestedReviewers.length &&
            !r.facts.reviewed
          ) {
            left.push(`${target}: no reviewer is asked; use request_review`);
          }
        };
        await fix(ref);
        // Check again.
        const { facts: _facts, ...after } = await readinessOf(ref, c);
        return {
          ...after,
          done,
          next: [
            ...left,
            ...(after.ready
              ? []
              : [
                  "Ask people only for the human steps in `blockers`, with the link; follow a dependency's own blockers (retry_work for a stalled follow-up on Kado's PR).",
                ]),
          ],
        };
      },
    },
    {
      spec: {
        name: "nudge",
        description:
          "Comment on an issue or PR to move it along: ask a reviewer for a review, an author for an answer, or someone for a decision. Mentions the people you name. Be brief and kind, like a teammate. Only on boards Kado follows, inside working hours, at most once per item every two working days and a few per check-in.",
        inputSchema: object(
          {
            item: str("owner/repo#number"),
            people: logins("GitHub logins to mention"),
            message: str("the comment, without the mentions"),
          },
          ["item", "people", "message"],
        ),
      },
      run: async (input, c) => {
        const ref = String(input.item);
        const people = (input.people as Array<unknown> | undefined)
          ?.map((p) => String(p).replace(/^@/, ""))
          .filter(Boolean);
        if (!people?.length) throw new Refused("name who to nudge");
        const message = String(input.message ?? "").trim();
        if (!message) throw new Refused("say what you're asking for");
        const item = await followed(c, ref);
        const repository = await coordinator.getRepository(
          `${item.owner}/${item.repo}`,
        );
        if (repository?.settings.nudges === false) {
          throw new Refused(`${item.owner}/${item.repo} has nudges turned off`);
        }
        const hours = await coordinator.getOrgSettings(item.owner);
        const at = now();
        if (!isWorkingTime(hours, at)) {
          throw new Refused(
            `it's outside ${item.owner}'s working hours; nudge another time`,
          );
        }
        const done = await coordinator.getCheckinItem(ref);
        if (
          done.lastNudgeAt &&
          workingDaysSince(hours, new Date(done.lastNudgeAt), at) <
            NUDGE_EVERY_WORKING_DAYS
        ) {
          throw new Refused(
            `Kado nudged on ${ref} at ${done.lastNudgeAt}; give it ${NUDGE_EVERY_WORKING_DAYS} working days`,
          );
        }
        if (
          c.assignmentId &&
          !(await coordinator.takeCheckinNudge(
            c.assignmentId,
            NUDGES_PER_CHECKIN,
          ))
        ) {
          throw new Refused(
            `that's ${NUDGES_PER_CHECKIN} nudges this time; leave the rest for the next check-in`,
          );
        }
        const body = `${people.map((p) => `@${p}`).join(" ")} ${message}`;
        await github.issueRequest(
          item.owner,
          item.repo,
          "POST",
          `/issues/${item.number}/comments`,
          { body },
        );
        await coordinator.noteCheckinAction(ref, "nudge", body);
        return { nudged: ref, said: body };
      },
    },
    {
      spec: {
        name: "request_review",
        description:
          "Ask people to review a PR. On your own initiative, only Kado's own PRs; when someone asks, any PR they can write to. Pick people who can approve it: the repository's code owners (repository_facts lists them), its usual reviewers, and what kado-notes says.",
        inputSchema: object(
          {
            pull: str("owner/repo#number"),
            reviewers: logins("GitHub logins with write access"),
          },
          ["pull", "reviewers"],
        ),
      },
      run: async (input, c) => {
        const ref = String(input.pull);
        const reviewers = (input.reviewers as Array<unknown> | undefined)
          ?.map((r) => String(r).replace(/^@/, ""))
          .filter(Boolean);
        if (!reviewers?.length) throw new Refused("name the reviewers");
        const item = parseRef(ref);
        github.visibleOwner(c.owners, item.owner);
        const repository = `${item.owner}/${item.repo}`;
        // Kado's own PRs it may send for review itself; anyone else's only
        // when someone who can write there asks.
        const kados = await coordinator.getPullRequest(repository, item.number);
        if (!kados) {
          if (c.checkin || !c.login) {
            throw new Refused(`${ref} isn't one of Kado's PRs`);
          }
          await github.requireRole(repository, c.login, "write");
        } else {
          // Kado's own PR goes to review only with its base's latest
          // commits in and nothing conflicting; the PR sweep merges the base.
          const pull = (await github.issueRequest(
            item.owner,
            item.repo,
            "GET",
            `/pulls/${item.number}`,
          )) as {
            mergeable_state?: string;
            base: { ref: string };
            head: { sha: string };
          };
          if (pull.mergeable_state === "dirty") {
            throw new Refused(
              `${ref} conflicts with its base branch; Kado resolves that before review`,
            );
          }
          const compare = (await github.issueRequest(
            item.owner,
            item.repo,
            "GET",
            `/compare/${encodeURIComponent(pull.base.ref)}...${pull.head.sha}`,
          )) as { behind_by?: number };
          if ((compare.behind_by ?? 0) > 0) {
            throw new Refused(
              `${ref} is behind its base branch; Kado merges the base in before review`,
            );
          }
        }
        for (const login of reviewers) {
          await github.requireRole(repository, login, "write");
        }
        await github.issueRequest(
          item.owner,
          item.repo,
          "POST",
          `/pulls/${item.number}/requested_reviewers`,
          { reviewers },
        );
        await coordinator.noteCheckinAction(
          ref,
          "request_review",
          reviewers.join(", "),
        );
        return { requested: reviewers, on: ref };
      },
    },
    {
      spec: {
        name: "retry_work",
        description:
          "Restart Kado's own work that stalled: an issue whose run failed or vanished with no PR, or a PR whose feedback is waiting. Not for work that's running or waiting on a person's answer.",
        inputSchema: object(
          {
            item: str("owner/repo#number"),
            why: str("what went wrong, in a sentence"),
          },
          ["item", "why"],
        ),
      },
      run: async (input, c) => {
        const ref = String(input.item);
        const parsed = parseRef(ref);
        github.visibleOwner(c.owners, parsed.owner);
        const repository = `${parsed.owner}/${parsed.repo}`;
        // Kado's PRs are off the board (their issues are on it).
        const pr = await coordinator.getPullRequest(repository, parsed.number);
        const item = pr
          ? { ...parsed, nodeId: "", state: "open" }
          : await followed(c, ref);
        // Waiting feedback on a PR: start it now, rather than after its delay.
        const retryPull = async (open: PullRequestRecord, label: string) => {
          if (!open.followUp?.pending.length) {
            throw new Refused(
              `${label} has no feedback waiting; nudge its reviewers instead`,
            );
          }
          await coordinator.changeFollowUp(open.repository, open.number, (f) =>
            f ? { ...f, dueAt: now().toISOString() } : undefined,
          );
          await coordinator.noteCheckinAction(ref, "retry", String(input.why));
          return {
            retried: label,
            next: "Its feedback starts within a minute.",
          };
        };
        if (pr) return retryPull(pr, ref);
        const task = await coordinator.taskForConversation(
          `github:${item.nodeId}`,
        );
        if (!task) throw new Refused(`Kado has no work on ${ref}`);
        // The issue already has an open PR: the work lives there. Starting
        // the issue over would open a second PR and lose the review on it.
        const pull = (await coordinator.listPullRequests()).find(
          (p) => p.taskId === task.taskId,
        );
        if (pull) {
          return retryPull(pull, `${pull.repository}#${pull.number}`);
        }
        if (task.waiting) {
          throw new Refused(
            task.waiting.on?.length
              ? `${ref} is waiting on ${task.waiting.on.join(", ")} to land`
              : `${ref} is waiting on a person's answer`,
          );
        }
        const open = await coordinator.openTask(`github:${item.nodeId}`);
        if (open) throw new Refused(`${ref} is already running`);
        const retries = (await coordinator.getCheckinItem(ref)).actions.filter(
          (a) => a.action === "retry",
        ).length;
        if (retries >= MAX_RETRIES) {
          throw new Refused(
            `Kado already restarted ${ref} ${retries} times; ask a person to look`,
          );
        }
        const first = await coordinator.getAssignment(task.assignmentIds[0]);
        if (!first) throw new Refused(`Kado can't find how ${ref} started`);
        await coordinator.addAssignment(task.taskId, {
          source: {
            ...first.source,
            deliveryId: `retry:${ref}@${task.assignmentIds.length}`,
          },
          title: first.title,
          instructions: first.instructions,
          baseRef: first.baseRef,
        });
        await coordinator.noteCheckinAction(ref, "retry", String(input.why));
        return { retried: ref };
      },
    },
    {
      spec: {
        name: "pm_release",
        description:
          "Check-ins only, as the PM: move a card out of the Fridge once everything it is blocked by has landed. Only a card in the Fridge column moves, and never to Done or the testing column. What it waits on is read from the card's own blocked-by links on GitHub (an issue closed as completed, or a PR merged); nothing moves unless there are links and all have landed. Logged on the item.",
        inputSchema: object(
          {
            board: str(BOARD),
            item: str("owner/repo#number of the card"),
            to: str("the column to release it to, such as Ready or Backlog"),
          },
          ["board", "item", "to"],
        ),
      },
      run: async (input, c) => {
        if (!c.checkin) throw new Refused("only a check-in releases cards");
        const board = String(input.board);
        const ref = String(input.item);
        const to = String(input.to);
        github.visibleOwner(c.owners, board.split("/")[0]);
        const item = await followed(c, ref);
        const card = (await github.items(board, null)).find(
          (i) => i.issue?.toLowerCase() === ref.toLowerCase(),
        );
        const column = Object.values(card?.columns ?? {}).find(
          (v) => v.toLowerCase() === FRIDGE,
        );
        if (!card || !column) {
          throw new Refused(`${ref} isn't in the ${FRIDGE} on ${board}`);
        }
        const record = (await coordinator.listBoards()).find(
          (b) => b.board.toLowerCase() === board.toLowerCase(),
        );
        const testing = record?.settings.columns.testing;
        if (
          to.toLowerCase() === FRIDGE ||
          /^(done|closed)$/i.test(to.trim()) ||
          (testing && to.toLowerCase() === testing.toLowerCase())
        ) {
          throw new Refused(
            `a release never goes to ${to}; pick a column work starts from`,
          );
        }
        // What the card waits on is what GitHub says blocks it.
        const { owner, repo } = parseRef(ref);
        const blockers = (await github.issueRequest(
          owner,
          repo,
          "GET",
          `/issues/${item.number}/dependencies/blocked_by?per_page=100`,
        )) as unknown as Array<{
          number: number;
          state: string;
          state_reason?: string | null;
          repository_url?: string;
          pull_request?: { merged_at?: string | null };
        }>;
        if (!blockers.length) {
          throw new Refused(`${ref} has no blocked-by links to release on`);
        }
        const waits: Array<string> = [];
        const landed = new Set<string>();
        for (const b of blockers) {
          const where =
            b.repository_url?.split("/repos/")[1] ?? `${owner}/${repo}`;
          const w = `${where}#${b.number}`;
          waits.push(w);
          const done = b.pull_request
            ? !!b.pull_request.merged_at
            : b.state === "closed" && b.state_reason !== "not_planned";
          if (done) landed.add(w);
        }
        if (!readyToRelease({ column, waitsOn: waits }, FRIDGE, landed)) {
          const open = waits.filter((w) => !landed.has(w));
          throw new Refused(`${ref} still waits on ${open.join(", ")}`);
        }
        const project = await github.project(board);
        const query = await github.boardQuery(board, item.owner);
        await github.setColumn(
          query,
          project,
          card.itemId,
          record?.settings.field ?? "Status",
          to,
        );
        await coordinator.noteCheckinAction(
          ref,
          "release",
          `to ${to}: ${waits.join(", ")} landed`,
        );
        return { released: ref, to, landed: waits };
      },
    },
    {
      spec: {
        name: "pm_close_done",
        description:
          "Check-ins only, as the PM: close an issue whose PR merged and whose production deploy or QA passed. Kado checks both itself (the board card's merged PR, and either a successful production deployment that includes the merge or a passing Kado QA report on the PR) and links the evidence in a comment; never a card in the testing column. When the board's rules say people move cards to Done, pass people_close: true and it asks once instead (say so in the check-in), and refuses to ask again. Logged on the item.",
        inputSchema: object(
          {
            board: str(BOARD),
            item: str("owner/repo#number of the issue"),
            pull: str("owner/repo#number of its merged PR"),
            people_close: {
              type: "boolean",
              description:
                "the board's rules say people move cards to Done: ask instead of closing",
            },
          },
          ["board", "item", "pull"],
        ),
      },
      run: async (input, c) => {
        if (!c.checkin) throw new Refused("only a check-in closes done work");
        const board = String(input.board);
        const ref = String(input.item);
        const pullRef = String(input.pull);
        github.visibleOwner(c.owners, board.split("/")[0]);
        const item = await followed(c, ref);
        if (item.state?.toLowerCase() !== "open") {
          throw new Refused(`${ref} is already closed`);
        }
        const card = (await github.items(board, null)).find(
          (i) => i.issue?.toLowerCase() === ref.toLowerCase(),
        );
        if (!card) throw new Refused(`${ref} isn't a card on ${board}`);
        const record = (await coordinator.listBoards()).find(
          (b) => b.board.toLowerCase() === board.toLowerCase(),
        );
        const testing = record?.settings.columns.testing?.toLowerCase();
        if (
          testing &&
          Object.values(card.columns).some((v) => v.toLowerCase() === testing)
        ) {
          throw new Refused(
            `${ref} is waiting in ${record!.settings.columns.testing} for people to test; a person closes it`,
          );
        }
        const merged = (card.mergedPulls ?? []).filter(
          (m) => m.pull.toLowerCase() === pullRef.toLowerCase(),
        );
        if (!merged.length) {
          throw new Refused(`${pullRef} isn't a merged PR that closes ${ref}`);
        }
        const p = parseRef(pullRef);
        const pull = (await github.issueRequest(
          p.owner,
          p.repo,
          "GET",
          `/pulls/${p.number}`,
        )) as { merged: boolean; merge_commit_sha: string | null };
        if (!pull.merged || !pull.merge_commit_sha) {
          throw new Refused(`${pullRef} hasn't merged`);
        }
        const get = (path: string): Promise<unknown> =>
          github.issueRequest(p.owner, p.repo, "GET", path);
        const deployments = (await get("/deployments?per_page=50")) as Array<{
          id: number;
          sha: string;
          environment: string;
        }>;
        const latest = new Map<string, (typeof deployments)[number]>();
        for (const d of deployments) {
          if (!latest.has(d.environment)) latest.set(d.environment, d);
        }
        const evidence: Array<string> = [];
        for (const d of latest.values()) {
          if (!PRODUCTION.test(d.environment)) continue;
          const [status] = (await get(
            `/deployments/${d.id}/statuses?per_page=1`,
          )) as Array<{
            state: string;
            environment_url?: string;
            target_url?: string;
          }>;
          if (status?.state !== "success") continue;
          const compared = (await get(
            `/compare/${pull.merge_commit_sha}...${d.sha}`,
          ).catch(() => undefined)) as { status?: string } | undefined;
          if (!["ahead", "identical"].includes(compared?.status ?? "")) {
            continue;
          }
          evidence.push(
            `${d.environment}: ${status.environment_url ?? status.target_url ?? `https://github.com/${p.owner}/${p.repo}/commit/${d.sha}`}`,
          );
        }
        const comments = (await get(
          `/issues/${p.number}/comments?per_page=100`,
        ).catch(() => [])) as Array<{
          body?: string;
          html_url?: string;
          user?: { type?: string };
        }>;
        const qa = comments
          .filter(
            (m) =>
              m.user?.type === "Bot" && m.body?.includes("<!-- kado:qa -->"),
          )
          .pop();
        if (
          qa?.body &&
          /\*\*Verdict: Pass\.\*\*/.test(qa.body) &&
          qa.html_url
        ) {
          evidence.push(`QA passed: ${qa.html_url}`);
        }
        const decision = closeWithEvidence(
          { open: true, mergedPulls: [pullRef], evidence },
          input.people_close === true ? "people" : "kado",
        );
        if (!decision.close) {
          if (!decision.ask) throw new Refused(`${ref}: ${decision.why}`);
          const before = await coordinator.getCheckinItem(ref);
          if (before.actions.some((a) => a.action === "asked_close")) {
            return {
              asked: false,
              why: "already asked on an earlier check-in; leave it out",
            };
          }
          await coordinator.noteCheckinAction(
            ref,
            "asked_close",
            `${pullRef} merged, ${evidence.join("; ")}`,
          );
          return {
            asked: true,
            say: `${ref} is done (${pullRef} merged, ${evidence.join("; ")}). Move it to Done? I'd close it.`,
          };
        }
        const [owner, repo] = ref.split("#")[0].split("/");
        // Close first, so a failed close leaves no comment behind.
        await github.issueRequest(
          owner,
          repo,
          "PATCH",
          `/issues/${item.number}`,
          {
            state: "closed",
            state_reason: "completed",
          },
        );
        await github.issueRequest(
          owner,
          repo,
          "POST",
          `/issues/${item.number}/comments`,
          {
            body: `Closing: ${pullRef} merged and ${decision.evidence.length > 1 ? "its evidence passed" : "the evidence passed"}.\n${decision.evidence.map((e) => `- ${e}`).join("\n")}`,
          },
        );
        await coordinator.noteCheckinAction(
          ref,
          "close",
          `${pullRef}; ${decision.evidence.join("; ")}`,
        );
        return { closed: ref, evidence: decision.evidence };
      },
    },
    {
      spec: {
        name: "limits",
        description:
          "Read-only, in check-ins and for an organization's admins: each organization's Kado spend this month against its cap, with the month's pace, a projection, ready-made check-in wording at 70% and 90%, and a drafted request for a person to approve. In check-ins, when Kado's count and the provider's bill are more than 5% apart, billGap says so: pass its wording on in the check-in. Provider limits (model quotas, GitHub API, runners) aren't reported yet.",
        inputSchema: object({}),
      },
      run: async (_input, c) => {
        const at = now();
        const seen = new Set<string>();
        const orgs = [];
        for (const owner of c.owners) {
          if (!c.checkin && !(await isAdminOf(owner, c.login))) continue;
          const spend = await coordinator.orgSpend(owner);
          if (seen.has(spend.org)) continue;
          seen.add(spend.org);
          const status = limitStatus(
            {
              name: "spend",
              used: spend.costUsd,
              limit: spend.capUsd,
              unit: "$",
            },
            at,
          );
          const item = limitItem(status, at);
          orgs.push({
            org: spend.name ?? spend.org,
            usedUsd: spend.costUsd,
            capUsd: spend.capUsd,
            level: status.level,
            projectedUsd: Math.round(status.projected * 100) / 100,
            suggestedCapUsd: status.suggested,
            ...(item
              ? {
                  checkinItem: item,
                  draftRequest: draftLimitRequest(
                    status,
                    at,
                    `${spend.name ?? spend.org}'s Kado cap`,
                  ),
                }
              : {}),
          });
        }
        if (!orgs.length) {
          throw new Refused("only an organization's admins can read its spend");
        }
        const gap = c.checkin ? await coordinator.spendGap() : undefined;
        return {
          orgs,
          ...(gap
            ? {
                billGap: {
                  month: gap.month,
                  kadoCountedUsd: Math.round(gap.kadoUsd * 100) / 100,
                  providerBilledUsd: Math.round(gap.billUsd * 100) / 100,
                  percentApart: Math.round(gap.gapShare * 1000) / 10,
                  checkinItem: `Kado counted $${gap.kadoUsd.toFixed(2)} of model spend this month and AWS billed $${gap.billUsd.toFixed(2)}, ${Math.round(gap.gapShare * 100)}% apart. Caps use the higher figure, $${gap.useUsd.toFixed(2)}.`,
                },
              }
            : {}),
          providerLimits: "not reported to Kado yet",
        };
      },
    },
    {
      spec: {
        name: "remember_person",
        description:
          "Save what you learn about how someone works, such as their time zone, hours, or how they like to be asked, so check-ins respect it. One fact per note.",
        inputSchema: object(
          {
            org: str("the GitHub organization"),
            login: str("their GitHub login"),
            text: str("the note"),
          },
          ["org", "login", "text"],
        ),
      },
      run: async (input, c) => {
        const org = String(input.org).toLowerCase();
        github.visibleOwner(c.owners, org);
        if (!deps.memory) throw new Refused("Kado can't keep notes here");
        const note = await deps.memory.add(org, {
          kind: "person",
          subject: String(input.login).replace(/^@/, ""),
          text: String(input.text).slice(0, 500),
        });
        return { saved: { id: note.id, about: note.subject, text: note.text } };
      },
    },
  ];
};
