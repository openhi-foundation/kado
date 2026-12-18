import { describe, expect, it } from "bun:test";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { taskSchema } from "@openhi/types";
import { EngineCards, Router, toTask } from "../src";

/** Just enough of the document client for the engine's reads and writes. */
const fakeClient = () => {
  const items = new Map<string, Record<string, any>>();
  const at = (k: { pk: string; sk: string }) => `${k.pk}|${k.sk}`;
  return {
    send: async (command: unknown) => {
      if (command instanceof GetCommand) {
        const Item = items.get(at(command.input.Key as any));
        return { Item };
      }
      if (command instanceof PutCommand) {
        const { Item, ConditionExpression, ExpressionAttributeValues } =
          command.input;
        const old = items.get(at(Item as any));
        const fail = () =>
          Object.assign(new Error("no"), {
            name: "ConditionalCheckFailedException",
          });
        if (ConditionExpression === "attribute_not_exists(pk)" && old) {
          throw fail();
        }
        if (
          ConditionExpression === "card.version = :v" &&
          old?.card.version !== ExpressionAttributeValues![":v"]
        ) {
          throw fail();
        }
        items.set(at(Item as any), Item as any);
        return {};
      }
      throw new Error("unexpected command");
    },
  } as any;
};

const STEP = {
  runId: "run-1",
  stepId: "triage",
  process: "intake",
  role: "nurse",
  title: "Triage the referral",
  inputs: { patient: "p-1" },
  context: [{ ref: "https://example.com/doc", label: "referral" }],
};

