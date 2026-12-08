import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { LEAD_ROLE, PM_ROLE, setDecoyKey } from "@kado/protocol";
import { CliAccess, orgRoleCheck } from "../access";
import { S3ArtifactStore } from "../artifacts";
import {
  AssistantGitHub,
  AssistantToolHost,
  assistantTools,
  BedrockChatModel,
  CoordinatorTurns,
  Proposals,
  systemPrompt,
  turnInstructions,
  type Tool,
} from "../assistant";
import { orgOf } from "../budget";
import { chatDeadline, CliChat } from "../cli-chat";
import { createDocumentClient } from "../client";
import {
  ContextNest,
  contextNestRegistration,
  coordinatorNestDirectory,
  memoryProviderOf,
  nestKeysFrom,
} from "../contextnest";
import { Coordinator } from "../coordinator";
import { Dispatcher } from "../delivery";
import type { AdminRoutes } from "../router";
import { Figma, figmaTokenOf } from "../figma";
import { FigmaWrites } from "../figma-write";
import {
  GitHubAccountToken,
  GitHubApp,
  GitHubCheckFixes,
  GitHubFollowUps,
  GitHubLead,
  GitHubPublisher,
  GitHubUserSignIn,
  RepositoryAccess,
  GitHubBoards,
  githubWorkflowCards,
  refreshWith,
  type AccountSecret,
  GitHubCheckout,
  GitHubDeliveryTarget,
  GitHubIntegration,
  GitHubPullRequests,
  memberCheck,
  DependencyWaits,
  QaStarter,
  atLeast,
  type GitHubAppSettings,
} from "../github";
import { Guard, HeldActions, reviewAction, setOutboundGate } from "../guard";
import { sha256 } from "../ids";
import { BedrockImageModel } from "../images";
import { IntegrationRegistry, type Integration } from "../ingress";
import { Lead } from "../lead";
import { MemoryDeliveryTarget, OrgMemory } from "../memory";
import {
  routedMemory,
  type MemoryProviderRegistration,
  type OrgMemoryProvider,
} from "../memory-provider";
import {
  bedrockRates,
  metered,
  routerModel,
  type ModelKeys,
  type ModelUse,
} from "../models";
import { S3ScreenshotHost } from "../screenshots";
import { AwsSecretValues, SecretStore } from "../secrets";
import {
  conversationImages,
  SlackAdmin,
  SlackApi,
  SlackDeliveryTarget,
  SlackIntegration,
  SlackLogins,
  SlackOnboarding,
  SlackReplies,
  type SlackAppSettings,
  type SlackInstall,
  type SlackAssistant,
  type SlackInstallStore,
} from "../slack";
import { DynamoWorkflowRunStore } from "../workflows";

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

/** The installation's default monthly cap; unset or not a number, Kado's own. */
const monthlyCap = (value: string | undefined): number | undefined => {
  const usd = Number(value);
  return value && Number.isFinite(usd) && usd >= 0 ? usd : undefined;
};

let coordinator: Coordinator | undefined;

/**
 * One coordinator per Lambda container, built from the environment the CDK
 * app sets.
 */
export const getCoordinator = (): Coordinator => {
  coordinator ??= new Coordinator({
    client: createDocumentClient(),
    tableName: required("KADO_TABLE_NAME"),
    artifacts: getArtifacts(),
    leaseMs: Number(process.env.KADO_LEASE_MS ?? 120_000),
    idlePollMs: Number(process.env.KADO_IDLE_POLL_MS ?? 15_000),
    defaultMonthlyCapUsd: monthlyCap(process.env.KADO_DEFAULT_MONTHLY_CAP_USD),
    // What Bedrock publishes, for pricing every token kind a call reports.
    rates: bedrockRates(process.env.AWS_REGION ?? "us-east-1"),
  });
  // Runs read the card's labels as they are now, not as they were.
  coordinator.withLabelReader(async (c) => {
    if (!c.installationId || !c.owner || !c.repo || !c.issueNumber) {
      return undefined;
    }
    const settings = await getGitHubSettings();
    if (!settings) return undefined;
    const issue = await new GitHubApp(settings).request<{
      labels?: Array<string | { name: string }>;
    }>(
      Number(c.installationId),
      "GET",
      `/repos/${String(c.owner)}/${String(c.repo)}/issues/${Number(c.issueNumber)}`,
      undefined,
      String(c.repo),
    );
    return (issue.labels ?? []).map((l) =>
      typeof l === "string" ? l : l.name,
    );
  });
  // The outbound scan is on from the first thing this container sends.
  if (!held) getHeld();
  return coordinator;
};

