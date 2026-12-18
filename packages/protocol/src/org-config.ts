import { z } from "zod";
import { ApproachName } from "./approaches";
import {
  IMAGE_REF,
  LOCAL_AGENT,
  MAX_ROLE_TEXT,
  MODEL_SIZES,
  ModelCost,
  ModelSize,
  RoleName,
  type RoleDefinition,
} from "./roles";

/**
 * An organization's models and settings, a Kado setting for the
 * organization like its roles. It's written as YAML and set with
 * `kado org models set <org> --file models.yml`, the admin API or a Slack
 * proposal:
 *
 *     models:
 *       - name: qwen
 *         size: small
 *         cost: free
 *         agent: local
 *         model: qwen3.8:27b
 *         baseUrl: http://localhost:11434/v1
 *       - name: sonnet
 *         size: medium
 *         cost: paid
 *         agent: claude
 *         provider: bedrock
 *       - name: ergo
 *         size: small
 *         cost: paid
 *         agent: opencode
 *         provider: bedrock
 *         model: amazon-bedrock/us.amazon.ergo-1.0
 *     settings:
 *       labelPrefix: "role:"
 *       defaults: { small: qwen, medium: sonnet, large: sonnet }
 *       freeHeadStartMinutes: 2
 *       comparison: { enabled: true, role: jr-engineer, model: ergo, percent: 20 }
 *       roleImages:
 *         designer: registry.example.com/team/figma-tools:1
 *
 * With nothing set, Kado's built-in models and settings stand in, which
 * run work as before: Claude Haiku for small, Sonnet for medium and up,
 * and a member's local model as a free small one.
 */
/** The largest model config text Kado keeps. */
export const MAX_ORG_CONFIG_TEXT = 20_000;

const Word = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,39}$/, "a lowercase word such as claude");

const OrgModelFields = {
  /** What roles' settings and workers call it. */
  name: z
    .string()
    .regex(
      /^[a-z][a-z0-9.-]{0,39}$/,
      "lowercase letters, digits, dots and dashes, starting with a letter",
    ),
  size: ModelSize,
  cost: ModelCost,
  /** `local` for a model served on a worker's own machine, else claude, codex or opencode. */
  agent: Word,
  /** Who serves it, such as anthropic, bedrock, openai or ollama. */
  provider: z.string().max(40).optional(),
  /** The model's id for its agent; left out, the worker's own for the size. */
  model: z.string().min(1).max(200).optional(),
  /** A local server's OpenAI-compatible base URL, as a hint for workers. */
  baseUrl: z.url().optional(),
};

/** One model an organization lets its work run on, and how to run it. */
export const OrgModel = z.strictObject(OrgModelFields);
export type OrgModel = z.infer<typeof OrgModel>;

/** Stored variant of `OrgModel` for DynamoDB reads (tolerates unknown fields from rolling deploys). */
export const StoredOrgModel = z.object(OrgModelFields);

const ModelComparisonFields = {
  enabled: z.boolean().default(false),
  role: RoleName,
  /** The alternate model, by name from the organization's models. */
  model: z.string().max(40),
  /** The share of the role's cards that run on it, from 1 to 100. */
  percent: z.int().min(1).max(100),
};

/**
 * A controlled comparison: a share of one role's cards run on another
 * model, whatever the role's own agents and size say. Off until `enabled`
 * is set; each run records the model it ran on, and `kado org compare`
 * reports the models side by side.
 */
export const ModelComparison = z.strictObject(ModelComparisonFields);
export type ModelComparison = z.infer<typeof ModelComparison>;

const StoredModelComparison = z.object(ModelComparisonFields);

const orgRoleSettingsFields = (comparison: z.ZodType<ModelComparison>) => ({
  /** An issue or PR label with this prefix and a role's name picks that role. */
  labelPrefix: z.string().min(1).max(40).default("role:"),
  /** An issue label with this name hands the issue to Kado, as assigning it does: "kado" unless it says. */
  startLabel: z.string().min(1).max(50).optional(),
  /**
   * The development approach cards use when they opt in to it: a built-in
   * approach's name, or `none`. Goal-driven unless it says. A card's own
   * `Approach:` line overrides it.
   */
  approach: ApproachName.optional(),
  /** The model tried first for each size, by name. */
  defaults: z.partialRecord(ModelSize, z.string().max(40)).optional(),
  /** Send a share of one role's cards to another model, to compare them. */
  comparison: comparison.optional(),
  /**
   * How long work in a role that prefers free models waits for a worker
   * that has one before a paid one takes it.
   */
  freeHeadStartMinutes: z.number().min(0).max(60).optional(),
  /** Images roles run in by default, before a role's own. */
  roleImages: z
    .record(RoleName, z.string().regex(IMAGE_REF, "an image reference"))
    .optional(),
});

