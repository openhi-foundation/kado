import type { HeldRecord, HeldWhere } from "../../substrate/types/guard";
import { sameIgnoreCase } from "../../substrate/utils/strings";
import { atLeast } from "../../substrate/types/github";
import type { Permission } from "../../substrate/types/github";
import { targetsOf, addRepository } from "./repositories";
import { githubRepositoryFromPath } from "./github-post";
import type { HeldSenders } from "./replay";

/** Where a person answered: the issue or PR, or the Slack message. */
export type HeldPlace =
  | {
      readonly kind: "github";
      readonly repository: string;
      readonly number: number;
    }
  | {
      readonly kind: "slack";
      readonly channel: string;
      /** The pressed message. */
      readonly messageTs?: string;
      /** The thread it's in, when it's in one. */
      readonly threadTs?: string;
    };

/** Who decided, as the surface they answered on knows them. */
export interface HeldDecider {
  /** Their GitHub login, when they've signed in. */
  readonly login?: string;
  /** The Slack workspace they pressed the button in. */
  readonly team?: string;
  /** Where they answered; an answer anywhere else is refused. */
  readonly at?: HeldPlace;
  /** A Slack guest, a bot, or someone from another workspace. */
  readonly guest?: boolean;
}

type HeldLocation = Pick<HeldRecord, "where" | "send">;

const sameRepository = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && sameIgnoreCase(a, b);

const githubAnswer = (
  where: HeldWhere | undefined,
  at: Extract<HeldPlace, { kind: "github" }>,
) =>
  where?.kind === "github" &&
  sameRepository(where.repository, at.repository) &&
  where.number === at.number;

const matchesThread = (
  thread: string,
  at: Extract<HeldPlace, { kind: "slack" }>,
) => thread === "dm" || (at.threadTs ?? at.messageTs) === thread;

const slackAnswer = (
  where: HeldWhere | undefined,
  at: Extract<HeldPlace, { kind: "slack" }>,
) => {
  if (where?.kind !== "slack" || where.channel !== at.channel) {
    return false;
  }

  return matchesThread(where.threadTs, at);
};

/**
 * Whether an answer came from where the question was asked: the held
 * action's own issue or PR, or its Slack thread (a held Slack post is
 * answered on its own notice). An injected run can't get an allow from a
 * comment it provoked somewhere else.
 */
export const answeredInPlace = (
  record: HeldLocation,
  at: HeldPlace | undefined,
): boolean => {
  if (!at) {
    return false;
  }

  const where = record.where;

  if (at.kind === "github") {
    return githubAnswer(where, at);
  }

  if (record.send.kind === "slack") {
    return (
      at.channel === record.send.channel && at.messageTs === record.send.ts
    );
  }

  return slackAnswer(where, at);
};

/**
 * The repositories a held action writes to, whose write access deciding
 * on it takes: every one a tool names, a GitHub post's own, and the run's.
 */
export const heldRepositories = (
  record: HeldLocation,
  runRepository?: string,
): Array<string> => {
  const found = record.send.kind === "tool" ? targetsOf(record.send.input) : [];

  if (record.send.kind === "github") {
    addRepository(found, githubRepositoryFromPath(record.send.path));
  }

  if (record.where?.kind === "github") {
    addRepository(found, record.where.repository);
  }

  addRepository(found, runRepository);

  return found;
};

const canWrite = async (
  access: NonNullable<HeldSenders["access"]>,
  repository: string,
  login: string,
) => {
  const [owner, repo] = repository.split("/");

  const permission = await access
    .permission(owner, repo, login)
    .catch((): Permission => "none");

  return atLeast(permission, "write");
};

export const checkAccess = async (
  repositories: string[],
  access: HeldSenders["access"],
  login: string,
) => {
  if (!access) {
    return "Kado can't check who may decide on that here.";
  }

  let refusal: string | undefined;

  const checkRepository = async (repository: string) => {
    if (!refusal && !(await canWrite(access, repository, login))) {
      refusal = `Only someone who can write to ${repository} can decide on that.`;
    }
  };

  for (const repository of repositories) {
    await checkRepository(repository);
  }

  return refusal;
};