let held: HeldActions | undefined;

/**
 * What the guard held, waiting for a person, and the outbound scan's
 * gate: every GitHub and Slack post this container sends is scanned.
 */
export const getHeld = (): HeldActions => {
  if (held) return held;
  const store = coordinator ?? getCoordinator();
  if (held) return held;
  held = new HeldActions(store, async () => {
    const settings = await getGitHubSettings();
    const host = await getAssistantToolHost().catch(() => undefined);
    const app = settings ? new GitHubApp(settings) : undefined;
    return {
      ...(app ? { github: app, access: new RepositoryAccess(app) } : {}),
      slack: {
        api: new SlackApi(),
        token: async (team: string) =>
          (await slackInstalls().get(team))?.botToken,
      },
      ...(host
        ? {
            tool: (name: string, input: Record<string, unknown>, a) =>
              host.run(name, input, a, { allowed: true }),
          }
        : {}),
    };
  });
  setOutboundGate(held);
  return held;
};

/**
 * The guard's reviewer for an agent's own tool calls: the router's small
 * model judges what the worker's rules sent it.
 */
export const getGuardReviewer =
  () =>
  async (
    assignment: { readonly instructions: string; readonly repository: string },
    request: { tool: string; input: string; why: string },
  ) =>
    reviewAction(
      await getRouter({
        org: orgOf(assignment.repository),
        purpose: "guard_review",
      }).catch(() => undefined),
      {
        request: assignment.instructions,
        tool: request.tool,
        input: request.input,
        why: request.why,
      },
    );

/**
 * What an installation adds to the public build: a hosted build installs it
 * once at start (src/lambda/hosted/). The public build installs none.
 */
export interface MemoryExtension {
  /** A memory provider that replaces the connected-nest one under its name. */
  readonly provider: (deps: {
    readonly coordinator: Coordinator;
    readonly nest?: ContextNest;
  }) => MemoryProviderRegistration;
  /** Admin routes for it. */
  readonly routes: (deps: {
    readonly coordinator: Coordinator;
  }) => (admin: AdminRoutes) => void;
}

let extension: MemoryExtension | undefined;
export const installMemoryExtension = (installed: MemoryExtension): void => {
  extension = installed;
};

/** The extension's provider names and routes, for the router. */
export const getMemoryExtension = () => {
  if (!extension) return {};
  const registration = extension.provider({
    coordinator: getCoordinator(),
    nest: getContextNest(),
  });
  return {
    builtInMemory: [registration.name],
    routes: extension.routes({ coordinator: getCoordinator() }),
  };
};

let memory: OrgMemoryProvider | undefined;

/** The notes Kado keeps about each organization, in the same table. */
export const getMemory = (): OrgMemoryProvider => {
  const nest = getContextNest();
  memory ??= routedMemory(
    new OrgMemory(
      createDocumentClient(),
      required("KADO_TABLE_NAME"),
      undefined,
      getCoordinator().kadoOrgs,
    ),
    async (owner) => memoryProviderOf(getCoordinator())(owner),
    extension
      ? [extension.provider({ coordinator: getCoordinator(), nest })]
      : nest
        ? [contextNestRegistration(nest)]
        : [],
  );
  return memory;
};

/**
 * Nest keys, from `kado org connect contextnest`, read at most every five
 * minutes (a fresh read when a connection is just being tested). None when
 * the installation has no ContextNest secret.
 */
let nestKeys: { at: number; keys: Record<string, string> } | undefined;
let contextNest: ContextNest | undefined;
export const getContextNest = (): ContextNest | undefined => {
  const arn = process.env.KADO_CONTEXTNEST_SECRET_ARN;
  if (!arn) return undefined;
  contextNest ??= new ContextNest(
    coordinatorNestDirectory(getCoordinator()),
    nestKeysFrom(async (fresh) => {
      if (fresh || !nestKeys || Date.now() - nestKeys.at > 5 * 60_000) {
        const result = await new SecretsManagerClient({}).send(
          new GetSecretValueCommand({ SecretId: arn }),
        );
        nestKeys = {
          at: Date.now(),
          keys: JSON.parse(result.SecretString ?? "{}") as Record<
            string,
            string
          >,
        };
      }
      return nestKeys.keys;
    }),
  );
  return contextNest;
};

