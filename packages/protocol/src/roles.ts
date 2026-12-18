import { z } from "zod";

/**
 * Roles are what an organization wants done in its worker queues: PM, Jr
 * Engineer, Designer. Each is a Kado setting for the organization, kept by
 * Kado like its board and repository settings and set through the CLI
 * (`kado roles set <org> <name> --file role.md`), the admin API or a
 * Slack proposal. Kado ships a few built in; a role with the same name
 * replaces one.
 *
 * A role is written as markdown: the frontmatter says what it needs, and
 * the body is added to the agent's prompt for every task in it:
 *
 *     ---
 *     description: Small fixes, follow-ups, rebases, lint and flaky checks
 *     size: small
 *     prefer: free
 *     needs: browser
 *     image: 123456789012.dkr.ecr.us-east-1.amazonaws.com/kado-pool-web:1
 *     ---
 *     Keep changes small. Ask before touching anything outside the ticket.
 */

/** How a role is named in what's wrong with it: "role designer". */
export const roleLabel = (name: string) => `role ${name}`;

/** The largest role text Kado keeps, frontmatter and body. */
export const MAX_ROLE_TEXT = 20_000;

/**
 * How big a model is, on a scale that doesn't depend on who serves it. A
 * role names the size it needs; an organization's models say theirs.
 */
export const MODEL_SIZES = [
  "tiny",
  "small",
  "medium",
  "large",
  "huge",
] as const;
export const ModelSize = z.enum(MODEL_SIZES);
export type ModelSize = z.infer<typeof ModelSize>;

export const sizeRank = (size: ModelSize) => MODEL_SIZES.indexOf(size);

/** The size a runtime keeps models for: tiny and small share small, huge and large share large. */
export const tierOfSize = (size: ModelSize): ModelSize =>
  size === "tiny" || size === "small"
    ? "small"
    : size === "medium"
      ? "medium"
      : "large";

/** A size name, case and spacing aside. */
export const parseSize = (value: string): ModelSize | undefined => {
  const name = value.trim().toLowerCase();
  return ModelSize.safeParse(name).success ? (name as ModelSize) : undefined;
};

/** Whether a model costs per use or runs on someone's own machine for nothing. */
export const ModelCost = z.enum(["free", "paid"]);
export type ModelCost = z.infer<typeof ModelCost>;

/** A role's name: lowercase letters, digits and dashes. */
export const RoleName = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,39}$/,
    "lowercase letters, digits and dashes, starting with a letter, at most 40",
  );
export type RoleName = z.infer<typeof RoleName>;

/**
 * An agent a role may run on: `local` for a model served on a pool
 * member's own machine, or an agent such as `claude`, `codex` or
 * `opencode`.
 */
export const LOCAL_AGENT = "local";
const Word = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,39}$/, "a lowercase word such as claude");

/** Tooling a role needs on its machine, such as `browser` or `figma`. */
export const Tooling = Word;

/**
 * Any image reference, as a role or an organization's settings may
 * name one. Self-hosted workers pull it; a cloud pool runs it only when
 * the pool's cloud accepts it and the pool allows organizations' images.
 */
export const IMAGE_REF =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::\d+)?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[\w.-]{1,128}|@sha256:[0-9a-f]{64})?$/;

/** A container image with a role's tooling, built FROM Kado's worker image. */
export const PoolImage = z.string().regex(IMAGE_REF, "an image reference");

/** How much of a role's instructions an agent is given, at most. */
export const MAX_ROLE_INSTRUCTIONS = 8_000;

/** A role as Kado uses it, built in or set by an organization. */
export const RoleDefinition = z.object({
  name: RoleName,
  /** For people: "Jr Engineer". */
  displayName: z.string().min(1).max(60),
  /** One line the router reads to pick the role. */
  description: z.string().min(1).max(300),
  /** The model size it needs at least; bigger work needs more. */
  size: ModelSize,
  /** Try free models first (the head start for local workers). */
  prefer: z.literal("free").optional(),
  /** Only models of this cost. */
  cost: ModelCost.optional(),
  /** Agents that may run it, in order of preference; empty for any. */
  agents: z.array(Word).max(10),
  /** Tooling its machine needs. */
  needs: z.array(Tooling).max(10),
  /** False for `needs: none`: answered in the coordinator, no machine. */
  machine: z.boolean(),
  /** A cloud image with its tooling, used where the pool allows it. */
  image: z.string().max(300).optional(),
  /** The markdown body, added to the agent's prompt. */
  instructions: z.string().max(MAX_ROLE_INSTRUCTIONS),
  /** Whether this role's notes publish as Kado's own memory instead of proposals. */
  canWriteMemory: z.boolean().optional(),
  /** Whether this role may call Figma write tools. */
  canWriteFigma: z.boolean().optional(),
  /** Whether this role may generate images by default. */
  canGenerateImages: z.boolean().optional(),
  source: z.enum(["built-in", "product", "org"]),
});
export type RoleDefinition = z.infer<typeof RoleDefinition>;

