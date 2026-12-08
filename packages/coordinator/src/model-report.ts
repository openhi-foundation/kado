import type { ModelOutcomes } from "@kado/protocol";
import type { AssignmentRecord, PullRequestRecord } from "./coordinator";

const round = (n: number, places = 2) => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

/**
 * Pull requests and the runs behind them, per model: the model whose run
 * opened a card's first pull request owns the card. A card is finished when
 * all its pull requests merged; cost per merged PR is what the finished
 * cards' runs cost (all their runs, reviews and QA included) over their
 * merged pull requests.
 */
export const buildModelReport = (
  prs: ReadonlyArray<PullRequestRecord>,
  assignments: ReadonlyArray<
    Pick<AssignmentRecord, "taskId" | "kind" | "costUsd">
  >,
): Array<ModelOutcomes> => {
  const cards = new Map<string, Array<PullRequestRecord>>();
  for (const pr of prs)
    cards.set(pr.taskId, [...(cards.get(pr.taskId) ?? []), pr]);

  const byModel = new Map<
    string,
    {
      cards: number;
      finished: number;
      runs: number;
      prs: number;
      merged: number;
      mergedFinished: number;
      touches: number;
      passed: number;
      known: number;
      cost: number;
    }
  >();
  for (const [taskId, own] of cards) {
    // The first PR opened owns the card; ones without a date go last.
    const ran = [...own]
      .filter((p) => p.ran)
      .sort((a, b) =>
        (a.openedAt ?? "9999").localeCompare(b.openedAt ?? "9999"),
      )[0]?.ran;
    const name = ran?.modelName ?? ran?.model ?? "unknown";
    const row = byModel.get(name) ?? {
      cards: 0,
      finished: 0,
      runs: 0,
      prs: 0,
      merged: 0,
      mergedFinished: 0,
      touches: 0,
      passed: 0,
      known: 0,
      cost: 0,
    };
    const mine = assignments.filter((a) => a.taskId === taskId);
    const merged = own.filter((p) => p.mergedAt).length;
    const finished = merged === own.length;
    row.cards++;
    row.runs += mine.filter((a) => (a.kind ?? "code") === "code").length;
    row.prs += own.length;
    row.merged += merged;
    row.touches += own.reduce((sum, p) => sum + (p.touches ?? 0), 0);
    for (const p of own) {
      if (p.checksFirstTry === undefined) continue;
      row.known++;
      if (p.checksFirstTry) row.passed++;
    }
    if (finished) {
      row.finished++;
      row.mergedFinished += merged;
      row.cost += mine.reduce((sum, a) => sum + (a.costUsd ?? 0), 0);
    }
    byModel.set(name, row);
  }

  return [...byModel]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([model, r]) => ({
      model,
      cards: r.cards,
      finished: r.finished,
      runs: r.runs,
      runsPerCard: round(r.runs / r.cards),
      prs: r.prs,
      merged: r.merged,
      humanTouchesPerPr: round(r.touches / r.prs),
      checksFirstTry: { passed: r.passed, of: r.known },
      costUsd: round(r.cost, 4),
      ...(r.mergedFinished > 0
        ? { costPerMergedPrUsd: round(r.cost / r.mergedFinished, 4) }
        : {}),
    }));
};