/** An organization's roles, as Kado keeps them, for the router to pick from. */
const orgRoles = async (owner: string) =>
  (await getCoordinator().orgRoles(owner)).roles;

/** Membership checks for notes, once GitHub is connected. */
export const getMembers = async () => {
  const settings = await getGitHubSettings();
  return settings ? memberCheck(new GitHubApp(settings)) : undefined;
};

let secretStore: SecretStore | undefined;

/**
 * Logins QA runs may use: values in Secrets Manager under the
 * installation's prefix, names in the table. None without the prefix.
 */
export const getSecrets = (): SecretStore | undefined => {
  const prefix = process.env.KADO_SECRET_PREFIX;
  if (!prefix) return undefined;
  secretStore ??= new SecretStore(
    createDocumentClient(),
    required("KADO_TABLE_NAME"),
    new AwsSecretValues(prefix),
    undefined,
    getCoordinator().kadoOrgs,
  );
  return secretStore;
};

/** Where QA screenshots are published, once the bucket is deployed. */
const getScreenshotHost = () => {
  const bucket = process.env.KADO_SCREENSHOTS_BUCKET;
  const domain = process.env.KADO_SCREENSHOTS_DOMAIN;
  return bucket && domain ? new S3ScreenshotHost(bucket, domain) : undefined;
};

/** The image model runs may use, once the installation names one. */
const getImages = () => {
  const model = process.env.KADO_IMAGE_MODEL;
  return model
    ? {
        model: new BedrockImageModel(model),
        artifacts: getArtifacts(),
        host: getScreenshotHost(),
      }
    : undefined;
};

/** QA runs: asked for, or started when a card enters Testing. */
const qaWith = (app: GitHubApp) =>
  new QaStarter(app, getCoordinator(), getMemory(), getSecrets());

let artifacts: S3ArtifactStore | undefined;

const getArtifacts = () => {
  artifacts ??= new S3ArtifactStore(required("KADO_ARTIFACT_BUCKET"));
  return artifacts;
};

let github: Promise<GitHubAppSettings | undefined> | undefined;
let githubFetchedAt = 0;

/** Re-read so a reconnect (new webhook secret) reaches warm containers. */
const GITHUB_SETTINGS_TTL_MS = 5 * 60_000;

/**
 * The GitHub App settings an operator stored with `kado connect github`.
 * Until then the secret holds a placeholder and GitHub is not connected.
 */
export const getGitHubSettings = (): Promise<GitHubAppSettings | undefined> => {
  const arn = process.env.KADO_GITHUB_SECRET_ARN;
  if (!arn) return Promise.resolve(undefined);
  if (Date.now() - githubFetchedAt > GITHUB_SETTINGS_TTL_MS) github = undefined;
  if (!github) githubFetchedAt = Date.now();
  github ??= new SecretsManagerClient({})
    .send(new GetSecretValueCommand({ SecretId: arn }))
    .then((result) => {
      const parsed = JSON.parse(
        result.SecretString ?? "{}",
      ) as Partial<GitHubAppSettings>;
      if (parsed.appId && parsed.privateKey && parsed.webhookSecret) {
        return withLinkedOrgs(parsed as GitHubAppSettings);
      }
      // Not connected yet: look again next time instead of caching that.
      github = undefined;
      return undefined;
    })
    .catch((error: unknown) => {
      github = undefined;
      throw error;
    });
  return github;
};

/**
 * Organizations linked to a Slack workspace through onboarding are served
 * as if they were on the settings' list.
 */
const withLinkedOrgs = async (
  settings: GitHubAppSettings,
): Promise<GitHubAppSettings> => {
  const linked = (await getCoordinator().listOrgLinks()).map((l) => l.org);
  return {
    ...settings,
    allowedOwners: [...(settings.allowedOwners ?? []), ...linked],
  };
};

let account: GitHubAccountToken | undefined;

/**
 * The account's user token, when an operator connected it with
 * `kado github connect-account`. One per container, so its cache lasts.
 */
const getAccount = (app: GitHubApp): GitHubAccountToken | undefined => {
  const arn = process.env.KADO_GITHUB_ACCOUNT_SECRET_ARN;
  if (!arn) return undefined;
  const secrets = new SecretsManagerClient({});
  account ??= new GitHubAccountToken(
    {
      read: async () => {
        const result = await secrets.send(
          new GetSecretValueCommand({ SecretId: arn }),
        );
        const parsed = JSON.parse(
          result.SecretString ?? "{}",
        ) as Partial<AccountSecret>;
        // A placeholder until connected.
        return parsed.refreshToken ? (parsed as AccountSecret) : undefined;
      },
      write: async (secret) => {
        await secrets.send(
          new PutSecretValueCommand({
            SecretId: arn,
            SecretString: JSON.stringify(secret),
          }),
        );
      },
    },
    getCoordinator(),
    refreshWith(app.webUrl),
  );
  return account;
};

