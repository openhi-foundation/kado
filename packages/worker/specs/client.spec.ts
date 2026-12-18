import { MAX_DIRECT_BYTES } from "@kado/protocol";
import { describe, expect, it } from "bun:test";
import { ApiError, CoordinatorClient } from "../src/client";

/**
 * Bodies too big for the API go through storage: the worker puts a request
 * in its upload slot and sends where it is, and fetches a response the
 * coordinator left there.
 */
describe("the coordinator client", () => {
  it("sends a big result by reference, and reads a big response from storage", async () => {
    const stored = new Map<string, string>();
    const seen: Array<{ path: string; body: string }> = [];
    const big = "x".repeat(MAX_DIRECT_BYTES + 10);
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const body = await request.text();
        if (url.pathname.startsWith("/store/")) {
          if (request.method === "PUT") {
            stored.set(url.pathname, body);
            return new Response("");
          }
          return new Response(stored.get(url.pathname) ?? "", {
            status: stored.has(url.pathname) ? 200 : 404,
          });
        }
        seen.push({ path: url.pathname, body });
        if (url.pathname.endsWith("/uploads")) {
          return Response.json({
            ref: "s3://bucket/uploads/asg_1/up_1.json",
            url: `${url.origin}/store/up_1`,
          });
        }
        if (url.pathname.endsWith("/session")) {
          stored.set(
            "/store/dl_1",
            JSON.stringify({
              agent: "fake",
              sessionId: "ses_1",
              files: [{ path: "big.jsonl", gzipBase64: big }],
            }),
          );
          return Response.json({ $download: `${url.origin}/store/dl_1` });
        }
        return Response.json({ state: "succeeded", duplicate: false });
      },
    });
    try {
      const client = new CoordinatorClient(
        `http://localhost:${server.port}`,
        "token",
      );
      await client.result("asg_1", { note: big } as never);
      expect(stored.get("/store/up_1")).toBe(JSON.stringify({ note: big }));
      const sent = seen.find((s) => s.path.endsWith("/result"))!;
      expect(JSON.parse(sent.body)).toEqual({
        $upload: "s3://bucket/uploads/asg_1/up_1.json",
      });
      // Small requests go as they are.
      await client.result("asg_1", { note: "small" } as never);
      expect(JSON.parse(seen.at(-1)!.body)).toEqual({ note: "small" });

      const session = await client.session("asg_1");
      expect(session.files[0].gzipBase64).toBe(big);
    } finally {
      await server.stop(true);
    }
  });

  it("keeps a coordinator error's status, code and state, and refuses a malformed response", async () => {
    const replies: Record<string, Response> = {
      "/v1/assignments/asg_1/heartbeat": Response.json(
        { error: "stale_owner", message: "lease moved", state: "running" },
        { status: 409 },
      ),
      // A proxy's error page: no code, and a state no worker knows.
      "/v1/assignments/asg_2/heartbeat": Response.json(
        { message: "Bad Gateway", state: "from_the_future" },
        { status: 502 },
      ),
      "/v1/health": Response.json({ ok: "yes" }),
    };
    const server = Bun.serve({
      port: 0,
      fetch: (request) =>
        replies[new URL(request.url).pathname] ??
        new Response("", { status: 404 }),
    });
    const client = new CoordinatorClient(
      `http://localhost:${server.port}`,
      "token",
    );
    const lease = { attemptId: "att_1", generation: 1 };
    try {
      const stale = await client
        .heartbeat("asg_1", lease)
        .catch((error: unknown) => error);
      expect(stale).toBeInstanceOf(ApiError);
      expect(stale).toMatchObject({
        status: 409,
        code: "stale_owner",
        message: "lease moved",
        state: "running",
      });
      const proxied = await client
        .heartbeat("asg_2", lease)
        .catch((error: unknown) => error);
      expect(proxied).toMatchObject({
        status: 502,
        code: "error",
        message: "Bad Gateway",
        state: undefined,
      });
      expect(proxied instanceof ApiError && proxied.transient).toBe(true);
      await expect(client.health()).rejects.toThrow();
    } finally {
      await server.stop(true);
    }
  });
});
