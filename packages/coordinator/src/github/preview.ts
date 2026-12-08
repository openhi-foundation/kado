import type { PreviewSettings } from "@kado/protocol";
import type { CreateTaskInput } from "../coordinator";
import type { PostedScreenshot } from "../screenshots";
import type { QaReport } from "./qa";
import { pullFiles, type PullFile, type RepoGet } from "./reviews";

const PREVIEW_MARKER = "<!-- kado:preview -->";
const END = "<!-- /kado:preview -->";

/** Files that change what a person sees; anything else gets no preview. */
const UI_FILE =
  /\.(?:tsx|jsx|vue|svelte|astro|html?|css|scss|sass|less|mdx)$|(?:^|\/)(?:components|pages|views|styles|public|app)\//i;

/** Whether a PR's files change the UI. */
export const changesUi = (files: ReadonlyArray<Pick<PullFile, "filename">>) =>
  files.some((f) => UI_FILE.test(f.filename));

/** A branch as a DNS-safe label, the way preview deploys name theirs. */
const slug = (branch: string) =>
  branch
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);

interface CheckRuns {
  readonly check_runs?: Array<{
    name: string;
    status?: string;
    conclusion?: string | null;
    details_url?: string | null;
  }>;
}
interface CombinedStatus {
  readonly statuses?: Array<{
    context: string;
    state?: string;
    target_url?: string | null;
  }>;
}

const httpsUrl = (value: string | null | undefined) =>
  value && /^https:\/\/\S+$/.test(value) ? value : undefined;

/**
 * Where a PR's preview is, as the repository's setting says to find it: its
 * template filled in, or the link of the named check run or status on the
 * head commit. Undefined when the setting names no way or nothing is there
 * yet; never a guess.
 */
export const previewUrl = async (args: {
  readonly get: RepoGet;
  readonly setting: PreviewSettings | undefined;
  readonly number: number;
  readonly branch: string;
  readonly sha: string;
}): Promise<string | undefined> => {
  const url = args.setting?.url;
  if (!url) return undefined;
  if ("template" in url) {
    return httpsUrl(
      url.template
        .replace(/\{number\}/g, String(args.number))
        .replace(/\{branch\}/g, slug(args.branch))
        .replace(/\{sha\}/g, args.sha.slice(0, 7)),
    );
  }
  const runs = await args
    .get<CheckRuns>(`/commits/${args.sha}/check-runs?per_page=100`)
    .catch(() => ({}) as CheckRuns);
  const run = runs.check_runs?.find(
    (r) =>
      r.name === url.check &&
      r.status === "completed" &&
      r.conclusion === "success",
  );
  const fromRun = httpsUrl(run?.details_url);
  if (fromRun) return fromRun;
  const combined = await args
    .get<CombinedStatus>(`/commits/${args.sha}/status`)
    .catch(() => ({}) as CombinedStatus);
  return httpsUrl(
    combined.statuses?.find(
      (s) => s.context === url.check && s.state === "success",
    )?.target_url,
  );
};

/** Whether a PR gets a preview run: it has a setting and changes the UI. */
export const wantsPreview = async (
  get: RepoGet,
  setting: PreviewSettings | undefined,
  number: number,
): Promise<boolean> =>
  Boolean(setting && (setting.start || setting.url)) &&
  changesUi(await pullFiles(get, number));

/**
 * The preview run for a PR: a QA-kind run on the PR's head that starts the
 * app or opens the repository's own preview, screenshots the changed
 * screens, and reports. It posts into the PR's status comment, not as QA.
 */
