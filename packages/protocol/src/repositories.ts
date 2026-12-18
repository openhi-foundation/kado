import { z } from "zod";
import { AgentLoopSpec, PhaseOverride } from "./agent-loop";
import { BaseCiPolicy } from "./boards";
import { MAX_SKILL_CATALOG } from "./gfl-values";
import { HookPolicySpec, SkillCatalogEntry } from "./hooks";
import { ModelSize } from "./roles";
import { MemorySelector } from "./orgs";
import { PlanRules } from "./plans";
import { authorizeFixtures } from "./qa";
import { StepId } from "./workflows";

/**
 * How Kado works in one repository: the branch PRs target, how its
 * branches are named, which checks validate a PR, and notes the agent reads
 * for every task there. Each repository has its own conventions.
 */

/** Placeholders a branch template may use. */
export const BRANCH_VARIABLES = [
  "type",
  "slug",
  "id",
  "task",
  "attempt",
] as const;

/**
 * How to preview a PR's UI before it merges. `start` runs the app on the
 * cloud worker for the screenshots only; nothing is exposed. `url` finds the
 * preview the repository deploys itself, the only source of a shareable
 * link. With neither there is no preview.
 */
export const PreviewSettings = z
  .strictObject({
    start: z
      .strictObject({
        command: z.string().min(1).max(1_000),
        port: z.int().min(1).max(65_535),
        /** Plain environment for the command; never secrets, which the agent must not see. */
        env: z
          .record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string().max(1_000))
          .default({}),
      })
      .optional(),
    url: z
      .union([
        /** Where the repository deploys it: {number}, {branch} and {sha} are filled in. */
        z.strictObject({
          template: z
            .string()
            .regex(/^https:\/\//, "an https URL")
            .refine(
              (t) =>
                [...t.matchAll(/\{(\w+)\}/g)].every((m) =>
                  ["number", "branch", "sha"].includes(m[1]),
                ),
              "placeholders are {number}, {branch}, {sha}",
            ),
        }),
        /** The check run or status on the PR's head whose link is the preview. */
        z.strictObject({ check: z.string().min(1) }),
      ])
      .optional(),
  })
  .refine((p) => p.start || p.url, "give `start` or `url`");
export type PreviewSettings = z.infer<typeof PreviewSettings>;

/** What a repository's gate may need a runner to provide. */
export const GATE_NEEDS = ["dynamodb-local", "synth", "browser"] as const;
export const GateNeed = z.enum(GATE_NEEDS);
export type GateNeed = z.infer<typeof GateNeed>;

/**
 * What a repository's gate needs, so a run says up front whether it can
 * run every check. A cloud runner has DynamoDB Local (through the JDK),
 * projen synth as the agent's user, and a headless browser; a runner that
 * lacks a need says so, and the check is run on one that has it rather
 * than skipped.
 */
export const GateSettings = z.strictObject({
  /** Services and tools the gate's checks need. */
  needs: z.array(GateNeed).default([]),
  /** Commands that must run before the PR is called ready, such as `bun run build:all`. */
  required: z.array(z.string().min(1).max(500)).max(20).default([]),
});
export type GateSettings = z.infer<typeof GateSettings>;

