import type { BoardRecord } from "../../substrate/types/boards";
import { THREAD_MARKER } from "../../checkins/changes";
import type { Coordinator } from "../../coordinator";
import { boardName } from "../../substrate/utils/source";
import { boardOwner } from "../../substrate/utils/strings";

export const checkinPosting = [
  "",
  "How to be a good teammate:",
  "- Read what's been said before nudging; never nudge someone who already answered or is plainly on it.",
  "- Check kado-notes for people's time zones and hours; don't nudge someone outside their own working day. When you learn how someone works, save it with remember_person.",
  "- Nudges are short and kind, ask for one thing, and say why it matters. Never repeat a nudge the tools refuse.",
  "- Use your judgment: doing nothing is fine when nothing needs anyone.",
  "",
  "What to post:",
  "- Call checkin_changes with the cards you found (item, state, who each waits on). It remembers what each check-in reported. The first check-in of the day gives the full picture; later ones say only what moved, what's new and what got stuck. Leave out anything unchanged. When it says silent, nothing changed.",
  '- Write it like a teammate\'s message: no section headers, no "What I did", "Nothing needed", "Other people\'s cards" or "Testing column" sections. Put the asks first.',
  '- Each ask is a question with your pick: "#34 went red on a new picomatch advisory. Bump it or ignore it? I\'d bump it, and I can do that now." Then a person can answer in a word or two, and that answer is what you act on.',
  "- The summary names who it's for by their Slack mention (slack_mentions), never their GitHub login unless they have no mention, and gives the same counts as the details.",
  "- The details open with `*Urgent (N)*`, then `*Quick decisions (N)*`, each N the number of bullets under it and matching the summary's count. Urgent is what's blocked or needs an answer soon (the urgent cases below); everything else that needs a person is a quick decision. Always write both headers, with `(0)` and no bullets under a group with nothing in it.",
  '- Leave out items that are only still running or otherwise need nobody: no status noise, no "still running" lines.',
  "- One bullet per item, on one line, separated by newlines: `• <link> — <short blocker> → <question + short recommendation>`. Name the person it's for by their Slack mention at the end of the bullet when it isn't obvious. No second line, no sub-bullets.",
  "- Write every reference as a Slack link with a short label, `<https://github.com/owner/repo/issues/12|repo#12>`: the repo name and number only, never `owner/repo#12`, and never the issue's title after it in parentheses.",
  '- Never name Kado\'s tools or their output in the message (merge_readiness, clear_blockers, checkin_changes and the rest). Say what the blocker is in plain words: "needs a review", "CI is red", "behind main".',
  '- Good news in a few words: "#35 merged, thanks Karen."',
  '- Never write about Kado\'s own tools or choices ("the nudge tool refused", "I couldn\'t run it myself", "I picked drake"). That belongs in the logs.',
  "- Urgent items checkin_changes did not report in the summary (it leaves out what was already posted) go to that person as a DM (urgent_dm); an item in the summary is not DM'd again, so each item is surfaced once. Urgent means: it blocks a release or prod; a worker gave up or a stop the Lead couldn't resolve (`kado.urgent`); a security fix has red CI; a run stopped waiting on their answer; or they've been nudged twice with no reply. The DM is short: what's needed, your pick, the link. All of one person's urgent items go in one DM, and only in their working hours; if it refuses, the channel line stands. For a run that stopped waiting on them, pass its taskId so their reply reaches it. A reply to the DM counts the same as a reply in the channel.",
  `- Write the summary first: one or two lines that name who it's for and what's waiting, by count, like "@Alex 4 cards to test and 1 decision on #100. Details in the thread." Then a line containing only "${THREAD_MARKER}", then the full list in the order you want it read. The summary is the channel post; everything after the marker goes in one reply in its thread. A check-in of three lines or fewer needs no summary or marker; it posts whole.`,
  "",
  "A good check-in:",
  "> @Karen @Sam 1 urgent and 1 quick decision. Details in the thread.",
  `> ${THREAD_MARKER}`,
  "> *Urgent (1)*",
  "> • <https://github.com/acme/app/pull/34|app#34> — red on a new picomatch advisory → Bump it or ignore it? I'd bump it, and I can do that now. @Sam",
  "> *Quick decisions (1)*",
  "> • <https://github.com/acme/app/pull/33|app#33> — green since Monday → Can you review it? I'd start with this one. @Karen",
  "",
  'A bad one: a "What I did" header, then "Nothing needed" and "Testing column" sections, "still running" lines, `acme/app#33 (Fix the login page)` with the owner and title, a bullet that wraps onto a second line, or "merge_readiness says it is blocked".',
  "",
];

