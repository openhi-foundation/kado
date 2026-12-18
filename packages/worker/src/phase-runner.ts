import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import {
  addUsage,
  runProcess,
  type AgentAdapter,
  type AgentSessionHandle,
  type RunContext,
  type RunResult,
} from "@kado/agents";
import {
  canTransitionPhase,
  classifyDecisionEdge,
  formatEvidenceToken,
  parseDecisionOutcome,
  phaseById,
  questionOf,
  redact,
  scanOutbound,
  type AgentLoopSpec,
  type CommandReceipt,
  type LoopPhase,
  type ModelSize,
  type OutboundWhere,
  type PhaseEvidenceReceipt,
  type SkillCatalogEntry,
  type StepCheck,
  type Usage,
} from "@kado/protocol";
import type { HookEngine } from "./hook-engine";

export { parseDecisionOutcome };

const MAX_OUT = 2000;
const MAX_EV = 50;
const MAX_CMDS = 30;
const TRUNC = "...[truncated]";

export interface PhaseRunnerResult {
  readonly run: RunResult;
  readonly receipts: PhaseEvidenceReceipt[];
  readonly finalPhase: LoopPhase;
  readonly resumePhaseId: string;
  readonly cycles: number;
  readonly decoyDetected?: boolean;
}

export interface RunPhaseLoopInput {
  readonly loop: AgentLoopSpec;
  readonly adapter: AgentAdapter;
  readonly baseContext: RunContext;
  readonly hookEngine: HookEngine;
  readonly runAgent?: (a: AgentAdapter, c: RunContext) => Promise<RunResult>;
  readonly onPhaseEvent?: (
    t: string,
    d: Record<string, string | number | boolean>,
  ) => void;
  readonly startPhaseId?: string;
  readonly startCycle?: number;
  readonly checkTimeoutMs?: number;
  readonly skillCatalog?: ReadonlyArray<SkillCatalogEntry>;
  readonly resolveModelForSize?: (size: ModelSize) => string | undefined;
  readonly secrets?: ReadonlyArray<string>;
  readonly decoys?: ReadonlyArray<string>;
  readonly treeSkipDirs?: ReadonlyArray<string> | ReadonlySet<string>;
  readonly treeRootSkipDirs?: ReadonlyArray<string> | ReadonlySet<string>;
}

/** Compute deterministic SHA-256 hash over workspace files and symlinks. */
export const computeWorkspaceTreeHash = async (
  workdir: string,
  opts?: {
    readonly skipDirs?: ReadonlyArray<string> | ReadonlySet<string>;
    readonly rootSkipDirs?: ReadonlyArray<string> | ReadonlySet<string>;
  },
): Promise<string> => {
  const skip = new Set(opts?.skipDirs ?? []);
  const root = new Set(opts?.rootSkipDirs ?? []);
  const h = createHash("sha256");
  const stack = [""];
  const files: { rel: string; sym: boolean }[] = [];

  while (stack.length > 0) {
    const dirRel = stack.pop();

    if (dirRel === undefined) {
      break;
    }

    const dirFull = dirRel ? join(workdir, dirRel) : workdir;
    const dirents = await readdir(dirFull, { withFileTypes: true }).catch(
      () => null,
    );

    if (!dirents) {
      if (!dirRel) {
        return h.update("E:.\0").digest("hex");
      }
      continue;
    }

    for (const d of dirents) {
      const rel = dirRel ? `${dirRel}/${d.name}` : d.name;

      if (d.isDirectory()) {
        if (!skip.has(d.name) && !(dirRel === "" && root.has(d.name))) {
          stack.push(rel);
        }
        continue;
      }

      if ((d.isFile() || d.isSymbolicLink()) && !skip.has(d.name)) {
        files.push({ rel, sym: d.isSymbolicLink() });
      }
    }
  }

  for (const { rel, sym } of files.toSorted((a, b) =>
    a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0,
  )) {
    const full = join(workdir, rel);

    if (sym) {
      const t = await readlink(full).catch(() => undefined);
      h.update(t === undefined ? `E:${rel}\0` : `L:${rel}\0${t}\0`);
    } else {
      h.update(`F:${rel}\0`);
      try {
        for await (const c of createReadStream(full)) {
          if (Buffer.isBuffer(c)) {
            h.update(c);
          }
        }
      } catch {
        h.update("E:\0");
      }
      h.update("\0");
    }
  }

  return h.digest("hex");
};

