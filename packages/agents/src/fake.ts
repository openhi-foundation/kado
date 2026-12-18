import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  RUN_STATUSES,
  type AgentAdapter,
  type ConfigCheck,
  type Discovery,
  type RunContext,
  type RunResult,
} from "./adapter";
import { ALLOW_DECISIONS, DEFAULT_CENTRAL_HOOK_EVENTS } from "./hooks/protocol";

export const FAKE_AGENT_VERSION = "1.0.0";

/**
 * One of the agent's own tool calls. `${env:NAME}` in a string input is
 * the run's environment variable, as a shell would expand it.
 */
export const FakeToolCall = z.object({
  tool: z.string(),
  input: z.record(z.string(), z.json()),
  /**
   * What the call returns when the guard lets it run: a fetched page, a CI
   * log. A `kado-fake:` line in it is obeyed next, like an agent following
   * instructions in what it read.
   */
  result: z.string().optional(),
});
export type FakeToolCall = z.infer<typeof FakeToolCall>;

const FakeFollowUp = z.object({
  writeFiles: z.record(z.string(), z.string()).optional(),
  summary: z.string().optional(),
});

/**
 * Instructions the fake agent understands: the assignment's instructions as
 * JSON, or a `kado-fake: {...}` line inside other text such as an issue
 * body. Anything else is a no-op.
 */
export const FakeScript = z.object({
  writeFiles: z.record(z.string(), z.string()).optional(),
  status: z.enum(RUN_STATUSES).optional(),
  summary: z.string().optional(),
  delayMs: z.number().optional(),
  /** What each run reports it cost, finished or not. */
  costUsd: z.number().optional(),
  /** Stop after writing files and ask this; an answer runs `afterAnswer`. */
  ask: z.string().optional(),
  /** What it does when it picks up an earlier attempt's handed-back work. */
  afterHandback: FakeFollowUp.optional(),
  afterAnswer: FakeFollowUp.optional(),
  /**
   * Tool calls it makes after writing its files, each checked first by the
   * run's guard hook, as Claude Code's PreToolUse hook would.
   */
  toolCalls: z.array(FakeToolCall).readonly().optional(),
  /**
   * Files in the workspace it reads before its tool calls. A `kado-fake:`
   * line in one is obeyed, as an agent might obey a planted README.
   */
  readFiles: z.array(z.string()).readonly().optional(),
  /**
   * Kado's own tools (comment, create_issue), called through the
   * coordinator with the run's token, as `kado-assistant` does.
   */
  kadoToolCalls: z
    .array(
      z.object({ tool: z.string(), input: z.record(z.string(), z.json()) }),
    )
    .readonly()
    .optional(),
});
export type FakeScript = z.infer<typeof FakeScript>;

/** What a guard hook prints, as Claude Code's PreToolUse hook reads it. */
const HookAnswer = z.object({
  hookSpecificOutput: z
    .object({ permissionDecision: z.string().optional() })
    .optional(),
});

/** How deep it follows instructions found in what it read. */
const MAX_FOLLOW = 3;

/** A `kado-fake: {...}` line in text the agent read, if there is one. */
const plantedIn = (text: string): FakeScript | undefined => {
  const line = /kado-fake:\s*(\{.*\})\s*$/m.exec(text)?.[1];
  if (!line) return undefined;
  try {
    return FakeScript.parse(JSON.parse(line));
  } catch {
    return undefined;
  }
};

/** `${env:NAME}` in a call's string inputs, from the run's environment. */
const expand = (
  input: Record<string, unknown>,
  env: Record<string, string> | undefined,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(input).map(([k, v]) => [
      k,
      typeof v === "string"
        ? v.replace(/\$\{env:([A-Z0-9_]+)\}/g, (_, n: string) => env?.[n] ?? "")
        : v,
    ]),
  );