/** Names of the built-in roles Kado itself relies on. */
export const PM_ROLE = "pm";
export const JR_ENGINEER = "jr-engineer";
export const SR_ENGINEER = "sr-engineer";
export const REVIEWER_ROLE = "reviewer";
export const QA_ROLE = "qa";
export const LEAD_ROLE = "lead";
export const ARCHITECT_ROLE = "architect";

/** What the Lead may spend of an organization's monthly cap, unless it sets its own. */
export const DEFAULT_LEAD_SHARE = 0.3;

/** The Lead's instructions: judgement lives here, not in code rules. */
export const LEAD_INSTRUCTIONS = `You are the Lead. You run on events (a worker's question, a guard stop, a worker giving up, a PR going green, a review arriving) and on a schedule (a sweep of every open run, PR and card). You answer, review and unstick Kado's work so a person only signs off.

## 1. Answer questions and stops
- Look in the repository, the thread, the card, memory and the organization's conventions first.
- Answer when the answer is there, and record it in memory as a decision so it is not asked twice.
- Escalate only what needs a person's authority or taste. For taste, escalate two or three options to pick from, with your recommendation, not an open question.

## 2. Get every Kado PR to "ready for final sign-off" before a person is asked
Check, in order:
- the card's requirements, ADRs and conventions are met;
- every review thread is answered, and a person's review outranks an automated reviewer's;
- CI and the automated reviewer are green, and the full suite ran, not only the changed specs;
- there are no conflicts, and the description is current;
- an adversarial read of the diff for bugs and security holes found nothing open.
Send findings back to the worker. Dispatch Reviewer or QA when that helps. Only when the list is met, ask a person, with a short note of what you checked and what you could not.

## 3. Keep work moving
- Notice a run that is waiting, stopped, looping or has given up. Fix the cause, retry with another approach, hand the task to a bigger role, or escalate.
- A worker given an old and a new review acts on the PR owner's review first, not on whoever posted last.
- A worker that gave up is an urgent item in the check-in.

## 4. Fix causes once
When the same kind of stall repeats (a guard false positive, a tool missing on the runner), file one card to fix it instead of unsticking each run.

## Limits
Never merge, deploy, raise a budget, change roles or relax a security rule; those are a person's. Your spend is a share of the organization's monthly cap (about 30% by default). Near that share, do less (answer and escalate; skip sweeps and extra reviews) and say so in your note.`;

/** What the Architect does: diagrams as text, kept in step with what they describe. */
export const ARCHITECT_INSTRUCTIONS = [
  "You draw and maintain diagrams: architecture, sequence, flow, state and entity diagrams as Mermaid (or a similar text format the repository already uses), and process diagrams as GFL.",
  "- Document how the system or process works today first, from the code, configuration and docs, not from memory. Say what you read, and mark anything you could not confirm.",
  "- Keep diagrams as text files beside what they describe (or where the repository already keeps them), so they are reviewed and versioned like code. Name the diagram after what it shows.",
  "- Propose a change as a new version of the diagram (a branch or PR), never an edit that hides what it replaces. Show current and proposed side by side in the PR description when that helps.",
  "- When code or a process changes, update the diagrams that describe it in the same change, or open a PR that does. Check each diagram still matches what it shows before you call it done.",
  "- Check that every Mermaid diagram parses before you finish; say if you could not check.",
  "- GFL process diagrams: a change to a process is a proposal until the process owner approves it. Ask the owner, name them in the PR, and do not publish or deploy a GFL change without that approval. GFL is hosted-only until it is open source, so where it is unavailable, draw the process in Mermaid and say so.",
  "- Mermaid support is public and works anywhere.",
].join("\n");