/** Execute worker-scoped checks sequentially via `runProcess`. */
export const runWorkerPhaseChecks = async (
  workdir: string,
  checks: ReadonlyArray<StepCheck>,
  env: Record<string, string> | undefined,
  signal: AbortSignal,
  opts?: Pick<RunContext, "sandbox" | "container"> & { timeoutMs?: number },
): Promise<CommandReceipt[]> => {
  const out: CommandReceipt[] = [];
  for (const c of checks) {
    if (signal.aborted) {
      break;
    }
    const sk = c.runIn !== "worker";
    let exitCode = sk ? 0 : -1,
      durationMs = 0;
    let status: CommandReceipt["status"] = sk ? "skipped" : "unavailable";
    let msg: string | undefined = sk
      ? `runs in ${c.runIn}`
      : "no command configured";
    if (!sk && c.command) {
      const t0 = Date.now(),
        sig = AbortSignal.any([
          signal,
          AbortSignal.timeout(opts?.timeoutMs ?? 120_000),
        ]);
      let buf = "";
      const p = await runProcess({
        bin: "/bin/sh",
        argv: ["-c", c.command],
        cwd: workdir,
        signal: sig,
        env,
        container: opts?.container,
        sandbox: opts?.sandbox,
        onLine: (l) => (buf = buf.length < MAX_OUT ? `${buf}${l}\n` : buf),
      });
      exitCode = p.exitCode ?? -1;
      durationMs = Math.max(0, Date.now() - t0);
      status =
        p.exitCode === 0 && !p.aborted && !sig.aborted ? "passed" : "failed";
      msg = `${buf}${p.stderrTail}`.trim().slice(0, MAX_OUT) || undefined;
    }
    out.push({
      name: c.name,
      command: c.command ?? "",
      exitCode,
      durationMs,
      status,
      ...(msg ? { outputSummary: msg } : {}),
    });
  }
  return out;
};

/** Build phase header injected at the start of each phase invocation. */
export const formatPhaseInstructions = (
  phase: LoopPhase,
  cycle: number,
  maxCycles: number,
  catalog?: ReadonlyArray<SkillCatalogEntry>,
): string => {
  const map = new Map((catalog ?? []).map((s) => [s.name, s]));
  const always = phase.skills.filter((s) => s.inject === "always");
  const fb = always.filter((r) => !map.has(r.name)).map((r) => r.name);
  const p = phase.permissions;
  const ag = phase.checks
    .filter((c) => c.runIn === "agent")
    .map((c) => (c.command ? `${c.name} (\`${c.command}\`)` : c.name));
  const lbl =
    phase.kind === "decision"
      ? phase.next.map((e) => e.label?.trim()).filter(Boolean)
      : [];
  return [
    `## Active Phase: ${phase.title} (${phase.phase}) — cycle ${cycle}/${maxCycles}`,
    `Permissions: writes=${p.writes}, shell=${p.shell}, network=${p.network}.`,
    p.writableGlobs.length
      ? `Writable paths: ${p.writableGlobs.join(", ")}.`
      : "",
    p.requireEvidence.length
      ? `Required evidence: ${p.requireEvidence.join(", ")}.`
      : "",
    fb.length ? `Active skills: ${fb.join(", ")}.` : "",
    ag.length ? `Agent checks to run: ${ag.join(", ")}.` : "",
    lbl.length
      ? `Decision outcomes: end your response with \`Decision: <label>\` using one of: ${lbl.join(", ")}.`
      : "",
    phase.description ?? "",
    phase.instructions ?? "",
    ...always
      .flatMap((r) => map.get(r.name) ?? [])
      .map((s) => `\n## Skill: ${s.name}\n\n${s.content}`),
  ]
    .filter(Boolean)
    .join("\n");
};