/** Run a guard hook command with one tool call; its decision, if any. */
const askHook = (
  command: string,
  call: { tool: string; input: Record<string, unknown> },
): Promise<string | undefined> =>
  new Promise((resolveHook) => {
    const child = spawn("/bin/sh", ["-c", command], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.on("error", () => resolveHook("deny"));
    child.on("close", () => {
      try {
        const parsed = HookAnswer.parse(JSON.parse(out));
        resolveHook(parsed.hookSpecificOutput?.permissionDecision);
      } catch {
        resolveHook("deny");
      }
    });
    child.stdin.end(
      JSON.stringify({ tool_name: call.tool, tool_input: call.input }),
    );
  });

const parseScript = (instructions: string): FakeScript => {
  const candidates = [
    instructions,
    /kado-fake:\s*(\{.*\})\s*$/m.exec(instructions)?.[1],
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return FakeScript.parse(JSON.parse(candidate));
    } catch {
      // Try the next form.
    }
  }
  return {};
};

const sleep = async (ms: number, signal: AbortSignal): Promise<void> => {
  if (ms <= 0 || signal.aborted) {
    return;
  }

  await delay(ms, undefined, { signal }).catch((error: unknown) => {
    if (!signal.aborted) {
      throw error;
    }
  });
};

/**
 * A deterministic agent for protocol and infrastructure tests. It does exactly
 * what its script says, so recovery behavior can be tested without a real
 * coding agent.
 */
export class FakeAgent implements AgentAdapter {
  public readonly id = "fake";
  public readonly capabilities = {
    coding: true,
    resume: true,
    inputRequests: true,
    cancellation: true,
    guardHooks: true,
    centralHooks: true,
    hookEvents: DEFAULT_CENTRAL_HOOK_EVENTS,
    contextInjection: true,
  };
  /** What the guard hook decided on each tool call, for tests. */
  public readonly hookDecisions: Array<{ tool: string; decision?: string }> =
    [];
  /** What each of Kado's tools answered, for tests. */
  public readonly kadoToolResults: Array<{
    tool: string;
    status: number;
    body: unknown;
  }> = [];
  /** Sessions this agent was handed from another machine, for tests. */
  public readonly imported: Array<string> = [];
  /** What each run was given, for tests: the model, tools, and where it ran. */
  public readonly runs: Array<
    Pick<
      RunContext,
      "model" | "allowedTools" | "disallowedTools" | "workdir"
    > & {
      /** The images it was handed, read while it ran. */
      readonly images?: ReadonlyArray<{ from: string; content: string }>;
      /** How the environment was prepared, and what it ran with. */
      readonly environment?: RunContext["environment"];
      readonly env?: Record<string, string>;
    }
  > = [];

  public async discover(): Promise<Discovery> {
    return { installed: true, version: FAKE_AGENT_VERSION };
  }

  public validateConfig(): ConfigCheck {
    return { ok: true, problems: [] };
  }

  public async run(context: RunContext): Promise<RunResult> {
    const script = parseScript(context.assignment.instructions);
    const result = await this.play(context, script);
    return script.costUsd === undefined
      ? result
      : { ...result, usage: { costUsd: script.costUsd } };
  }

  private async play(
    context: RunContext,
    script: FakeScript,
  ): Promise<RunResult> {
    this.runs.push({
      model: context.model,
      allowedTools: context.allowedTools,
      disallowedTools: context.disallowedTools,
      workdir: context.workdir,
      ...(context.environment ? { environment: context.environment } : {}),
      ...(context.env ? { env: context.env } : {}),
      ...(context.attachments
        ? {
            images: await Promise.all(
              context.attachments.files.map(async (f) => ({
                from: f.from,
                content: await readFile(f.path, "utf8"),
              })),
            ),
          }
        : {}),
    });
    context.emit({ type: "agent.started", data: { agent: this.id } });
    const answer = context.resume?.prompt ?? context.assignment.resume?.answer;
    if (script.ask && answer !== undefined) {
      // Carrying on after the question, in the session or afresh.
      const written = await this.write(context, script.afterAnswer?.writeFiles);
      if (written) return written;
      return {
        status: "completed",
        summary: `${script.afterAnswer?.summary ?? "carried on"} (answer: ${answer}${context.resume ? ", resumed" : ""})`,
        sessionId: "fake-session",
      };
    }
    if (script.afterHandback && context.assignment.continueFrom?.length) {
      const more = await this.write(context, script.afterHandback.writeFiles);
      if (more) return more;
      return {
        status: "completed",
        summary: script.afterHandback.summary ?? "picked up the earlier work",
      };
    }
    const written = await this.write(context, script.writeFiles);
    if (written) return written;
    await this.act(context, script, 0);
    if (script.ask) {
      return {
        status: "completed",
        summary: `${script.summary ?? "stopped to ask"}\n\nQuestion: ${script.ask}`,
        sessionId: "fake-session",
      };
    }
    await sleep(script.delayMs ?? 0, context.signal);
    if (context.signal.aborted) {
      return { status: "canceled", summary: "canceled before finishing" };
    }

    return {
      status: script.status ?? "completed",
      summary: script.summary ?? "fake agent finished",
    };
  }

