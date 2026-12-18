import { extname } from "node:path";
import { readGflText } from "@kado/coordinator";
import {
  GflWorkflow,
  formatFirstIssue,
  readAgentLoop,
  readGfl,
  readHookWorkflow,
} from "@kado/protocol";
import type { AgentLoopSpec, HookPolicySpec } from "@kado/protocol";

export const WORKFLOW_CHECK_KINDS = ["delivery", "loop", "hooks"] as const;

export type WorkflowCheckKind = (typeof WORKFLOW_CHECK_KINDS)[number];

export type WorkflowCheckResult =
  | {
      readonly ok: true;
      readonly kind: WorkflowCheckKind;
      readonly name: string;
      readonly version: string;
      readonly summary: string;
      readonly loop?: AgentLoopSpec;
      readonly hooks?: HookPolicySpec;
    }
  | {
      readonly ok: false;
      readonly kind: WorkflowCheckKind;
      readonly error: string;
    };

const parseWorkflowSource = (text: string, fileName?: string): GflWorkflow => {
  const trimmed = text.trim();

  const isJson =
    (fileName !== undefined && extname(fileName).toLowerCase() === ".json") ||
    trimmed.startsWith("{");

  if (!isJson) {
    return readGflText(text);
  }

  const checked = GflWorkflow.safeParse(JSON.parse(trimmed));

  if (!checked.success) {
    throw new Error(formatFirstIssue("workflow", checked.error));
  }

  return checked.data;
};

const EVALUATORS: Record<
  WorkflowCheckKind,
  (gfl: GflWorkflow) => WorkflowCheckResult
> = {
  delivery: (gfl) => {
    const wf = readGfl(gfl);

    return "error" in wf
      ? { ok: false, kind: "delivery", error: wf.error }
      : {
          ok: true,
          kind: "delivery",
          name: gfl.key ?? gfl.title ?? "delivery",
          version: "1",
          summary: `Valid delivery workflow (${wf.steps.length} steps, start=${wf.start}).`,
        };
  },
  loop: (gfl) => {
    const loop = readAgentLoop(gfl);

    return "error" in loop
      ? { ok: false, kind: "loop", error: loop.error }
      : {
          ok: true,
          kind: "loop",
          name: loop.name,
          version: loop.version,
          summary: `Valid agent loop "${loop.name}" v${loop.version} (${loop.phases.length} phases, start=${loop.start}, maxCycles=${loop.maxCycles}).`,
          loop,
        };
  },
  hooks: (gfl) => {
    const hooks = readHookWorkflow(gfl);

    return "error" in hooks
      ? { ok: false, kind: "hooks", error: hooks.error }
      : {
          ok: true,
          kind: "hooks",
          name: hooks.name,
          version: hooks.version,
          summary: `Valid hook policy "${hooks.name}" v${hooks.version} (${hooks.rules.length} rules, ${hooks.skills.length} skills).`,
          hooks,
        };
  },
};

/** Validates a local GFL or JSON file offline as delivery, loop, or hooks. */
export const checkWorkflowText = (
  text: string,
  kind: WorkflowCheckKind,
  fileName?: string,
): WorkflowCheckResult => {
  try {
    return EVALUATORS[kind](parseWorkflowSource(text, fileName));
  } catch (error) {
    return {
      ok: false,
      kind,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

/** Compiles a local GFL or JSON workflow into an `AgentLoopSpec` or `HookPolicySpec`. */
export function compileWorkflowText(
  text: string,
  kind: "loop",
  fileName?: string,
): AgentLoopSpec;

export function compileWorkflowText(
  text: string,
  kind: "hooks",
  fileName?: string,
): HookPolicySpec;

export function compileWorkflowText(
  text: string,
  kind: "loop" | "hooks",
  fileName?: string,
): AgentLoopSpec | HookPolicySpec {
  const result = checkWorkflowText(text, kind, fileName);
  const label = kind === "loop" ? "agent loop" : "hook workflow";
  const ctx = fileName ? ` (${fileName})` : "";

  if (!result.ok) {
    throw new Error(`invalid ${label}${ctx}: ${result.error}`);
  }

  const compiled = result[kind];

  if (!compiled) {
    throw new Error(`invalid ${label}${ctx}: missing compiled output`);
  }

  return compiled;
}
