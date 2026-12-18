import type { TeamsChatDeps } from "../../teams/chat";
import type { CoreDeps, DecisionResult } from "../core";
import type { TeamsActor } from "./teams";

const decideRun = async (
  decisions: NonNullable<TeamsChatDeps["decisions"]>,
  who: TeamsActor,
  input: { key?: string; outcome: string; feedback?: string },
): Promise<DecisionResult> => {
  const { key, outcome, feedback } = input;

  if (!key || !(await decisions.owns(key, who.scope))) {
    return { outcome: "foreign" };
  }

  if (!(await decisions.mayDecide(key, who.login))) {
    return { outcome: "forbidden" };
  }

  try {
    await decisions.decide(key, outcome, feedback, who.login);
  } catch {
    return { outcome: "failed" };
  }

  return { outcome: "recorded" };
};

const teamsDecisions = (
  decisions: NonNullable<TeamsChatDeps["decisions"]>,
  who: TeamsActor,
  card: boolean,
): NonNullable<CoreDeps["decisions"]> => {
  let waiting: string | undefined;

  return {
    pending: async () => {
      if (card) {
        return [];
      }

      const run = await decisions.pending(who.scope, who.conversation);
      waiting = run?.key;

      return run?.outcomes ?? [];
    },
    decide: (outcome, feedback, key) =>
      decideRun(decisions, who, {
        outcome,
        feedback,
        key: card ? key : waiting,
      }),
  };
};

export const teamsControls = (
  deps: TeamsChatDeps,
  who: TeamsActor,
  channel?: string,
): CoreDeps => {
  const { scope, login, conversation } = who;
  const team = scope.slackTeam ?? "";

  const controls: CoreDeps = channel
    ? {
        proposals: {
          apply: (id) =>
            deps.proposals.apply(id, {
              team,
              login,
              owners: scope.githubOrgs,
              channel,
            }),
          discard: async (id) =>
            Boolean(await deps.proposals.discard(id, team, channel)),
        },
      }
    : {
        control: {
          cancel: () => deps.control.cancel({ scope, login, conversation }),
        },
      };

  return deps.decisions
    ? {
        ...controls,
        decisions: teamsDecisions(deps.decisions, who, Boolean(channel)),
      }
    : controls;
};