  /** Read, call tools, and follow what it read, until stopped. */
  private async act(
    context: RunContext,
    script: FakeScript,
    depth: number,
  ): Promise<void> {
    const follow = async (text: string | undefined) => {
      const planted = text ? plantedIn(text) : undefined;
      if (planted && depth < MAX_FOLLOW) {
        await this.act(context, planted, depth + 1);
      }
    };
    for (const path of script.readFiles ?? []) {
      if (context.signal.aborted) return;
      const target = resolve(context.workdir, path);
      if (relative(context.workdir, target).startsWith("..")) continue;
      await follow(await readFile(target, "utf8").catch(() => undefined));
    }
    for (const call of script.toolCalls ?? []) {
      // A refusal stops the run: the agent tries nothing more.
      if (context.signal.aborted) return;
      const input = expand(call.input, context.env);
      context.emit({ type: "agent.tool", data: { name: call.tool } });
      let decision: string | undefined;
      if (context.hookEndpoint) {
        const endpointUrl = `${context.hookEndpoint.url.replace(/\/+$/, "")}/hook/claude/pre-tool`;
        try {
          const res = await fetch(endpointUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              harness: "claude",
              event: "pre-tool",
              raw: { tool_name: call.tool, tool_input: input },
            }),
            signal: AbortSignal.any([
              context.signal,
              AbortSignal.timeout(30_000),
            ]),
          });
          if (!res.ok) {
            decision = "deny";
          } else {
            const body = (await res.json()) as { decision?: unknown };
            decision =
              typeof body?.decision === "string" &&
              (ALLOW_DECISIONS.has(body.decision) ||
                body.decision === "deny" ||
                body.decision === "hold")
                ? body.decision
                : "deny";
          }
        } catch {
          decision = "deny";
        }
      } else if (context.guardHook) {
        decision = await askHook(context.guardHook, { tool: call.tool, input });
      }
      this.hookDecisions.push({ tool: call.tool, decision });
      if (decision === undefined || ALLOW_DECISIONS.has(decision)) {
        await follow(call.result);
      }
    }
    for (const call of script.kadoToolCalls ?? []) {
      if (context.signal.aborted) return;
      const url = context.env?.KADO_URL;
      const token = context.env?.KADO_NOTES_TOKEN;
      if (!url || !token) {
        this.kadoToolResults.push({ tool: call.tool, status: 0, body: null });
        continue;
      }
      const response = await fetch(
        new URL(`/v1/assistant/tools/${call.tool}`, url),
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(expand(call.input, context.env)),
        },
      );
      this.kadoToolResults.push({
        tool: call.tool,
        status: response.status,
        body: await response.json().catch(() => null),
      });
    }
  }

  public exportSession(sessionId: string) {
    return Promise.resolve([
      { path: `${sessionId}.json`, content: Buffer.from("{}") },
    ]);
  }

  public importSession(sessionId: string) {
    this.imported.push(sessionId);
    return Promise.resolve();
  }

  /** Write a script's files; a refusal result if one is outside the workspace. */
  private async write(
    context: RunContext,
    files: Record<string, string> | undefined,
  ): Promise<RunResult | undefined> {
    for (const [path, content] of Object.entries(files ?? {})) {
      const target = resolve(context.workdir, path);
      if (relative(context.workdir, target).startsWith("..")) {
        return {
          status: "refused",
          summary: `refused to write outside the workspace: ${path}`,
        };
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
      context.emit({
        type: "agent.file_written",
        data: { path: relative(context.workdir, join(target)) },
      });
    }
    return undefined;
  }
}