/** Workflow runs live in the coordinator's table, so restarts keep them. */
export const workflowCardsWith = (app: GitHubApp) =>
  githubWorkflowCards(
    app,
    getCoordinator(),
    boardsWith(app),
    new DynamoWorkflowRunStore(
      createDocumentClient(),
      required("KADO_TABLE_NAME"),
    ),
  );

const boardsWith = (app: GitHubApp) =>
  new GitHubBoards(
    app,
    getCoordinator(),
    undefined,
    undefined,
    getAccount(app),
  );

export const getBoards = async (): Promise<GitHubBoards | undefined> => {
  const settings = await getGitHubSettings();
  return settings ? boardsWith(new GitHubApp(settings)) : undefined;
};

let slack: Promise<SlackAppSettings | undefined> | undefined;
let slackFetchedAt = 0;

/**
 * The Slack app's credentials an operator stored with `kado slack connect`.
 * Until then the secret holds a placeholder and Slack is not connected.
 */
const getSlackSettings = (): Promise<SlackAppSettings | undefined> => {
  const arn = process.env.KADO_SLACK_SECRET_ARN;
  if (!arn) return Promise.resolve(undefined);
  if (Date.now() - slackFetchedAt > GITHUB_SETTINGS_TTL_MS) slack = undefined;
  if (!slack) slackFetchedAt = Date.now();
  slack ??= new SecretsManagerClient({})
    .send(new GetSecretValueCommand({ SecretId: arn }))
    .then((result) => {
      const parsed = JSON.parse(
        result.SecretString ?? "{}",
      ) as Partial<SlackAppSettings>;
      if (parsed.signingSecret && parsed.clientId && parsed.clientSecret) {
        return parsed as SlackAppSettings;
      }
      slack = undefined;
      return undefined;
    })
    .catch((error: unknown) => {
      slack = undefined;
      throw error;
    });
  return slack;
};

/**
 * Bot tokens by workspace, in one secret the OAuth callback writes. Installs
 * are rare, so a read before every write is enough.
 */
export const slackInstalls = (): SlackInstallStore => {
  const arn = required("KADO_SLACK_INSTALLS_SECRET_ARN");
  const secrets = new SecretsManagerClient({});
  const read = async (): Promise<Record<string, SlackInstall>> => {
    const result = await secrets.send(
      new GetSecretValueCommand({ SecretId: arn }),
    );
    return JSON.parse(result.SecretString ?? "{}") as Record<
      string,
      SlackInstall
    >;
  };
  return {
    get: async (team) => (await read())[team],
    put: async (install) => {
      const all = await read();
      await secrets.send(
        new PutSecretValueCommand({
          SecretId: arn,
          SecretString: JSON.stringify({ ...all, [install.team]: install }),
        }),
      );
    },
  };
};

export const slackReplies = async (): Promise<SlackReplies | undefined> =>
  (await getSlackSettings())
    ? new SlackReplies(getCoordinator(), slackInstalls(), new SlackApi())
    : undefined;

export const getWorkflowCards = async () => {
  const settings = await getGitHubSettings();
  return settings ? workflowCardsWith(new GitHubApp(settings)) : undefined;
};

export const getPullRequests = async (): Promise<
  GitHubPullRequests | undefined
> => {
  const settings = await getGitHubSettings();
  if (!settings) return undefined;
  const app = new GitHubApp(settings);
  return new GitHubPullRequests(
    app,
    getCoordinator(),
    boardsWith(app),
    undefined,
    getMemory(),
    await slackReplies(),
  )
    .withQa(qaWith(app))
    .withLead(leadWith(app));
};

/** Kado's Slack assistant, on the model the installation names. */
/** API keys for model providers other than Bedrock, from `kado models keys`. */
const getModelKeys = async (): Promise<ModelKeys> => {
  const arn = process.env.KADO_MODEL_KEYS_SECRET_ARN;
  if (!arn) return {};
  const result = await new SecretsManagerClient({}).send(
    new GetSecretValueCommand({ SecretId: arn }),
  );
  return JSON.parse(result.SecretString ?? "{}") as ModelKeys;
};