export const previewTask = async (args: {
  readonly get: RepoGet;
  readonly setting: PreviewSettings;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly sha: string;
  readonly branch: string;
  readonly taskId: string;
  readonly url?: string;
}): Promise<CreateTaskInput> => {
  const repository = `${args.owner}/${args.repo}`;
  const pr = await args.get<{
    title: string;
    body?: string | null;
    html_url: string;
    base: { ref: string };
  }>(`/pulls/${args.number}`);
  const files = await pullFiles(args.get, args.number);
  const changed = files
    .filter((f) => UI_FILE.test(f.filename))
    .slice(0, 40)
    .map((f) => `- ${f.filename}`);
  const { start } = args.setting;
  const how = args.url
    ? [
        `The repository deploys a preview of this PR at ${args.url}. Open that; don't start the app yourself.`,
      ]
    : start
      ? [
          `Start the app from the checkout, in the background, with: \`${start.command}\``,
          ...(Object.keys(start.env).length
            ? [
                `Set these in its environment: ${Object.entries(start.env)
                  .map(([k, v]) => `${k}=${v}`)
                  .join(", ")}`,
              ]
            : []),
          `Wait until http://localhost:${start.port} answers, then use that. It is only for you: nothing is exposed, so never put the address in your report. Stop it when you're done.`,
        ]
      : [];
  return {
    kind: "qa",
    requiredCapabilities: ["qa"],
    source: {
      kind: "github",
      deliveryId: `preview:${repository}#${args.number}@${args.sha}`,
      link: pr.html_url,
      context: {
        installationId: args.installationId,
        owner: args.owner,
        repo: args.repo,
        defaultBranch: pr.base.ref,
        issueNumber: args.number,
        qa: 1,
        preview: 1,
        previewTaskId: args.taskId,
        previewSha: args.sha,
        ...(args.url ? { previewUrl: args.url } : {}),
        requestedBy: "kado",
      },
    },
    title: `Preview ${repository}#${args.number}: ${pr.title}`.slice(0, 200),
    instructions: [
      `Preview pull request ${repository}#${args.number}: ${pr.title}`,
      pr.html_url,
      "",
      pr.body?.trim() || "(no description)",
      "",
      "## What to do",
      "",
      ...how,
      "Take one screenshot of each screen the PR changes, signed in only if the app needs it and you have a login. Don't test beyond that: this is a preview for reviewers, not QA.",
      "",
      "## Files that change the UI",
      "",
      ...changed,
      "",
      `The checkout is the PR's head, ${args.sha.slice(0, 7)}. In your report, \`steps\` has one entry per screen, with its screenshot.`,
    ].join("\n"),
    repository,
    baseRef: args.sha,
  };
};

/**
 * The preview block for the status comment: the shareable link when the
 * repository deploys previews (never a run-local address), and the
 * screenshots inline.
 */
export const previewSection = (args: {
  readonly report: QaReport;
  readonly screenshots: ReadonlyArray<PostedScreenshot>;
  readonly url?: string;
}): string => {
  const shots = args.screenshots.filter((s) => s.url);
  const named = new Set<string>();
  const lines = args.report.steps.flatMap((s) => {
    const shot = shots.find((x) => x.name === s.screenshot);
    if (!shot) return [];
    named.add(shot.name);
    return [
      `${s.step.replace(/[[\]]/g, "")}`,
      "",
      `![${s.step.replace(/[[\]]/g, "")}](${shot.url})`,
      "",
    ];
  });
  const rest = shots.filter((s) => !named.has(s.name));
  return [
    PREVIEW_MARKER,
    "**Preview**",
    ...(args.url ? ["", `[Open the preview](${args.url})`] : []),
    ...(args.report.summary && !shots.length
      ? ["", args.report.summary.slice(0, 1_000)]
      : []),
    ...(lines.length ? ["", ...lines] : []),
    ...rest.flatMap((s) => ["", `![${s.caption ?? s.name}](${s.url})`]),
    END,
  ]
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
};

/** A status comment with its preview block put in, or replaced. */
export const withPreview = (status: string, section: string): string => {
  const start = status.indexOf(PREVIEW_MARKER);
  const end = status.indexOf(END);
  const kept =
    start >= 0 && end > start
      ? `${status.slice(0, start)}${status.slice(end + END.length)}`
      : status;
  return `${kept.trimEnd()}\n\n${section}`;
};