/** Settings an organization may change; each has a default. */
export const OrgRoleSettings = z.strictObject(
  orgRoleSettingsFields(ModelComparison),
);
export type OrgRoleSettings = z.infer<typeof OrgRoleSettings>;

const StoredOrgRoleSettings = z.object(
  orgRoleSettingsFields(StoredModelComparison),
);

/** Stored variant of `OrgConfig` for DynamoDB reads (tolerates rolling-deploy fields and retired built-in model names). */
export const StoredOrgConfig = z.object({
  models: z.array(StoredOrgModel).default([]),
  settings: StoredOrgRoleSettings.default({ labelPrefix: "role:" }),
});

export const OrgConfig = z
  .strictObject({
    models: z.array(OrgModel).max(50).default([]),
    settings: OrgRoleSettings.default({ labelPrefix: "role:" }),
  })
  .superRefine((value, ctx) => {
    const names = new Set<string>();
    value.models.forEach((m, i) => {
      if (names.has(m.name)) {
        ctx.addIssue({
          code: "custom",
          message: `"${m.name}" is listed twice`,
          path: ["models", i, "name"],
        });
      }
      names.add(m.name);
    });
    const known = new Set([...names, ...BUILT_IN_MODELS.map((m) => m.name)]);
    for (const [size, name] of Object.entries(value.settings.defaults ?? {})) {
      if (name && !known.has(name)) {
        ctx.addIssue({
          code: "custom",
          message: `the default for ${size} is "${name}", which isn't one of the models`,
          path: ["settings", "defaults", size],
        });
      }
    }
    const comparison = value.settings.comparison;
    if (comparison && !known.has(comparison.model)) {
      ctx.addIssue({
        code: "custom",
        message: `the comparison model is "${comparison.model}", which isn't one of the models`,
        path: ["settings", "comparison", "model"],
      });
    }
  });
export type OrgConfig = z.infer<typeof OrgConfig>;

/** Amazon Ergo through OpenCode and Bedrock's US inference profile. */
const ERGO: OrgModel = {
  name: "ergo",
  size: "small",
  cost: "paid",
  agent: "opencode",
  provider: "bedrock",
  model: "amazon-bedrock/us.amazon.ergo-1.0",
};

/**
 * Kado's models when an organization lists none. Ergo, through OpenCode and
 * Bedrock, is Jr Engineer's paid model. Without an id, a worker runs its
 * own model for the size (a pool's Haiku for small, Sonnet for medium and
 * up); `local` is any model a member serves.
 */
export const BUILT_IN_MODELS: ReadonlyArray<OrgModel> = [
  { name: "local", size: "small", cost: "free", agent: LOCAL_AGENT },
  { name: "haiku", size: "small", cost: "paid", agent: "claude" },
  { name: "sonnet", size: "medium", cost: "paid", agent: "claude" },
  { name: "codex", size: "medium", cost: "paid", agent: "codex" },
  ERGO,
  { name: "opencode", size: "medium", cost: "paid", agent: "opencode" },
];

/** Which model each size tries first when an organization doesn't say. */
export const BUILT_IN_DEFAULTS: Partial<Record<ModelSize, string>> = {
  tiny: "haiku",
  small: "haiku",
  medium: "sonnet",
  large: "sonnet",
  huge: "sonnet",
};

/** An organization's config with nothing of its own: the built-ins. */
export const BUILT_IN_CONFIG: OrgConfig = {
  models: [...BUILT_IN_MODELS],
  settings: { labelPrefix: "role:", defaults: { ...BUILT_IN_DEFAULTS } },
};