/**
 * Kado orgs' Figma tokens, from `kado org figma`, read at most every five
 * minutes: a GitHub organization's Kado org's token first, then one kept
 * under its own login from before Kado orgs. None when the installation
 * has no Figma secret.
 */
let figmaTokens: { at: number; tokens: Record<string, string> } | undefined;
const getFigma = (): Figma | undefined => {
  const arn = process.env.KADO_FIGMA_SECRET_ARN;
  if (!arn) return undefined;
  const load = async () => {
    if (!figmaTokens || Date.now() - figmaTokens.at > 5 * 60_000) {
      const result = await new SecretsManagerClient({}).send(
        new GetSecretValueCommand({ SecretId: arn }),
      );
      figmaTokens = {
        at: Date.now(),
        tokens: JSON.parse(result.SecretString ?? "{}") as Record<
          string,
          string
        >,
      };
    }
    return figmaTokens.tokens;
  };
  return new Figma(
    async (owner) => {
      const tokens = await load();
      const kadoOrg = await getCoordinator()
        .kadoOrgFor({ githubOwner: owner })
        .catch(() => undefined);
      // An unclaimed GitHub organization's id is its login, which a Kado org
      // may share: it never reads that org's token.
      if (!kadoOrg?.seeded) return undefined;
      return figmaTokenOf(tokens, kadoOrg?.id, owner);
    },
    undefined,
    undefined,
    // Writes read the Kado org's own token only.
    async (kadoOrgId) => (await load())[kadoOrgId],
  );
};

/**
 * Writes to Figma. Plugin jobs are only queued once KADO_FIGMA_PLUGIN=1, set
 * when Kado's Figma plugin exists to run them; until then an org whose
 * Figma has no MCP write tools is told it can't be written to.
 */
const getFigmaWrites = () => {
  const figma = getFigma();
  if (!figma || !process.env.KADO_ARTIFACT_BUCKET) return undefined;
  const plugin = process.env.KADO_FIGMA_PLUGIN === "1";
  return {
    writes: new FigmaWrites(figma, plugin ? getArtifacts() : undefined),
    artifacts: getArtifacts(),
  };
};

/** The router: the catalog's model, or Haiku on Bedrock until one is set. */
const getRouter = async (use: ModelUse) => {
  const catalog = (await getCoordinator().getModelCatalog()) ?? {
    router: {
      provider: "bedrock" as const,
      model: process.env.KADO_ROUTER_MODEL ?? "us.anthropic.claude-haiku-5-5",
    },
  };
  return metered(routerModel(catalog, await getModelKeys()), use, (u, usage) =>
    getCoordinator().countModelCall(u.org, u.purpose, usage),
  );
};

/** Claude's tiers on Bedrock for turns Kado answers itself, until the catalog names them. */
const ASSISTANT_MODELS = {
  small: "us.anthropic.claude-haiku-5-5",
  standard:
    process.env.KADO_ASSISTANT_MODEL ?? "us.anthropic.claude-sonnet-5-5",
} as const;

/** The Bedrock model for a turn Kado answers in the coordinator. */
const assistantModel = async (tier: "small" | "standard") => {
  const catalog = await getCoordinator().getModelCatalog();
  return new BedrockChatModel(
    catalog?.assistant?.[tier] ?? ASSISTANT_MODELS[tier],
    undefined,
    4_000,
  );
};

/** The catalog's large model for the Lead; Opus on Bedrock until one is set. */
const leadModel = async () => {
  const catalog = await getCoordinator().getModelCatalog();
  return new BedrockChatModel(
    catalog?.assistant?.large ?? "us.anthropic.claude-opus-5-5",
    undefined,
    4_000,
  );
};

/**
 * The Lead: answers questions and stops, reads Kado's PRs before a person
 * is asked, and restarts work that gave up. Its instructions are the
 * organization's Lead role.
 */
export const leadWith = (app: GitHubApp): GitHubLead => {
  const store = getCoordinator();
  return new GitHubLead(
    app,
    store,
    new Lead({
      coordinator: store,
      memory: getMemory(),
      model: async () => leadModel(),
      instructions: async (owner) =>
        (await orgRoles(owner)).find((r) => r.name === LEAD_ROLE)
          ?.instructions ?? "",
      fileCard: async ({ owner, repository, title, body }) => {
        const issue = await app.request<{ html_url?: string }>(
          await app.installationFor(owner),
          "POST",
          `/repos/${repository}/issues`,
          { title, body },
          repository.split("/")[1],
        );
        return issue.html_url;
      },
    }),
  );
};