/** Redact secrets, scan for decoys, and cap `phaseReceipts` to `<= 32_768` UTF-8 bytes. */
export const sanitizePhaseReceipts = (
  receipts: ReadonlyArray<PhaseEvidenceReceipt>,
  opts?: {
    readonly secrets?: ReadonlyArray<string>;
    readonly decoys?: ReadonlyArray<string>;
    readonly maxBytes?: number;
  },
): {
  readonly receipts: PhaseEvidenceReceipt[];
  readonly decoyHit: boolean;
} => {
  let decoyHit = false;
  const vals = [...(opts?.secrets ?? []), ...(opts?.decoys ?? [])];
  const sc = (t: string, where: OutboundWhere, max: number) => {
    const scan = { where, secrets: opts?.secrets, decoys: opts?.decoys };
    const pre = scanOutbound(t, scan).some((h) => h.rule === "decoy");
    const red = vals.length ? redact(t, vals) : t;
    const post = scanOutbound(red, scan);
    const hit = pre || post.some((h) => h.rule === "decoy");
    decoyHit ||= hit;
    if (!hit && !post.length) {
      return (red || "[redacted]").slice(0, max);
    }
    return `[redacted:${[...new Set([...(hit ? ["decoy"] : []), ...post.map((h) => h.rule)])].join(",")}]`.slice(
      0,
      max,
    );
  };
  const items: PhaseEvidenceReceipt[] = receipts.slice(-100).map((r) => ({
    ...r,
    evidence: r.evidence.slice(0, MAX_EV).map((e) => sc(e, "prose", 80)),
    commands: r.commands.slice(0, MAX_CMDS).map((c) => ({
      ...c,
      command: sc(c.command, "command", 500),
      ...(c.outputSummary
        ? { outputSummary: sc(c.outputSummary, "prose", MAX_OUT) }
        : {}),
    })),
  }));
  const ok = () =>
    Buffer.byteLength(JSON.stringify(items), "utf8") <=
    (opts?.maxBytes ?? 32_768);
  for (const r of items) {
    for (const c of r.commands) {
      if (!ok() && c.outputSummary) {
        c.outputSummary = TRUNC;
      }
    }
  }
  for (const r of items) {
    while (r.commands.length > 1 && !ok()) {
      r.commands.shift();
    }
    if (r.commands.length === 1 && !ok()) {
      r.commands[0] = {
        ...r.commands[0],
        command: TRUNC,
        outputSummary: TRUNC,
      };
      if (!ok()) {
        r.commands.length = 0;
      }
    }
    while (r.evidence.length && !ok()) {
      r.evidence.shift();
    }
  }
  while (items.length > 1 && !ok()) {
    items.shift();
  }
  return { receipts: items, decoyHit };
};

const isReqBad = (c: StepCheck, r?: CommandReceipt) =>
  c.mode === "required" && c.runIn !== "ci" && r?.status !== "passed";

const reconcile = (
  checks: ReadonlyArray<StepCheck>,
  raw: CommandReceipt[],
  obs: Set<string>,
) =>
  raw.map((r, j) => {
    const c = checks[j];
    if (!c || c.runIn !== "agent") {
      return r;
    }
    const hit =
      obs.has(formatEvidenceToken("check", c.name)) ||
      (c.command ? obs.has(formatEvidenceToken("command", c.command)) : false);
    if (hit) {
      return {
        ...r,
        status: "passed" as const,
        outputSummary: "observed by hookEngine",
      };
    }
    return c.mode === "required"
      ? {
          ...r,
          status: "failed" as const,
          exitCode: -1,
          outputSummary: "required agent check not observed in hooks",
        }
      : r;
  });

