/**
 * What the Kado App asks for: everything a coworker touches on GitHub, so
 * installations approve once instead of on every new capability. Changes to
 * CI files are allowed like any other change; branch protection decides
 * whether they need review, and Kado merges only when a person asks.
 */
export const APP_PERMISSIONS: Record<string, "read" | "write"> = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  discussions: "write",
  organization_projects: "write",
  workflows: "write",
  members: "read",
  metadata: "read",
  checks: "read",
  statuses: "read",
  // Whether a change is live, from each environment's deployments.
  deployments: "read",
  // Write, to rerun a failed job the agent judged a flake.
  actions: "write",
  organization_events: "read",
  // The organization's issue types, so tickets get the right one.
  issue_types: "read",
};

/**
 * Events Kado subscribes to. Ones it does not act on yet are accepted and
 * ignored.
 */
export const APP_EVENTS: ReadonlyArray<string> = [
  "issues",
  // Renamed or moved to another account: Kado's records follow.
  "repository",
  "issue_comment",
  "sub_issues",
  "commit_comment",
  "discussion",
  "discussion_comment",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "pull_request_review_thread",
  "projects_v2_item",
  "projects_v2_status_update",
  "check_run",
  "check_suite",
  "status",
  "workflow_run",
  "workflow_job",
  /** Members leaving, so Kado forgets them. */
  "organization",
];

export const webhookUrl = (installationUrl: string) =>
  `${installationUrl.replace(/\/$/, "")}/v1/ingress/github`;

/**
 * Where GitHub sends people back after signing in to the App, or after
 * installing it during Slack onboarding. Both land on the Slack OAuth route,
 * which tells them apart by the state Kado signed.
 */
export const returnUrl = (installationUrl: string) =>
  `${installationUrl.replace(/\/$/, "")}/v1/oauth/slack`;

/**
 * The GitHub App manifest for a new installation. Creating the App from it
 * fills in the webhook URL, permissions, and events.
 */
export const gitHubAppManifest = (args: {
  name: string;
  installationUrl: string;
  homepageUrl?: string;
}) => ({
  name: args.name,
  url: args.homepageUrl ?? args.installationUrl,
  hook_attributes: { url: webhookUrl(args.installationUrl), active: true },
  callback_urls: [returnUrl(args.installationUrl)],
  setup_url: returnUrl(args.installationUrl),
  setup_on_update: false,
  request_oauth_on_install: false,
  public: false,
  default_permissions: APP_PERMISSIONS,
  default_events: APP_EVENTS,
});

const LEVEL = { read: 1, write: 2 } as const;

/**
 * What an existing App lacks compared with the set above. GitHub only allows
 * permission and event changes in the App's settings page.
 */
export const appGaps = (app: {
  permissions?: Record<string, string>;
  events?: ReadonlyArray<string>;
}) => {
  const permissions = Object.entries(APP_PERMISSIONS)
    .filter(([name, wanted]) => {
      const have = app.permissions?.[name] as keyof typeof LEVEL | undefined;
      return !have || (LEVEL[have] ?? 0) < LEVEL[wanted];
    })
    .map(([name, wanted]) => `${name}: ${wanted}`);
  const events = APP_EVENTS.filter((e) => !(app.events ?? []).includes(e));
  return { permissions, events };
};