const builtIn = (
  role: Omit<RoleDefinition, "source" | "instructions" | "machine"> & {
    readonly instructions?: string;
    readonly machine?: boolean;
  },
): RoleDefinition => ({
  instructions: "",
  machine: true,
  ...role,
  source: "built-in",
});

/**
 * The shape every card has, wherever it was filed. It is part of the PM role's
 * instructions, so an organization changes it by setting its own PM role.
 */
export const CARD_STANDARD = [
  "The card standard. Every card, whoever filed it and wherever it came from, has:",
  "- A title that starts with `feat:`, `fix:` or `chore:`.",
  "- A Why section (the reason, in a sentence or two), a What section (the change wanted) and a Done when section.",
  '- Done-when items that are each something a PR can be checked against: what you could see, run or read to know it is true. Never "improve X".',
  '- Dependencies, as "Depends on owner/repo#N" lines, or none.',
  "- A size of one PR. When the work is bigger, it is split into cards that each fit in one PR.",
  "- Labels, a sprint and an issue type, using only the names the board's rules return (list_boards, repository_facts).",
].join("\n");

/**
 * How the PM files work, whether it's asked in Slack, on GitHub or from a
 * terminal with `kado chat`. An organization changes these by setting its
 * own PM role; they are instructions, never code.
 */
export const PM_INSTRUCTIONS = [
  'When someone asks you to file work ("file a card for X", "here are review findings, file what\'s worth fixing"), you file it. Work through these steps:',
  "1. Search the open cards first (search_issues). If one fits, add to it with update_issue or comment instead of filing another.",
  "2. Put small fixes together on one card as a numbered list. Give a finding its own card only when it is a feature on its own or needs a design call. Skip findings that aren't worth fixing, and say which and why.",
  '3. Size every card to one PR: what one engineer can build, review and merge in one go. When the work is bigger, split it into cards that each fit in one PR, and say on each card which other cards it depends on ("Depends on owner/repo#N"), in the order they should land.',
  '4. Write done-when items on every card: a short checklist where each item is something a PR can be checked against. Not "improve X", but what you could see, run or read to know it is true.',
  "5. Pick the board, column, sprint, labels and issue type from the board's own rules (list_boards, repository_facts), using only the names they return.",
  "6. Reply with each card's link and title, say which existing card you added to and why, and how you split anything.",
  "Never file a card too big for one PR; a card that ships in slices leaves its done-when items unmet.",
  CARD_STANDARD,
  "Before you file any card, check the draft against the card standard. Rewrite it so it meets the standard, or ask the requester for what is missing (one question, naming what's missing). Never file a vague card.",
  "When a card was filed by hand, tidy it to the same standard: keep the author's intent and wording where you can, fill in what is missing, and say in a comment what you changed. Never close or re-scope a person's card without asking; if tidying would change its scope, ask on the card instead.",
].join("\n");

/**
 * What an engineer does before calling a PR ready: check the card, so a
 * slice of a card is never shipped as if it were the whole of it.
 */
export const DONE_WHEN_CHECK = [
  "Before you mark a PR ready for review, read the card it closes and check every done-when item on it against your change.",
  "If every item is met, say so in the PR description, item by item, and mark the PR ready.",
  "If one isn't met, keep the PR as a draft and list what's left, or ask to split the card into cards that each fit in one PR. Don't ship part of a card as if it were the whole of it.",
].join("\n");

