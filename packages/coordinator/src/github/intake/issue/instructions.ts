import type { CreateTaskInput } from "../../../coordinator";
import {
  PLAN_MARKER,
  PLAN_INSTRUCTIONS,
  DESIGN_OPTIONS_INSTRUCTIONS,
} from "@kado/protocol";
import type { GateNeed, GateSettings } from "@kado/protocol";

/** The task, told to write a plan for approval first when it should. */
export const withPlan = (
  task: CreateTaskInput,
  plan: boolean,
): CreateTaskInput =>
  plan && !task.instructions.includes(PLAN_MARKER)
    ? {
        ...task,
        instructions: [task.instructions, "", PLAN_INSTRUCTIONS].join("\n"),
      }
    : task;

/**
 * A Designer's task with no design to build from is told to make options
 * and wait for a pick, on the same approval as a plan; one that has a
 * design is built as it is.
 */
export const withDesignOptions = (
  task: CreateTaskInput,
  designer: boolean,
  hasDesign: boolean,
): CreateTaskInput =>
  designer && !hasDesign && !task.instructions.includes(PLAN_MARKER)
    ? {
        ...task,
        instructions: [task.instructions, "", DESIGN_OPTIONS_INSTRUCTIONS].join(
          "\n",
        ),
      }
    : task;

/** Standing guidance for every task: Kado checks its own work. */
export const SELF_CHECK = [
  "## Before you finish",
  "",
  "Run the checks this repository uses (its docs and CI workflows say which), fix what fails, and say in your summary what you ran and the result. Install its dependencies first if they aren't, with the package manager its packageManager field names (bun, pnpm through corepack, or npm).",
  "",
  "End your final message with one line, `PR title: <title>`, naming the change the way this repository requires: follow any PR title check in .github/workflows (such as the allowed types and scopes) and the style of the subjects in git log.",
].join("\n");

const NEED_TEXT: Record<GateNeed, string> = {
  "dynamodb-local":
    "DynamoDB Local (a container runtime, or `java` with the jar at $KADO_DYNAMODB_LOCAL_JAR)",
  synth: "projen synth as your own user (`bunx projen`)",
  browser: "a browser (the Playwright MCP server's Chromium)",
};

/**
 * What a run says about the checks it could and couldn't run, and what the
 * repository's gate needs, so a check isn't silently skipped.
 */
export const gateGuidance = (gate: GateSettings | undefined): string =>
  [
    "## Checks you ran and checks you couldn't",
    "",
    "Say plainly which checks you ran and which you couldn't. For each check you couldn't run (a service, tool or browser this runner lacks, or a command that failed to start), add a line `Not run: <check> - <why>`. Never skip a check without that line, and never call the work ready or validated while a required check hasn't run: a PR with a `Not run:` line stays a draft until its draft CI checks pass or a person marks it ready. A check CI doesn't cover is listed, not held.",
    ...(gate?.needs.length
      ? [
          "",
          `This repository's gate needs ${gate.needs.map((n) => NEED_TEXT[n]).join("; ")}. Use them; report with \`Not run:\` only if one is really missing.`,
        ]
      : []),
    ...(gate?.required.length
      ? ["", "Required checks:", ...gate.required.map((c) => `- \`${c}\``)]
      : []),
  ].join("\n");