export const RepositorySettings = z.strictObject({
  /** The branch PRs target; the repository's default branch when unset. */
  base: z
    .string()
    .regex(/^[\w./-]+$/, "a branch name")
    .optional(),
  branch: z
    .string()
    .min(1)
    .refine(
      (t) =>
        [...t.matchAll(/\{(\w+)\}/g)].every((m) =>
          (BRANCH_VARIABLES as ReadonlyArray<string>).includes(m[1]),
        ),
      `placeholders are ${BRANCH_VARIABLES.map((v) => `{${v}}`).join(", ")}`,
    )
    .refine(
      (t) => t.includes("{id}") || t.includes("{attempt}"),
      "include {id} or {attempt} so each attempt gets its own branch",
    )
    .default("{type}/{slug}-{id}"),
  /**
   * The title's conventional type to the branch's: {"fix": "fix", "*":
   * "feat"} gives fix/ or feat/ and nothing else. "*" is the fallback;
   * without a map the type is used as it is.
   */
  types: z
    .record(z.string().regex(/^(\*|[a-z]+)$/), z.string().regex(/^[\w-]+$/))
    .optional(),
  /**
   * The checks that validate a PR, by check-run or status-context name on
   * its head commit. "draft" ones run while it's a draft; once they pass,
   * Kado marks it ready for review. "ready" ones only run after that
   * (preview deploys, browser tests); once they pass too, the PR is
   * validated. "none" opts out on purpose: the PR opens ready and says it
   * is not validated. Left out, Kado can't validate and says so.
   */
  checks: z
    .union([
      z.literal("none"),
      z
        .strictObject({
          draft: z.array(z.string().min(1)).default([]),
          ready: z.array(z.string().min(1)).default([]),
        })
        .refine(
          (c) => c.draft.length + c.ready.length > 0,
          'name at least one check, or use "none"',
        ),
    ])
    .optional(),
  /**
   * When a PR's branch takes its base in without a person asking, besides
   * to fix a merge conflict, which always happens. "failure" (the default):
   * when a required check failed and the failure looks like it comes from
   * the base. "behind": whenever the PR is behind. "never": only on
   * conflict. A repository with a merge queue is never updated for being
   * behind.
   */
  baseUpdates: z.enum(["failure", "behind", "never"]).optional(),
  /** What the gate needs from a runner, and the checks that must run. */
  gate: GateSettings.optional(),
  /** How to preview a PR's UI; without it there is no preview. */
  preview: PreviewSettings.optional(),
  /** Markdown the agent reads with every task in the repository. */
  notes: z.string().max(20_000).default(""),
  /** The largest model tier work in this repository may use. */
  maxTier: ModelSize.optional(),
  /** When a card's plan needs a person's approval before Kado builds it. */
  plans: PlanRules.optional(),
  /** Whether check-ins may nudge people on this repository's issues and PRs. */
  nudges: z.boolean().optional(),
  /**
   * Repositories that are part of the same project, checked out beside
   * this one for every task here, with how they relate ("shared/ is
   * synced from it; core changes go there"). Each changed one gets its
   * own PR.
   */
  related: z
    .array(
      z.strictObject({
        repository: z
          .string()
          .regex(/^[\w.-]+\/[\w.-]+$/, "expected owner/name"),
        note: z.string().max(2_000).default(""),
      }),
    )
    .max(10)
    .optional(),
  /**
   * Where QA runs test the app: its environments' origins, such as
   * https://staging.example.com. A QA run's browser reaches only these.
   */
  qa: z
    .strictObject({
      origins: z
        .array(
          z
            .string()
            .regex(
              /^https?:\/\/[^/\s]+$/,
              "an origin such as https://staging.example.com",
            ),
        )
        .max(20)
        .default([]),
      /** Every build run here gets the browser and the QA login, not only cards labelled `browser`. */
      browserForBuilds: z.boolean().optional(),
      /**
       * Non-UI things QA may test: an API origin, a CLI or a test command,
       * by name. Commands run in the checkout under the worker's guard;
       * an origin is added to the hosts the run may reach, for every run
       * in the repository (build runs included), as `origins` is.
       */
      targets: z
        .array(
          z.strictObject({
            name: z.string().min(1).max(60),
            kind: z.enum(["api", "cli", "test", "event"]),
            /** For `api`: where requests go. */
            origin: z
              .string()
              .regex(/^https?:\/\/[^/\s]+$/)
              .optional(),
            /** For `cli`, `test` and `event`: the command, such as `bun test specs/x.spec.ts`. */
            command: z.string().max(500).optional(),
            /** What it covers and how to use it. */
            description: z.string().max(500).default(""),
          }),
        )
        .max(20)
        .optional(),
      /**
       * Gate card-started QA on this GitHub deployment environment, such
       * as "dev". Absent: no gate, and the prompt checks the deployment.
       */
      deployment: z
        .strictObject({ environment: z.string().min(1).max(60) })
        .optional(),
      /** Commands that build workspace dependencies and prepare tools, run before testing. */
      setup: z.array(z.string().min(1).max(500)).max(10).optional(),
      /**
       * Origins where QA may create synthetic test data, through the app's
       * own API or UI as the configured test login. Absent: no writes.
       */
      fixtureOrigins: z
        .array(z.string().regex(/^https?:\/\/[^/\s]+$/))
        .max(20)
        .optional(),
    })
    .superRefine((qa, ctx) => {
      // A run reaches only `origins` and api targets' origins, so a
      // fixture origin outside them couldn't be written to; a
      // production-looking one never may be.
      const reachable = new Set(
        [
          ...qa.origins,
          ...(qa.targets ?? []).flatMap((t) =>
            t.kind === "api" && t.origin ? [t.origin] : [],
          ),
        ].map((o) => o.toLowerCase()),
      );
      (qa.fixtureOrigins ?? []).forEach((origin, i) => {
        const issue = (message: string) =>
          ctx.addIssue({
            code: "custom",
            path: ["fixtureOrigins", i],
            message,
          });
        if (!reachable.has(origin.toLowerCase())) {
          issue(
            `${origin} must also be in origins or an api target's origin, or a QA run can't reach it`,
          );
        }
        const verdict = authorizeFixtures(
          { origin, environment: new URL(origin).hostname },
          { origins: [origin] },
        );
        if (!verdict.allowed) issue(verdict.blocker);
      });
    })
    .optional(),
  /**
   * A ContextNest selector for notes about this repository, read after the
   * organization's. Only used when the organization's memory is ContextNest.
   */
  memorySelector: MemorySelector.optional(),
  /** Repository-specific GFL agent loop overriding the organization default. */
  agentLoop: AgentLoopSpec.optional(),
  /** Repository GFL central hook workflows layered inside org hooks. */
  hookWorkflows: z.array(HookPolicySpec).max(20).optional(),
  /** Repository skill catalog entries available for hook injection. */
  skills: z.array(SkillCatalogEntry).max(MAX_SKILL_CATALOG).optional(),
  /** Per-phase overrides applied monotonically over the resolved loop. */
  phaseOverrides: z.record(StepId, PhaseOverride).optional(),
  /**
   * Opt-in base-branch CI breakage auto-filing policy for this repository,
   * overriding any board or organization setting. Left out, inherits or stays off.
   */
  baseCi: BaseCiPolicy.optional(),
});
export type RepositorySettings = z.infer<typeof RepositorySettings>;