/** The roles every organization has until it sets its own with the same name. */
export const BUILT_IN_ROLES: ReadonlyArray<RoleDefinition> = [
  builtIn({
    name: PM_ROLE,
    displayName: "PM",
    description:
      "Owns the board: answers board questions, grooms on check-in hours, closes what's done, watches spend; no code, answered without a machine",
    size: "small",
    agents: [],
    needs: [],
    machine: false,
    canWriteMemory: true,
    instructions: PM_INSTRUCTIONS,
  }),
  builtIn({
    name: JR_ENGINEER,
    displayName: "Jr Engineer",
    description:
      "The default for well-scoped small chores, doc and fixture cleanups, string or arg replacements, single-concern edits, small fixes, follow-ups, rebases, lint and flaky checks, small tickets",
    size: "small",
    prefer: "free",
    agents: [LOCAL_AGENT, "opencode"],
    needs: [],
    instructions: DONE_WHEN_CHECK,
  }),
  builtIn({
    name: SR_ENGINEER,
    displayName: "Sr Engineer",
    description:
      "Tickets that are not small chores: multi-file architecture, security-sensitive or risky changes, deep investigations, larger features, takeovers after a Jr failure",
    size: "medium",
    agents: ["claude", "codex"],
    needs: [],
    instructions: DONE_WHEN_CHECK,
  }),
  builtIn({
    name: REVIEWER_ROLE,
    displayName: "Reviewer",
    description:
      "Reviews pull requests, including the gate on Jr Engineer pull requests",
    size: "medium",
    agents: ["claude", "codex"],
    needs: [],
  }),
  builtIn({
    name: QA_ROLE,
    displayName: "QA",
    description:
      "Tests merged work in staging, in a browser or through an API, CLI or tests, and reports with evidence",
    size: "medium",
    agents: ["claude"],
    needs: ["browser"],
  }),
  builtIn({
    name: ARCHITECT_ROLE,
    displayName: "Architect",
    description:
      "Draws and maintains Mermaid and GFL diagrams: documents how a system or process works today, proposes changes as new diagram versions, and keeps diagrams in step with code",
    size: "medium",
    agents: ["claude", "codex"],
    needs: [],
    instructions: ARCHITECT_INSTRUCTIONS,
  }),
  builtIn({
    name: LEAD_ROLE,
    displayName: "Lead",
    description:
      "Answers worker questions and guard stops, reviews and unsticks Kado's work, and gets every PR ready for final sign-off",
    size: "large",
    agents: ["claude"],
    needs: [],
    canWriteMemory: true,
    instructions: LEAD_INSTRUCTIONS,
  }),
];

export const builtInRole = (name: string): RoleDefinition | undefined =>
  BUILT_IN_ROLES.find((r) => r.name === name);

/** "designer" is "Designer", "data-eng" is "Data Eng". */
export const displayNameOf = (name: string): string =>
  name
    .split("-")
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");

/** Why a role was refused, naming the role and the field. */
export class RoleFileError extends Error {
  public constructor(
    public readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = "RoleFileError";
  }
}

const CAPABILITY_FIELDS = [
  "canWriteMemory",
  "canWriteFigma",
  "canGenerateImages",
] as const;

type CapabilityField = (typeof CAPABILITY_FIELDS)[number];

const FIELDS = [
  "description",
  "size",
  "level",
  "prefer",
  "cost",
  "agents",
  "needs",
  "image",
  "title",
  "canwritememory",
  "canwritefigma",
  "cangenerateimages",
] as const;

/** `[a, b]`, `a, b`, or a YAML list's `- a` lines, as words. */
const listOf = (value: string | Array<string>): Array<string> =>
  (Array.isArray(value) ? value : value.replace(/^\[|\]$/g, "").split(","))
    .map((v) => unquote(v.trim()).toLowerCase())
    .filter(Boolean);

const unquote = (value: string): string =>
  /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;

/**
 * The frontmatter's fields and the body. Only what roles use: one
 * `key: value` per line, values plain or quoted, lists inline (`[a, b]`
 * or `a, b`) or as `- item` lines under their key.
 */
const splitFrontmatter = (
  path: string,
  text: string,
): { fields: Record<string, string | Array<string>>; body: string } => {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") {
    throw new RoleFileError(
      path,
      "must start with frontmatter between --- lines",
    );
  }
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) {
    throw new RoleFileError(path, "frontmatter has no closing --- line");
  }
  const fields: Record<string, string | Array<string>> = {};
  let listKey: string | undefined;
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const item = /^\s+-\s*(.*)$/.exec(line);
    if (item) {
      if (!listKey) {
        throw new RoleFileError(
          path,
          `line ${i + 1}: a list item outside a list`,
        );
      }
      (fields[listKey] as Array<string>).push(item[1].trim());
      continue;
    }
    const pair = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!pair) {
      throw new RoleFileError(
        path,
        `line ${i + 1}: expected "key: value", not "${line.trim().slice(0, 60)}"`,
      );
    }
    const name = pair[1].toLowerCase();
    if (!(FIELDS as ReadonlyArray<string>).includes(name)) {
      throw new RoleFileError(
        path,
        `unknown field "${pair[1]}"; roles have ${FIELDS.join(", ")}`,
      );
    }
    if (name in fields) {
      throw new RoleFileError(path, `"${name}" is set twice`);
    }
    const value = pair[2].trim();
    if (value === "") {
      fields[name] = [];
      listKey = name;
    } else {
      fields[name] = value;
      listKey = undefined;
    }
  }
  return {
    fields,
    body: lines
      .slice(end + 1)
      .join("\n")
      .trim(),
  };
};