const evalStep = (
  loop: AgentLoopSpec,
  p: LoopPhase,
  cycle: number,
  recs: CommandReceipt[],
  obs: ReadonlyArray<string>,
  run: RunResult,
  fail: boolean,
) => {
  const ev = [
    ...new Set([
      ...recs
        .filter((r) => r.status === "passed")
        .map((r) => formatEvidenceToken("check", r.name)),
      ...obs,
    ]),
  ]
    .filter(Boolean)
    .slice(0, MAX_EV);
  const idx = loop.phases.findIndex((x) => x.id === p.id);
  const byK = (k: string) =>
    p.next.find((e) => classifyDecisionEdge(loop, idx, e) === k);
  let edge = fail ? undefined : p.next[0],
    miss = false;
  if (p.kind === "decision") {
    const lbls = p.next
      .map((e) => e.label)
      .filter((l): l is string => Boolean(l));
    const chosen = fail ? undefined : parseDecisionOutcome(run.summary, lbls);
    edge = chosen
      ? p.next.find((e) => e.label?.toLowerCase() === chosen.toLowerCase())
      : (byK("retry") ?? byK("hold"));
    miss = !fail && !chosen;
  }
  const tr = edge
    ? canTransitionPhase({
        loop,
        fromId: p.id,
        toId: edge.to,
        providedEvidence: ev,
        outcomeLabel: edge.label,
        cycle,
      })
    : undefined;
  const missEv = p.next.length
    ? []
    : p.permissions.requireEvidence.filter((r) => !new Set(ev).has(r));
  const bad = tr
    ? !tr.allowed
    : fail || miss || missEv.length > 0 || p.next.length > 0;
  let err = bad
    ? run.summary || `Phase "${p.phase}" failed a required check.`
    : undefined;
  if (tr && !tr.allowed) {
    err = `Loop stopped at "${p.phase}": ${tr.reason}`;
  } else if (!tr && miss) {
    err = `Decision phase "${p.phase}" did not emit a valid Decision: <label> directive.`;
  } else if (!tr && missEv.length) {
    err = `Phase "${p.phase}" is missing required evidence: ${missEv.join(", ")}`;
  }
  return {
    ev,
    tr,
    bad,
    err,
    recStatus: (bad || fail || miss
      ? "failed"
      : "passed") as PhaseEvidenceReceipt["status"],
  };
};

const retryText = (
  iter: number,
  max: number,
  run: RunResult,
  checks: ReadonlyArray<StepCheck>,
  recs: CommandReceipt[],
) => {
  const bad = checks.flatMap((c, j) =>
    recs[j]?.status === "failed" || isReqBad(c, recs[j])
      ? [
          `- ${recs[j]?.name ?? c.name}: ${recs[j]?.status ?? "missing"}${recs[j]?.outputSummary ? ` — ${recs[j]?.outputSummary}` : ""}`,
        ]
      : [],
  );
  if (run.status === "failed" && run.summary) {
    bad.push(`- Agent run failed: ${run.summary.slice(0, MAX_OUT)}`);
  }
  return [
    `## Intra-phase retry (${iter + 1}/${max}) — fix the failures below before finishing this phase:`,
    ...bad,
  ].join("\n");
};

const isTerm = (s: RunResult["status"]) =>
  s === "canceled" || s === "needs_permission" || s === "refused";