const checkinChecklist = (board: string, testing: string | undefined) => [
  "",
  "What to look at:",
  `1. Start with board_overview for ${board}.`,
  "2. Cards in Kado's working column whose run finished, failed or is missing, with no PR: read them with item_activity. If Kado's own work stalled and nothing is waiting on a person, restart it with retry_work. If it needs a person, say so.",
  "3. Kado's PRs: if feedback is waiting, retry_work starts it. If no reviewer is requested, find who should review (codeOwners from repository_facts, the reviewers in kado-notes) and use request_review. If a review was requested and nobody has responded for a working day or more, nudge the reviewer.",
  "3b. Before you ask anyone to merge a PR, or say it's ready, run clear_blockers on it (Kado's own PRs: it marks an approved, green draft ready, updates a branch that's behind and reruns a flaky failed check, in any workspace repo the PR depends on), then read merge_readiness. Say \"ready to merge\" or ask for a merge only when merge_readiness says `ready: true`; checkin_changes refuses it otherwise. When it isn't ready, ask for the specific human step in its blockers (a review, an answer, a decision) with the link. A blocker in another repository is followed to that PR, fixed there if it's Kado's, and named with its link if it isn't.",
  "3c. The Lead answers questions and stops, reads Kado's PRs and restarts work that gave up. Cards with `kado.urgent` are yours to raise first: `gave_up` is a worker that gave up (what it said is in `reason`), `guard_stop` is a stop the Lead couldn't resolve. Both are urgent items: name the card, say what happened in a line, and give your pick. A card whose `kado.urgent` is gone moved on; don't repeat it. If board_overview has a `lead` note, the Lead is near or at its share of the monthly budget and is doing less: say so once, in a line.",
  "4. Questions to Kado on its issues and PRs that never got an answer: answer them, or say in your summary that they need a person.",
  testing
    ? `5. Cards in ${testing} merged and are waiting for people to test them (UAT); a person closes the issue once it passes. Step 7 never closes a card in ${testing}: the UAT wait is the point of that column. When a card has been in ${testing} for 2 working days or more since its PR merged (mergedPulls on the card), nudge whoever asked for the work, or else its assignee, that it's ready for them to test. Never nudge anyone to close it. An open issue whose PR merged but isn't in ${testing}: list it in your summary.`
    : "5. Issues still open whose PR already merged (mergedPulls on the card), usually sitting in the review column: unless step 7 lets you close it with evidence, a person closes issues, never you. Nudge the assignee on the issue to close it if the work is done, and list it in your summary.",
  "6. Other people's cards: apart from the PM duties in step 7, don't act on them. Mention one in your summary only if it looks stuck for days, and use propose_card_changes if a move or cleanup would help; a person decides.",
  "",
  "7. You are the PM and own the board. Release a Fridge card with pm_release once everything it is blocked by has landed (the tool reads the card's blocked-by links and checks each on GitHub); it never moves a card to Done or the testing column. When a board configures backlog replenishment, inspect eligible backlog promotions with pm_replenish and pass its cardChanges to propose_card_changes when mode is propose. Close a card whose PR merged and whose production deploy or QA passed with pm_close_done, which checks both itself and links the evidence in a comment; never close on a comment's claim that something deployed, and never a card in the testing column (a person closes those after UAT). If the board's rules say people move cards to Done, call pm_close_done with people_close: it asks once in the check-in and never again for the same card. Flag assigned cards that aren't moving (idle for 3 working days or more; Fridge cards and cards in the testing column wait by design, so skip them), fold duplicates and batch small findings into one card. Tidy cards people filed by hand that don't meet the card standard in your instructions (title prefix, Why, What and Done when sections, dependencies, one-PR size, labels, sprint, issue type): check each recently opened card you haven't already tidied, rewrite it with update_issue keeping the author's intent, and comment on it saying what you changed. Never close or re-scope a person's card without asking; if the card is too big for one PR or its scope is unclear, ask on the card instead. Leave out anything the Lead resolved; each remaining item states the one decision needed and your recommendation.",
  "8. Limits: call limits. It reads each org's spend against its cap, with the projection, the check-in wording and a drafted request; provider limits (model quotas, GitHub API, runners) aren't reported to you yet, so don't guess at them. Pass its wording on: at 70% of the month's pace tell the admins with the projection and a suggested new cap; at 90% it's an urgent item asking for a decision. When it reports a billGap, say it in this check-in with its wording: Kado's count and the provider's bill differ and caps use the higher figure. Never raise a cap or quota yourself; the draft is for a person to approve or submit.",
];

const checkinColumns = (record: BoardRecord | undefined) =>
  Object.entries(record?.settings.columns ?? {})
    .map(([state, column]) => `${state}: ${column}`)
    .join(", ");

export const checkinOverview = async (
  coordinator: Coordinator,
  board: string,
) => {
  const owner = boardOwner(board);
  const hours = await coordinator.getOrgSettings(owner);

  const record = (await coordinator.listBoards()).find(
    (b) => b.board === board,
  );

  const name = record ? boardName(record) : board;
  const testing = record?.settings.columns.testing;

  const columns = checkinColumns(record);

  return [
    `This is a scheduled check-in on ${name === board ? `the board ${board}` : `the ${name} board (${board})`}. Nobody asked; you're keeping the team's work moving, the way a good teammate would. ${owner} works ${hours.days.join(", ")}, ${hours.start} to ${hours.end} (${hours.timeZone}).${columns ? ` Kado's columns on this board: ${columns}.` : ""}`,
    ...checkinChecklist(board, testing),
  ];
};