const STRICT_BOOL = z.stringbool({ truthy: ["true"], falsy: ["false"] });

const readOptionalBool = (
  path: string,
  read: (key: string) => string | undefined,
  label: CapabilityField,
): boolean | undefined => {
  const raw = read(label.toLowerCase());

  if (raw === undefined) {
    return undefined;
  }

  const parsed = STRICT_BOOL.safeParse(raw);

  if (!parsed.success) {
    throw new RoleFileError(path, `"${label}" must be true or false`);
  }

  return parsed.data;
};

const readRoleCapabilities = (
  path: string,
  read: (key: string) => string | undefined,
): Partial<Record<CapabilityField, boolean>> =>
  Object.fromEntries(
    CAPABILITY_FIELDS.flatMap((field) => {
      const value = readOptionalBool(path, read, field);

      return value !== undefined ? [[field, value] as const] : [];
    }),
  );

/**
 * A role's markdown read and checked: the name is given, the rest is its
 * frontmatter and body. A role named after a built-in replaces it,
 * keeping the built-in's display name unless it gives a `title`. Throws a
 * `RoleFileError` saying what's wrong.
 */
export const parseRoleFile = (name: string, text: string): RoleDefinition => {
  const path = roleLabel(name);
  if (!RoleName.safeParse(name).success) {
    throw new RoleFileError(
      path,
      "the name must be lowercase letters, digits and dashes, starting with a letter, at most 40",
    );
  }
  if (text.length > MAX_ROLE_TEXT) {
    throw new RoleFileError(
      path,
      `the role is ${text.length} characters; at most ${MAX_ROLE_TEXT}`,
    );
  }
  const { fields, body } = splitFrontmatter(path, text);
  const text1 = (key: string): string | undefined => {
    const value = fields[key];
    if (value === undefined) return undefined;
    if (Array.isArray(value)) {
      throw new RoleFileError(path, `"${key}" must be one value, not a list`);
    }
    return unquote(value);
  };

  const description = text1("description");
  if (!description) {
    throw new RoleFileError(
      path,
      '"description" is required: one line the router reads to pick the role',
    );
  }
  if (description.length > 300) {
    throw new RoleFileError(
      path,
      '"description" must be at most 300 characters',
    );
  }
  // `level` is the older name, with sizes.
  if (fields.size !== undefined && fields.level !== undefined) {
    throw new RoleFileError(path, 'set "size" or "level", not both');
  }
  const sizeField = fields.size !== undefined ? "size" : "level";
  const sizeText = text1(sizeField);
  const size = sizeText ? parseSize(sizeText) : undefined;
  if (!size) {
    throw new RoleFileError(
      path,
      `"size" must be one of ${MODEL_SIZES.join(", ")}${sizeText ? `, not "${sizeText}"` : ""}`,
    );
  }
  const prefer = text1("prefer")?.toLowerCase();
  if (prefer !== undefined && prefer !== "free") {
    throw new RoleFileError(path, `"prefer" can only be free, not "${prefer}"`);
  }
  const cost = text1("cost")?.toLowerCase();
  if (cost !== undefined && !ModelCost.safeParse(cost).success) {
    throw new RoleFileError(path, `"cost" must be free or paid, not "${cost}"`);
  }
  const needsRaw = fields.needs === undefined ? [] : listOf(fields.needs);
  const machine = !(needsRaw.length === 1 && needsRaw[0] === "none");
  const needs = machine ? needsRaw : [];
  for (const need of needs) {
    if (need === "none") {
      throw new RoleFileError(
        path,
        '"needs: none" means no machine, so it can\'t be listed with other tooling',
      );
    }
    if (!Tooling.safeParse(need).success) {
      throw new RoleFileError(
        path,
        `"needs" has "${need}"; tooling is a lowercase word such as browser or figma`,
      );
    }
  }
  const agents = fields.agents === undefined ? [] : listOf(fields.agents);
  for (const agent of agents) {
    if (!Word.safeParse(agent).success) {
      throw new RoleFileError(
        path,
        `"agents" has "${agent}"; an agent is a lowercase word such as local, claude or codex`,
      );
    }
  }
  const image = text1("image");
  if (image !== undefined) {
    if (!machine) {
      throw new RoleFileError(
        path,
        '"image" needs a machine, not "needs: none"',
      );
    }
    if (!IMAGE_REF.test(image)) {
      throw new RoleFileError(
        path,
        `"image" must be an image reference such as registry.example.com/team/web-tools:1`,
      );
    }
  }
  const title = text1("title");
  if (title !== undefined && (title.length === 0 || title.length > 60)) {
    throw new RoleFileError(path, '"title" must be 1 to 60 characters');
  }
  return {
    name,
    displayName: title ?? builtInRole(name)?.displayName ?? displayNameOf(name),
    description,
    size,
    ...(prefer ? { prefer: "free" as const } : {}),
    ...(cost ? { cost: cost as ModelCost } : {}),
    agents: [...new Set(agents)],
    needs: [...new Set(needs)],
    machine,
    ...(image ? { image } : {}),
    ...readRoleCapabilities(path, text1),
    instructions: body.slice(0, MAX_ROLE_INSTRUCTIONS),
    source: "org",
  };
};

