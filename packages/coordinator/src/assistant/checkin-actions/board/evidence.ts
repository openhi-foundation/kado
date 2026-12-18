import { Refused } from "../../assistant";
import { qaCommentPassed } from "../../../github/qa";
import type { AssistantGitHub } from "../../github";
import { parseRef } from "../../github";

/** Deployments that count as evidence. */
const PRODUCTION = /^prod(uction)?$/i;

type PullGet = <T>(path: string) => Promise<T>;

type Deployment = { id: number; sha: string; environment: string };

const latestDeployments = async (get: PullGet) => {
  const deployments = await get<Deployment[]>("/deployments?per_page=50");

  const latest = new Map<string, (typeof deployments)[number]>();

  const remember = (d: (typeof deployments)[number]) => {
    if (!latest.has(d.environment)) {
      latest.set(d.environment, d);
    }
  };

  deployments.forEach(remember);

  return latest;
};

const includesMerge = async (get: PullGet, mergeSha: string, sha: string) => {
  const compared = await get<{ status?: string }>(
    `/compare/${mergeSha}...${sha}`,
  ).catch(() => undefined);

  return ["ahead", "identical"].includes(compared?.status ?? "");
};

const deploymentStatus = async (get: PullGet, d: Deployment) => {
  const [status] = await get<
    Array<{
      state: string;
      environment_url?: string;
      target_url?: string;
    }>
  >(`/deployments/${d.id}/statuses?per_page=1`);

  if (status?.state !== "success") {
    return;
  }

  return status;
};

const productionEvidence = async (
  get: PullGet,
  p: ReturnType<typeof parseRef>,
  mergeSha: string,
) => {
  const latest = await latestDeployments(get);
  const evidence: string[] = [];

  const inspect = async (d: Deployment) => {
    const status = await deploymentStatus(get, d);

    if (!status) {
      return;
    }

    if (!(await includesMerge(get, mergeSha, d.sha))) {
      return;
    }

    evidence.push(
      `${d.environment}: ${status.environment_url ?? status.target_url ?? `https://github.com/${p.owner}/${p.repo}/commit/${d.sha}`}`,
    );
  };

  for (const d of [...latest.values()].filter((deployment) =>
    PRODUCTION.test(deployment.environment),
  )) {
    await inspect(d);
  }

  return evidence;
};

const botLogin = (login?: string) =>
  (login ?? "").replace(/\[bot\]$/i, "").toLowerCase();

const matchesBot = (base: string, user?: string) => {
  if (!base || !user) {
    return true;
  }

  const login = botLogin(user);

  return login === base || login.startsWith(`${base}-`);
};

const appendQa = async (
  get: PullGet,
  { github, p }: { github: AssistantGitHub; p: ReturnType<typeof parseRef> },
  evidence: string[],
) => {
  const comments = await get<
    Array<{
      body?: string;
      html_url?: string;
      user?: { type?: string; login?: string };
    }>
  >(`/issues/${p.number}/comments?per_page=100`).catch(() => []);

  const kadoBase = botLogin(github.kadoLogin);

  const isKadoComment = (user?: (typeof comments)[number]["user"]) => {
    if (user?.type !== "Bot") {
      return false;
    }

    return matchesBot(kadoBase, user.login);
  };

  const qa = comments
    .filter(
      (m) =>
        isKadoComment(m.user) &&
        m.body?.trimStart().startsWith("<!-- kado:qa -->"),
    )
    .pop();

  if (qa?.body && qaCommentPassed(qa.body) && qa.html_url) {
    evidence.push(`QA passed: ${qa.html_url}`);
  }
};

export const readEvidence = async (
  github: AssistantGitHub,
  pullRef: string,
) => {
  const p = parseRef(pullRef);

  const pull = await github.issueRequest<{
    merged: boolean;
    merge_commit_sha: string | null;
  }>(p.owner, p.repo, "GET", `/pulls/${p.number}`);

  if (!pull.merged || !pull.merge_commit_sha) {
    throw new Refused(`${pullRef} hasn't merged`);
  }

  const get = <T>(path: string): Promise<T> =>
    github.issueRequest<T>(p.owner, p.repo, "GET", path);

  const evidence = await productionEvidence(get, p, pull.merge_commit_sha);
  await appendQa(get, { github, p }, evidence);

  return evidence;
};