/**
 * When the function handling this invocation stops (epoch ms), for turns
 * answered in it; unknown outside Lambda.
 */
let invocationDeadline: number | undefined;
export const setInvocationDeadline = (at: number | undefined) => {
  invocationDeadline = at;
};

/** Kado's conversations: routing, a turn's instructions, and proposals. */
const assistantFor = (
  settings: GitHubAppSettings,
  app: GitHubApp,
  access: RepositoryAccess,
): SlackAssistant => {
  const reads = new AssistantGitHub(
    app,
    getCoordinator(),
    boardsWith(app),
    access,
  );
  // Turns that need only Kado's tools are answered here, without a machine.
  const turns = new CoordinatorTurns({
    coordinator: getCoordinator(),
    tools: assistantToolsFor(settings, app, access),
    model: assistantModel,
    system: systemPrompt(getCoordinator()),
    pm: async (owner) =>
      (await orgRoles(owner)).find((r) => r.name === PM_ROLE)?.instructions,
    log: (line) => console.log(JSON.stringify(line)),
  });
  return {
    proposals: new Proposals(getCoordinator(), reads, boardsWith(app)),
    router: (use: ModelUse) => getRouter(use).catch(() => undefined),
    roles: orgRoles,
    instructions: turnInstructions(getCoordinator()),
    answer: (args) => turns.answer({ ...args, deadline: invocationDeadline }),
  };
};

/**
 * `kado chat`: the same assistant, tools and proposals as a Slack DM,
 * answered in the API's own function for a person signed in from a terminal.
 */
export const getChat = async (): Promise<CliChat | undefined> => {
  const settings = await getGitHubSettings();
  if (!settings) return undefined;
  const app = new GitHubApp(settings);
  const access = new RepositoryAccess(app);
  const store = getCoordinator();
  const turns = new CoordinatorTurns({
    coordinator: store,
    tools: assistantToolsFor(settings, app, access),
    model: assistantModel,
    system: systemPrompt(store),
    pm: async (owner) =>
      (await orgRoles(owner)).find((r) => r.name === PM_ROLE)?.instructions,
    log: (line) => console.log(JSON.stringify(line)),
  });
  return new CliChat({
    chats: store,
    orgs: store.kadoOrgs,
    role: orgRoleCheck(app),
    answer: (args) =>
      turns.answer({
        ...args,
        deadline: chatDeadline(),
      }),
    proposals: new Proposals(
      store,
      new AssistantGitHub(app, store, boardsWith(app), access),
      boardsWith(app),
    ),
  });
};

/**
 * The tools a conversation turn's agent calls back for, when both Slack and
 * GitHub are connected.
 */
export const getAssistantToolHost = async (): Promise<
  AssistantToolHost | undefined
> => {
  const settings = await getGitHubSettings();
  if (!settings?.clientId || !(await getSlackSettings())) return undefined;
  const app = new GitHubApp(settings);
  return new AssistantToolHost(
    assistantToolsFor(settings, app, new RepositoryAccess(app)),
    getCoordinator(),
    slackInstalls(),
    new SlackApi(),
    // Every call a run's agent makes is checked before it acts.
    new Guard(getCoordinator(), getHeld(), (use) =>
      getRouter(use).catch(() => undefined),
    ),
  );
};

/**
 * Kado's assistant tools: what a conversation turn's agent calls back for
 * from a machine, and what a turn answered in the coordinator calls.
 */