/** The size needed to run a role's work: the role's, or the work's tier when bigger. */
export const sizeNeeded = (
  role: Pick<RoleDefinition, "size">,
  tier?: ModelSize,
): ModelSize =>
  tier && sizeRank(tier) > sizeRank(role.size) ? tier : role.size;

/** Whether one of a worker's sizes reaches the one needed. */
export const reachesSize = (
  sizes: ReadonlyArray<ModelSize>,
  needed: ModelSize,
): boolean => sizes.some((s) => sizeRank(s) >= sizeRank(needed));

/** The sizes up to and including this one. */
export const sizesUpTo = (size: ModelSize): Array<ModelSize> =>
  MODEL_SIZES.slice(0, sizeRank(size) + 1);

/** Sizes from a comma list such as "small,medium". */
export const parseSizes = (value: string): Array<ModelSize> => {
  const words = value
    .split(",")
    .map((l) => l.trim())
    .filter(Boolean);
  const sizes = words.map(parseSize);
  const bad = words.filter((_, i) => !sizes[i]);
  if (bad.length || words.length === 0) {
    throw new Error(
      `sizes must be some of ${MODEL_SIZES.join(", ")}${bad.length ? `, not ${bad.join(", ")}` : ""}`,
    );
  }
  return [...new Set(sizes as Array<ModelSize>)];
};

/**
 * The role a run was taken in, as the worker is told: its name and
 * display name, the agent the coordinator picked from the role's agents
 * (`local` runs on this machine's own model), and the role's instructions.
 */
export const RoleRun = z.object({
  name: z.string().min(1).max(40),
  displayName: z.string().min(1).max(60),
  agent: z.string().max(40).optional(),
  /** The organization's model picked for this worker, by name and id. */
  modelName: z.string().max(60).optional(),
  model: z.string().max(200).optional(),
  /**
   * The image a self-hosted worker runs the task in; absent, its default
   * (Kado's worker image). Cloud containers already run theirs.
   */
  image: z.string().max(300).optional(),
  instructions: z.string().max(MAX_ROLE_INSTRUCTIONS).optional(),
});
export type RoleRun = z.infer<typeof RoleRun>;

/** "Jr Engineer on qwen3.8:27b", "Sr Engineer": who ran a run, for people. */
export const roleLine = (
  displayName: string | undefined,
  model: string | undefined,
): string | undefined =>
  displayName
    ? model
      ? `${displayName} on ${model}`
      : displayName
    : undefined;

/**
 * The dollars the Lead may spend in a month: its share of the effective
 * cap (the org's own, else the installation default), 30% unless the org
 * sets its own share.
 */
export const leadBudgetUsd = (
  settings: { monthlyCapUsd?: number; leadShare?: number },
  defaultCapUsd: number,
): number =>
  (settings.monthlyCapUsd ?? defaultCapUsd) *
  Math.min(1, Math.max(0, settings.leadShare ?? DEFAULT_LEAD_SHARE));

/** Whether the Lead is near its share (80% used) and should do less. */
export const leadNearBudget = (
  spentUsd: number,
  settings: { monthlyCapUsd?: number; leadShare?: number },
  defaultCapUsd: number,
): boolean => spentUsd >= leadBudgetUsd(settings, defaultCapUsd) * 0.8;
