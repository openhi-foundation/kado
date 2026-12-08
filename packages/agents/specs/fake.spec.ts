import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssignmentSpec } from "@kado/protocol";
import { describe, expect, it } from "bun:test";
import { AdapterRegistry, FakeAgent, type AdapterEvent } from "../src";

const spec = (instructions: string): AssignmentSpec => ({
  assignmentId: "asg_1",
  taskId: "tsk_1",
  title: "t",
  instructions,
  repository: "repo",
  baseRef: "HEAD",
  requiredCapabilities: [],
});

const run = async (
  instructions: string,
  signal = new AbortController().signal,
) => {
  const workdir = await mkdtemp(join(tmpdir(), "kado-fake-"));
  const events: Array<AdapterEvent> = [];
  const result = await new FakeAgent().run({
    assignment: spec(instructions),
    workdir,
    signal,
    emit: (event) => events.push(event),
  });
  return { workdir, events, result };
};

describe("FakeAgent", () => {
  it("writes the scripted files", async () => {
    const { workdir, result, events } = await run(
      JSON.stringify({ writeFiles: { "src/a.txt": "hello" } }),
    );
    expect(result.status).toBe("completed");
    expect(await readFile(join(workdir, "src/a.txt"), "utf8")).toBe("hello");
    expect(events.map((e) => e.type)).toEqual([
      "agent.started",
      "agent.file_written",
    ]);
  });

  it("refuses paths outside the workspace", async () => {
    const { result } = await run(
      JSON.stringify({ writeFiles: { "../escape.txt": "x" } }),
    );
    expect(result.status).toBe("refused");
  });

  it("reports the scripted status", async () => {
    const { result } = await run(JSON.stringify({ status: "failed" }));
    expect(result.status).toBe("failed");
  });

  it("stops when canceled", async () => {
    const controller = new AbortController();
    const pending = run(JSON.stringify({ delayMs: 10_000 }), controller.signal);
    controller.abort();
    expect((await pending).result.status).toBe("canceled");
  });

  it("finds a script line inside other text", async () => {
    const { workdir, result } = await run(
      'Issue body\n\nkado-fake: {"writeFiles":{"x.txt":"x"}}\n',
    );
    expect(result.status).toBe("completed");
    expect(await readFile(join(workdir, "x.txt"), "utf8")).toBe("x");
  });

  it("treats free text as a no-op", async () => {
    const { result } = await run("please fix the bug");
    expect(result.status).toBe("completed");
  });
});

describe("AdapterRegistry", () => {
  it("rejects duplicate ids and reports discovery", async () => {
    const registry = new AdapterRegistry();
    expect(() => registry.register(new FakeAgent())).toThrow();
    const [fake] = await registry.discoverAll();
    expect(fake.discovery).toEqual({ installed: true, version: "1.0.0" });
  });
});