const assistantToolsFor = (
  settings: GitHubAppSettings,
  app: GitHubApp,
  access: RepositoryAccess,
): Array<Tool> => {
  const reads = new AssistantGitHub(
    app,
    getCoordinator(),
    boardsWith(app),
    access,
  );
  const proposals = new Proposals(getCoordinator(), reads, boardsWith(app));
  const api = new SlackApi();
  const admin = new SlackAdmin(getCoordinator(), slackInstalls(), api);
  // start_work builds the same task an assignment would.
  const issues = new GitHubIntegration(
    app,
    settings.webhookSecret,
    undefined,
    boardsWith(app),
    undefined,
    undefined,
    getMemory(),
    getCoordinator(),
    // The router applies boards' rules for starting cards.
    {
      router: (use: ModelUse) => getRouter(use).catch(() => undefined),
      roles: orgRoles,
      instructions: turnInstructions(getCoordinator()),
    },
  )
    .withFigma(getFigma())
    .withQa(qaWith(app))
    .withWorkflows(workflowCardsWith(app));
  return assistantTools({
    github: reads,
    proposals,
    coordinator: getCoordinator(),
    admin,
    memory: getMemory(),
    followUps: new GitHubFollowUps(app, getCoordinator()),
    startIssue: (args) => issues.workOnIssue(args),
    waits: new DependencyWaits(app, getCoordinator()),
    shelve: async (contentId, owner) => {
      await boardsWith(app).move(contentId, "ready", { owner });
    },
    figma: getFigma(),
    figmaWrites: getFigmaWrites(),
    images: getImages(),
    qa: qaWith(app),
    secrets: getSecrets(),
    direct: async (team, user, text) => {
      const replies = await slackReplies();
      if (!replies) throw new Error("Slack isn't set up");
      return replies.direct(team, user, text);
    },
    threadImages: async (c) => {
      const install = await slackInstalls().get(c.team);
      return install
        ? conversationImages(api, install.botToken, c.channel, c.threadTs)
        : [];
    },
  });
};

export const getIntegrations = async (): Promise<IntegrationRegistry> => {
  await loadDecoyKey();
  const integrations: Array<Integration> = [];
  const settings = await getGitHubSettings();
  const app = settings ? new GitHubApp(settings) : undefined;
  const replies = await slackReplies();
  if (settings && app) {
    integrations.push(
      new GitHubIntegration(
        app,
        settings.webhookSecret,
        undefined,
        boardsWith(app),
        new GitHubPullRequests(
          app,
          getCoordinator(),
          boardsWith(app),
          undefined,
          getMemory(),
          replies,
        )
          .withQa(qaWith(app))
          .withLead(leadWith(app)),
        undefined,
        getMemory(),
        getCoordinator(),
        {
          router: (use: ModelUse) => getRouter(use).catch(() => undefined),
          roles: orgRoles,
          instructions: turnInstructions(getCoordinator()),
        },
      )
        .withFigma(getFigma())
        .withQa(qaWith(app))
        .withHeld(getHeld())
        .withWorkflows(workflowCardsWith(app)),
    );
  }
  const slackSettings = await getSlackSettings();
  if (slackSettings && replies) {
    const api = new SlackApi();
    const admin = new SlackAdmin(getCoordinator(), slackInstalls(), api);
    // Who people are on GitHub needs the App's OAuth client.
    const people =
      app && settings?.clientId && settings.clientSecret
        ? {
            onboarding: new SlackOnboarding(
              getCoordinator(),
              api,
              app,
              new GitHubUserSignIn(
                app,
                {
                  clientId: settings.clientId,
                  clientSecret: settings.clientSecret,
                },
                settings.apiUrl,
              ),
              slackSettings.signingSecret,
              undefined,
              undefined,
              admin,
            ),
            access: new RepositoryAccess(app),
          }
        : undefined;
    // The assistant needs to know who people are on GitHub.
    const helper =
      settings && app && people
        ? assistantFor(settings, app, people.access)
        : undefined;
    // Logins for QA, added by members who can write to the repository.
    const store = getSecrets();
    const logins =
      app && people && store
        ? new SlackLogins(
            getCoordinator(),
            slackInstalls(),
            api,
            store,
            async (owner, repo, login) =>
              (await memberCheck(app)(owner, login)) &&
              atLeast(
                await people.access.permission(owner, repo, login),
                "write",
              ),
          )
        : undefined;
    integrations.push(
      new SlackIntegration(
        slackSettings,
        slackInstalls(),
        getCoordinator(),
        replies,
        app,
        api,
        undefined,
        undefined,
        people,
        admin,
        helper,
      )
        .withLogins(logins)
        .withHeld(getHeld()),
    );
  }
  return new IntegrationRegistry(integrations);
};

export const getCheckout = async (): Promise<GitHubCheckout | undefined> => {
  const settings = await getGitHubSettings();
  return settings ? new GitHubCheckout(new GitHubApp(settings)) : undefined;
};