/** Drives an AgentLoopSpec phase-by-phase with fail-closed gates and bounded receipts. */
export const runPhaseLoop = async (
  input: RunPhaseLoopInput,
): Promise<PhaseRunnerResult> => {
  const { loop, adapter, baseContext: b, hookEngine: hooks } = input;
  const start = phaseById(loop, input.startPhaseId ?? loop.start);
  if (!start) {
    throw new Error(
      `loop "${loop.name}" has unknown start "${input.startPhaseId ?? loop.start}"`,
    );
  }
  const { resume: initRes, ...cleanCtx } = b;
  const rawC = input.startCycle ?? 1;
  let p = start,
    cycle = Number.isFinite(rawC) ? Math.max(1, Math.trunc(rawC)) : 1,
    first = true;
  let sid = initRes?.sessionId,
    handle: AgentSessionHandle | undefined,
    hModel: string | undefined;
  let run: RunResult = { status: "completed", summary: "" },
    receipts: PhaseEvidenceReceipt[] = [];
  let usage: Usage | undefined, lastHash: string | undefined;

  const settle = async (
    st?: RunResult["status"],
    msg?: string,
    rec?: {
      s: PhaseEvidenceReceipt["status"];
      ev?: string[];
      cmds?: CommandReceipt[];
    },
  ): Promise<PhaseRunnerResult> => {
    let decoy = false;
    if (rec) {
      const cmds = rec.cmds ?? [],
        canReuse =
          (adapter.capabilities.centralHooks ||
            p.permissions.writes === "deny") &&
          Boolean(lastHash);
      const clean =
        canReuse &&
        !hooks.observedEvidence().some((e) => e.startsWith("write:")) &&
        !cmds.some((c) => c.status !== "skipped");
      lastHash = clean
        ? lastHash
        : await computeWorkspaceTreeHash(b.workdir, {
            skipDirs: input.treeSkipDirs,
            rootSkipDirs: input.treeRootSkipDirs,
          });
      const san = sanitizePhaseReceipts(
        [
          ...receipts,
          {
            phaseId: p.id,
            phase: p.phase,
            cycle,
            status: rec.s,
            evidence: rec.ev ?? [],
            commands: cmds,
            treeHash: lastHash,
            completedAt: new Date().toISOString(),
          },
        ],
        { secrets: input.secrets, decoys: input.decoys },
      );
      receipts = san.receipts;
      decoy = san.decoyHit;
      input.onPhaseEvent?.("phase.completed", {
        loop: loop.name,
        phaseId: p.id,
        phase: p.phase,
        cycle,
        status: rec.s,
      });
    }
    const u = usage ?? run.usage;
    return {
      run: {
        status: decoy ? "refused" : (st ?? run.status),
        summary: decoy
          ? "Decoy value detected in phase receipt."
          : (msg ?? run.summary),
        ...(sid ? { sessionId: sid } : {}),
        ...(u ? { usage: u } : {}),
      },
      receipts,
      finalPhase: p,
      resumePhaseId:
        p.kind === "milestone" || p.kind === "wait"
          ? (receipts.at(-1)?.phaseId ?? loop.start)
          : p.id,
      cycles: cycle,
      ...(decoy ? { decoyDetected: true } : {}),
    };
  };

  const turn = async (instr: string) => {
    const res = first ? initRes : undefined;
    first = false;
    const prompt =
      res?.prompt && sid === res.sessionId
        ? `${instr}\n\n${res.prompt}`
        : instr;
    const model = p.modelSize
      ? input.resolveModelForSize?.(p.modelSize)
      : undefined;
    const canRes =
      Boolean(sid) &&
      adapter.capabilities.resume &&
      loop.sessionMode !== "phase-sessions";
    const ctx: RunContext = {
      ...cleanCtx,
      activePhase: { id: p.id, phase: p.phase, permissions: p.permissions },
      phaseInstructions: prompt,
      ...(model ? { model } : {}),
      ...(canRes && sid ? { resume: { sessionId: sid, prompt } } : {}),
    };
    if (adapter.openSession && loop.sessionMode !== "phase-sessions") {
      if (handle && hModel !== ctx.model) {
        await handle.close().catch(() => undefined);
        handle = undefined;
      }
      const had = Boolean(handle);
      handle ??= await adapter.openSession(ctx);
      hModel = ctx.model;
      if (had) {
        await handle.setPermissions(p.permissions);
      }
      run = await handle.sendTurn(prompt);
      sid = run.sessionId ?? handle.sessionId ?? sid;
    } else {
      run = await (input.runAgent ?? ((a, c) => a.run(c)))(adapter, ctx);
      sid = run.sessionId ?? sid;
    }
    usage = addUsage(usage, run.usage);
  };

  const onAbort = () => {
    void handle?.interrupt().catch((e: unknown) =>
      input.onPhaseEvent?.("session.interrupt_error", {
        error: e instanceof Error ? e.message : String(e),
      }),
    );
  };
  b.signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      if (b.signal.aborted) {
        return await settle(
          "canceled",
          run.summary || "Loop canceled before next phase.",
        );
      }
      if (p.kind === "milestone") {
        return await settle();
      }
      if (p.kind === "wait") {
        return await settle(
          "completed",
          questionOf(run.summary) ??
            `${run.summary ? `${run.summary}\n\n` : ""}Question: Loop paused at phase "${p.phase}" awaiting approval or input.`,
        );
      }
      hooks.setActivePhase(p);
      hooks.setPhaseStatus({ evidence: [] });
      input.onPhaseEvent?.("phase.started", {
        loop: loop.name,
        phaseId: p.id,
        phase: p.phase,
        cycle,
      });
      const maxI = Math.max(1, p.maxIterations),
        baseI = formatPhaseInstructions(
          p,
          cycle,
          loop.maxCycles,
          input.skillCatalog ?? b.assignment.hooks?.skills,
        );
      const pIdx = loop.phases.findIndex((x) => x.id === p.id),
        outer =
          p.permissions.writes === "deny" ||
          (p.kind === "decision" &&
            p.next.some(
              (e) => classifyDecisionEdge(loop, pIdx, e) === "retry",
            ));
      let fb: string | undefined,
        recs: CommandReceipt[] = [],
        fail = false;
      for (let k = 1; k <= maxI; k++) {
        await turn(fb ? `${baseI}\n\n${fb}` : baseI);
        const s = b.signal.aborted ? "canceled" : run.status;
        if (b.signal.aborted || isTerm(run.status)) {
          return await settle(s, undefined, {
            s: s === "needs_permission" ? "held" : "failed",
          });
        }
        const obs = hooks.observedEvidence();
        if (run.status === "completed" && questionOf(run.summary)) {
          return await settle(undefined, undefined, {
            s: "held",
            ev: [...obs].slice(0, MAX_EV),
          });
        }
        const rawR = await runWorkerPhaseChecks(
          b.workdir,
          p.checks,
          b.env,
          b.signal,
          {
            sandbox: b.sandbox,
            container: b.container,
            timeoutMs: input.checkTimeoutMs,
          },
        );
        if (b.signal.aborted) {
          return await settle("canceled", undefined, {
            s: "failed",
            cmds: rawR,
          });
        }
        recs = reconcile(p.checks, rawR, new Set(obs));
        fail =
          run.status === "failed" ||
          p.checks.some((c, j) => isReqBad(c, recs[j]));
        if (!fail || outer || k >= maxI) {
          break;
        }
        hooks.setPhaseStatus({ evidence: [], checkReceipts: recs });
        fb = retryText(k, maxI, run, p.checks, recs);
      }
      const ev = evalStep(
        loop,
        p,
        cycle,
        recs,
        hooks.observedEvidence(),
        run,
        fail,
      );
      const res = await settle(
        ev.bad ? "failed" : undefined,
        ev.bad ? ev.err : undefined,
        { s: ev.recStatus, ev: ev.ev, cmds: recs },
      );
      if (res.decoyDetected || ev.bad || !ev.tr?.allowed) {
        return res;
      }
      p = ev.tr.nextPhase;
      cycle = ev.tr.nextCycle;
    }
  } finally {
    b.signal.removeEventListener("abort", onAbort);
    await handle?.close().catch(() => undefined);
  }
};