const setup = async () => {
  const cards = new EngineCards(fakeClient(), "t");
  const router = new Router({
    coordinator: {} as any,
    adminToken: async () => "admin",
    engine: cards,
  });
  const call = (method: string, path: string, token: string, body?: unknown) =>
    router.handle({
      method,
      path,
      headers: { authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const connect = async (org: string, name = "example-engine") =>
    (
      await call("POST", `/v1/admin/kado-orgs/${org}/engines`, "admin", {
        name,
      })
    ).body as { token: string; id: string };
  return { cards, call, connect };
};

describe("engine cards", () => {
  it("creates a card once for a run and step", async () => {
    const { call, connect } = await setup();
    const { token } = await connect("mercury");
    const first = await call("POST", "/v1/engine/cards", token, STEP);
    const again = await call("POST", "/v1/engine/cards", token, STEP);
    const a = first.body as any;
    const b = again.body as any;
    expect(first.status).toBe(200);
    expect(a.duplicate).toBe(false);
    expect(b.duplicate).toBe(true);
    expect(b.id).toBe(a.id);
    expect(a.waitingOn).toBe("nurse");
    expect(a.origin).toEqual({
      engine: "example-engine",
      process: "intake",
      runId: "run-1",
      stepId: "triage",
    });
    expect(() => taskSchema.parse(a.task)).not.toThrow();
  });

  it("refuses a retry that changes the step", async () => {
    const { call, connect } = await setup();
    const { token } = await connect("mercury");
    await call("POST", "/v1/engine/cards", token, STEP);
    const changed = await call("POST", "/v1/engine/cards", token, {
      ...STEP,
      role: "doctor",
    });
    expect(changed.status).toBe(409);
  });

  it("refuses a duplicate delivery whose inputs, context or assignees differ", async () => {
    const { call, connect } = await setup();
    const { token } = await connect("mercury");
    await call("POST", "/v1/engine/cards", token, STEP);
    for (const change of [
      { inputs: { patient: "p-2" } },
      { context: [{ ref: "https://example.com/other" }] },
      { assignees: ["sam"] },
    ]) {
      const r = await call("POST", "/v1/engine/cards", token, {
        ...STEP,
        ...change,
      });
      expect(r.status).toBe(409);
    }
    const reordered = await call("POST", "/v1/engine/cards", token, {
      ...STEP,
      inputs: { patient: "p-1" },
    });
    expect((reordered.body as any).duplicate).toBe(true);
  });

  it("accepts only https URLs and Kado ids as context refs", async () => {
    const { call, connect } = await setup();
    const { token } = await connect("mercury");
    for (const ref of [
      "http://x.test/a",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "s3://b/k",
    ]) {
      const r = await call("POST", "/v1/engine/cards", token, {
        ...STEP,
        context: [{ ref }],
      });
      expect(r.status).toBe(400);
    }
    const ok = await call("POST", "/v1/engine/cards", token, {
      ...STEP,
      context: [{ ref: "https://example.com/x" }, { ref: "ctx_abc-1" }],
    });
    expect(ok.status).toBe(200);
  });

  it("caps the size of inputs, output and resume inputs", async () => {
    const { call, connect } = await setup();
    const { token } = await connect("mercury");
    const big = { blob: "x".repeat(70_000) };
    const made = await call("POST", "/v1/engine/cards", token, {
      ...STEP,
      inputs: big,
    });
    expect(made.status).toBe(400);
    const card = (await call("POST", "/v1/engine/cards", token, STEP))
      .body as any;
    const out = await call(
      "POST",
      `/v1/admin/kado-orgs/mercury/engine-cards/${card.id}/outcome`,
      "admin",
      { outcome: "pause", output: big },
    );
    expect(out.status).toBe(400);
    await call(
      "POST",
      `/v1/admin/kado-orgs/mercury/engine-cards/${card.id}/outcome`,
      "admin",
      { outcome: "pause" },
    );
    const resumed = await call(
      "POST",
      `/v1/engine/cards/${card.id}/resume`,
      token,
      { inputs: big },
    );
    expect(resumed.status).toBe(400);
  });

  it("keeps an engine to its own org's cards", async () => {
    const { call, connect } = await setup();
    const mercury = await connect("mercury");
    const venus = await connect("venus", "temporal");
    const card = (await call("POST", "/v1/engine/cards", mercury.token, STEP))
      .body as any;
    expect(
      (await call("GET", `/v1/engine/cards/${card.id}`, venus.token)).status,
    ).toBe(404);
    expect(
      (
        await call("POST", `/v1/engine/cards/${card.id}/assign`, venus.token, {
          role: "x",
        })
      ).status,
    ).toBe(404);
    // The same step in another org is its own card.
    const other = (await call("POST", "/v1/engine/cards", venus.token, STEP))
      .body as any;
    expect(other.duplicate).toBe(false);
  });

  it("rejects bad and revoked tokens", async () => {
    const { call, connect } = await setup();
    const { token, id } = await connect("mercury");
    expect((await call("GET", "/v1/engine/cards/x", "nope")).status).toBe(401);
    expect((await call("GET", "/v1/engine/cards/x", `${token}x`)).status).toBe(
      401,
    );
    await call("DELETE", `/v1/admin/kado-orgs/mercury/engines/${id}`, "admin");
    expect((await call("GET", "/v1/engine/cards/x", token)).status).toBe(401);
  });

  it("assigns, pauses, resumes and returns a replayable outcome", async () => {
    const { call, connect } = await setup();
    const { token } = await connect("mercury");
    const card = (await call("POST", "/v1/engine/cards", token, STEP))
      .body as any;

    const assigned = (
      await call("POST", `/v1/engine/cards/${card.id}/assign`, token, {
        assignees: ["sam"],
      })
    ).body as any;
    expect(assigned.waitingOn).toBe("@sam");

    const outcome = (body: unknown) =>
      call(
        "POST",
        `/v1/admin/kado-orgs/mercury/engine-cards/${card.id}/outcome`,
        "admin",
        body,
      );
    const paused = (await outcome({ outcome: "pause", reason: "guard stop" }))
      .body as any;
    expect(paused.status).toBe("on-hold");
    expect(paused.result.escalation).toBe("pause");
    const again = (await outcome({ outcome: "pause" })).body as any;
    expect(again.result.eventId).toBe(paused.result.eventId);

    const resumed = (
      await call("POST", `/v1/engine/cards/${card.id}/resume`, token, {
        inputs: { note: "cleared" },
      })
    ).body as any;
    expect(resumed.status).toBe("requested");
    expect(resumed.result).toBeUndefined();
    const notPaused = await call(
      "POST",
      `/v1/engine/cards/${card.id}/resume`,
      token,
      {},
    );
    expect(notPaused.status).toBe(409);

    const done = (
      await outcome({ outcome: "done", output: { ok: true }, by: "sam" })
    ).body as any;
    const repeat = (await outcome({ outcome: "done" })).body as any;
    expect(done.status).toBe("completed");
    expect(repeat.result.eventId).toBe(done.result.eventId);
    expect((await outcome({ outcome: "fail" })).status).toBe(409);

    const read = (await call("GET", `/v1/engine/cards/${card.id}`, token))
      .body as any;
    expect(read.result).toEqual(done.result);
    expect(read.task.status).toBe("completed");
  });

  it("keeps two engines of one org apart", async () => {
    const { call, connect } = await setup();
    const one = await connect("mercury", "engine-one");
    const two = await connect("mercury", "engine-two");
    const a = (await call("POST", "/v1/engine/cards", one.token, STEP))
      .body as any;
    const b = (await call("POST", "/v1/engine/cards", two.token, STEP))
      .body as any;
    expect(b.duplicate).toBe(false);
    expect(b.id).not.toBe(a.id);
    expect(b.origin.engine).toBe("engine-two");
    for (const [method, path, body] of [
      ["GET", `/v1/engine/cards/${a.id}`, undefined],
      ["POST", `/v1/engine/cards/${a.id}/assign`, { role: "x" }],
      ["POST", `/v1/engine/cards/${a.id}/resume`, {}],
    ] as const) {
      expect((await call(method, path, two.token, body)).status).toBe(404);
    }
    expect(
      (await call("GET", `/v1/engine/cards/${a.id}`, one.token)).status,
    ).toBe(200);
  });

  it("makes different cards for run and step ids that join alike", async () => {
    const { call, connect } = await setup();
    const { token } = await connect("mercury");
    const a = (
      await call("POST", "/v1/engine/cards", token, {
        ...STEP,
        runId: "a:b",
        stepId: "c",
      })
    ).body as any;
    const b = (
      await call("POST", "/v1/engine/cards", token, {
        ...STEP,
        runId: "a",
        stepId: "b:c",
      })
    ).body as any;
    expect(b.duplicate).toBe(false);
    expect(b.id).not.toBe(a.id);
  });

  it("does not revoke another org's engine", async () => {
    const { call, connect } = await setup();
    const { token, id } = await connect("mercury");
    const wrong = await call(
      "DELETE",
      `/v1/admin/kado-orgs/venus/engines/${id}`,
      "admin",
    );
    expect(wrong.status).toBe(404);
    expect((await call("POST", "/v1/engine/cards", token, STEP)).status).toBe(
      200,
    );
  });

  it("goes through pause, resume and done with an event each", async () => {
    const { call, connect } = await setup();
    const { token } = await connect("mercury");
    const card = (await call("POST", "/v1/engine/cards", token, STEP))
      .body as any;
    const outcome = (body: unknown) =>
      call(
        "POST",
        `/v1/admin/kado-orgs/mercury/engine-cards/${card.id}/outcome`,
        "admin",
        body,
      );
    const paused = await outcome({ outcome: "pause" });
    const resumed = await call(
      "POST",
      `/v1/engine/cards/${card.id}/resume`,
      token,
      {},
    );
    const done = await outcome({ outcome: "done", output: { ok: true } });
    expect(paused.status).toBe(200);
    expect(resumed.status).toBe(200);
    expect(done.status).toBe(200);
    const pausedId = (paused.body as any).result.eventId;
    const doneId = (done.body as any).result.eventId;
    expect(doneId).not.toBe(pausedId);
    expect((done.body as any).status).toBe("completed");
  });

  it("shows a card as an OHIR Task", async () => {
    const { cards } = await setup();
    const { card } = await cards.handOff(
      { id: "e", org: "mercury", name: "example-engine" },
      { ...STEP, assignees: ["sam"], inputs: {}, context: [] },
    );
    const task = toTask(card);
    expect(() => taskSchema.parse(task)).not.toThrow();
    expect(task.owner?.display).toBe("sam");
  });
});