export const getDispatcher = async (): Promise<Dispatcher> => {
  await loadDecoyKey();
  const settings = await getGitHubSettings();
  const app = settings ? new GitHubApp(settings) : undefined;
  const replies = await slackReplies();
  return new Dispatcher(getCoordinator(), [
    new MemoryDeliveryTarget(
      getCoordinator(),
      getMemory(),
      app ? memberCheck(app) : undefined,
    ),
    ...(app
      ? [
          new GitHubDeliveryTarget(
            app,
            getCoordinator(),
            getArtifacts(),
            boardsWith(app),
            getMemory(),
            replies ? (thread, text) => replies.post(thread, text) : undefined,
          )
            .withQa({
              screenshots: getScreenshotHost(),
              secrets: getSecrets(),
              ...(replies ? { slack: replies } : {}),
            })
            .withHeld(getHeld())
            .withLead(leadWith(app)),
        ]
      : []),
    ...(replies
      ? [
          new SlackDeliveryTarget(
            getCoordinator(),
            replies,
            app
              ? {
                  app,
                  publisher: new GitHubPublisher(
                    app,
                    getCoordinator(),
                    getArtifacts(),
                  ).withSecrets(getSecrets()),
                  fixes: new GitHubCheckFixes(
                    app,
                    getCoordinator(),
                    undefined,
                    undefined,
                    getMemory(),
                    replies,
                  ),
                  followUps: new GitHubFollowUps(app, getCoordinator()),
                }
              : undefined,
            getMemory(),
          )
            .withHeld(getHeld())
            .withLead(app ? leadWith(app) : undefined),
        ]
      : []),
  ]);
};

let decoyKeyLoaded: Promise<void> | undefined;

/**
 * Sets the installation's decoy key from its secret, once per container, so
 * the coordinator recognizes the decoys the workers plant. Await it before
 * anything scans. Without the secret's name (a local run) the environment's
 * KADO_DECOY_KEY applies. If the secret can't be read, this rejects and
 * so does every scan after it (no fallback to a random key). Workers that
 * aren't AWS ECS pools get no KADO_DECOY_KEY, so the decoys they plant are
 * not recognized by the coordinator's scan. The key is never logged.
 */
export const loadDecoyKey = (): Promise<void> => {
  const arn = process.env.KADO_DECOY_KEY_SECRET_ARN;
  if (!arn) return Promise.resolve();
  decoyKeyLoaded ??= new SecretsManagerClient({})
    .send(new GetSecretValueCommand({ SecretId: arn }))
    .then((result) => {
      if (!result.SecretString) {
        throw new Error("the decoy key secret has no value");
      }
      setDecoyKey(result.SecretString);
    })
    .catch((error: unknown) => {
      decoyKeyLoaded = undefined;
      throw error;
    });
  return decoyKeyLoaded;
};

let adminToken: Promise<string> | undefined;

export const getAdminToken = (): Promise<string> => {
  adminToken ??= new SecretsManagerClient({})
    .send(
      new GetSecretValueCommand({
        SecretId: required("KADO_ADMIN_SECRET_ARN"),
      }),
    )
    .then((result) => result.SecretString ?? "")
    .catch((error: unknown) => {
      adminToken = undefined;
      throw error;
    });
  return adminToken;
};

/**
 * People signing in from the CLI and putting computers in pools: needs the
 * App, for who they are and their roles in each organization. A join
 * request is posted to the organization's check-in channel when it has one.
 */
export const getAccess = async (): Promise<CliAccess | undefined> => {
  const settings = await getGitHubSettings();
  if (!settings) return undefined;
  const app = new GitHubApp(settings);
  const signIn =
    settings.clientId && settings.clientSecret
      ? new GitHubUserSignIn(
          app,
          { clientId: settings.clientId, clientSecret: settings.clientSecret },
          settings.apiUrl,
        )
      : undefined;
  const api = new SlackApi();
  return new CliAccess({
    client: createDocumentClient(),
    tableName: required("KADO_TABLE_NAME"),
    coordinator: getCoordinator(),
    ...(signIn ? { signIn } : {}),
    stateKey: sha256(
      `kado-cli-sign-in:${settings.clientSecret ?? settings.webhookSecret}`,
    ),
    role: orgRoleCheck(app),
    notify: async (owner, text) => {
      const board = (await getCoordinator().listBoards()).find(
        (b) =>
          b.board.split("/")[0].toLowerCase() === owner.toLowerCase() &&
          b.settings.checkin?.enabled,
      );
      const checkin = board?.settings.checkin;
      if (!checkin) return;
      const install = await slackInstalls().get(checkin.team);
      if (!install) return;
      await api.call("chat.postMessage", install.botToken, {
        channel: checkin.channel,
        text,
      });
    },
  });
};