/**
 * The config as Kado uses it: the organization's models when it lists
 * any (else the built-ins), and its settings over the defaults.
 */
export const effectiveConfig = (config?: OrgConfig): OrgConfig =>
  config
    ? {
        // An organization's own list still gets Ergo, Jr Engineer's paid
        // model, unless it names its own.
        models: config.models.length
          ? config.models.some((m) => m.name === "ergo")
            ? config.models
            : [...config.models, ERGO]
          : [...BUILT_IN_MODELS],
        settings: {
          ...config.settings,
          defaults: {
            ...(config.models.length ? {} : BUILT_IN_DEFAULTS),
            ...config.settings.defaults,
          },
        },
      }
    : BUILT_IN_CONFIG;

const rank = (size: ModelSize) => MODEL_SIZES.indexOf(size);

/**
 * The models a role's work at this size may run on, in the order to try
 * them: models of the size and of the next size up the organization has;
 * none at or above it, the largest below. Then the role's cost and agents
 * narrow them. Free first when the role prefers free, then the size's
 * default, then as listed.
 */
export const modelsFor = (
  role: Pick<RoleDefinition, "prefer" | "cost" | "agents">,
  size: ModelSize,
  config: OrgConfig,
): Array<OrgModel> => {
  const allowed = config.models.filter(
    (m) =>
      (!role.cost || m.cost === role.cost) &&
      (role.agents.length === 0 || role.agents.includes(m.agent)),
  );
  const at = allowed.filter((m) => m.size === size);
  const above = allowed
    .filter((m) => rank(m.size) > rank(size))
    .sort((a, b) => rank(a.size) - rank(b.size));
  const next = above.length
    ? above.filter((m) => m.size === above[0].size)
    : [];
  let found = [...at, ...next];
  if (found.length === 0) {
    const below = allowed
      .filter((m) => rank(m.size) < rank(size))
      .sort((a, b) => rank(b.size) - rank(a.size));
    found = below.filter((m) => m.size === below[0]?.size);
  }
  const preferred = config.settings.defaults?.[size];
  const score = (m: OrgModel) =>
    (role.prefer === "free" && m.cost === "free" ? 0 : 2) +
    (m.name === preferred ? 0 : 1);
  return found
    .map((m, i) => ({ m, i }))
    .sort((a, b) => score(a.m) - score(b.m) || a.i - b.i)
    .map(({ m }) => m);
};

/** A number from 0 to 99 for a key, the same every time: a polynomial hash of its text. */
const bucketOf = (text: string): number => {
  let hash = 7;
  for (let i = 0; i < text.length; i++) {
    hash = (hash * 31 + text.charCodeAt(i)) % 1000003;
  }
  return hash % 100;
};

/**
 * The alternate model a card's work goes to, when the organization's
 * comparison is on for the role and the card falls in its share. The card
 * (its task id) decides, so every run on it, fixes and follow-ups included,
 * stays on the same model. Undefined for everything else.
 */
export const comparisonModel = (
  config: OrgConfig,
  role: Pick<RoleDefinition, "name">,
  card: string,
): OrgModel | undefined => {
  const comparison = config.settings.comparison;
  if (!comparison?.enabled || comparison.role !== role.name) return undefined;
  if (bucketOf(`${comparison.role}:${card}`) >= comparison.percent) {
    return undefined;
  }
  return [...config.models, ...BUILT_IN_MODELS].find(
    (m) => m.name === comparison.model,
  );
};

/** The body that sets a role: its markdown, frontmatter and body. */
export const SetRoleRequest = z.strictObject({
  text: z.string().min(1).max(MAX_ROLE_TEXT),
});
export type SetRoleRequest = z.infer<typeof SetRoleRequest>;

/** The body that sets an organization's models and settings: its YAML. */
export const SetOrgModelsRequest = z.strictObject({
  text: z.string().max(MAX_ORG_CONFIG_TEXT),
});
export type SetOrgModelsRequest = z.infer<typeof SetOrgModelsRequest>;

/** The body that sets an organization's workflow registry: YAML or JSON. */
export const SetOrgWorkflowsRequest = z.strictObject({
  text: z.string().max(200_000),
});
export type SetOrgWorkflowsRequest = z.infer<typeof SetOrgWorkflowsRequest>;
