import { DEFAULT_IMAGES_PER_RUN, type ImageSettings } from "@kado/protocol";
import { describe, expect, it } from "bun:test";
import type { ArtifactStore } from "../src";
import { Refused, type AssistantContext } from "../src/assistant/assistant";
import { AssistantToolHost } from "../src/assistant/host";
import { imageTools } from "../src/assistant/image-tools";
import { provenance } from "../src/github/publisher";
import type { ImageModel, ImageRequest } from "../src/images";
import { textValue } from "../src/text";

const PNG = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  Buffer.from("fake picture"),
]);

/** The coordinator's side of the tool: one run, kept in memory. */
const setup = (
  options: {
    role?: string;
    labels?: string;
    images?: ImageSettings;
    atCap?: boolean;
    made?: Buffer;
    fail?: boolean;
    short?: boolean;
  } = {},
) => {
  const requests: Array<ImageRequest> = [];
  const charges: Array<{ count: number; bytes: number; costUsd: number }> = [];
  const run = {
    assignmentId: "asg_1",
    repository: "Acme/site",
    role: options.role ? { name: options.role } : undefined,
    source: { context: { issueLabels: options.labels ?? "" } },
    imageCount: 0,
    imageBytes: 0,
    imageCostUsd: 0,
  };
  const model: ImageModel = {
    costPerImageUsd: 0.04,
    generate: async (request) => {
      requests.push(request);
      if (options.fail) throw new Error("content filtered");
      if (options.short) return [options.made ?? PNG];
      return Array.from({ length: request.count }, () => options.made ?? PNG);
    },
  };
  const stored = new Map<string, Buffer>();
  const artifacts: ArtifactStore = {
    uploadPrefix: (id) => `mem://uploads/${id}/`,
    put: async (key, body) => {
      stored.set(key, body);
      return `mem://${key}`;
    },
    get: async (ref) => stored.get(ref.slice(6))!,
  };
  const published: Array<string> = [];
  const coordinator = {
    getAssignment: async () => run,
    currentLabels: async (source: { context?: Record<string, unknown> }) =>
      textValue.parse(source.context?.issueLabels ?? ""),
    getOrgSettings: async () => ({ images: options.images }),
    budgetReached: async () =>
      options.atCap
        ? { org: "acme", capUsd: 100, month: "2026-11", costUsd: 100 }
        : undefined,
    chargeImages: async (
      _a: unknown,
      use: { count: number; bytes: number; costUsd: number },
      caps: { count: number; bytes: number },
    ) => {
      if (
        run.imageCount > caps.count - use.count ||
        run.imageBytes >= caps.bytes
      ) {
        return false;
      }
      run.imageCount += use.count;
      run.imageBytes += use.bytes;
      run.imageCostUsd += use.costUsd;
      charges.push(use);
      return true;
    },
  };
  const [tool] = imageTools({
    model,
    artifacts,
    coordinator: coordinator as never,
    host: {
      publish: async (key) => {
        published.push(key);
        return `https://cdn.example/${key}`;
      },
    },
    random: () => "abc",
  });
  const context = { assignmentId: "asg_1" } as AssistantContext;
  return {
    run,
    requests,
    charges,
    stored,
    published,
    call: (input: Record<string, unknown>) => tool.run(input, context),
  };
};

describe("the image tool", () => {
  it("makes pictures for the Designer, keeps them and charges the run", async () => {
    const t = setup({ role: "designer" });
    const out = (await t.call({ prompt: "A calm hero image", count: 2 })) as {
      images: Array<Record<string, unknown>>;
      costUsd: number;
      used: { images: number; of: number };
    };
    expect(out.images).toHaveLength(2);
    expect(out.images[0]).toMatchObject({
      name: "01-a-calm-hero-image.png",
      url: "https://cdn.example/qa/abc/01-a-calm-hero-image.png",
      data: PNG.toString("base64"),
    });
    expect(t.stored.has("images/asg_1/02-a-calm-hero-image.png")).toBe(true);
    expect(out.costUsd).toBe(0.08);
    expect(out.used).toEqual({ images: 2, of: DEFAULT_IMAGES_PER_RUN });
    // Reserved before the model is called; sizes are added once known.
    expect(t.charges).toEqual([
      { count: 2, bytes: 0, costUsd: 0.08 },
      { count: 0, bytes: PNG.length * 2, costUsd: 0 },
    ]);
    expect(t.requests[0]).toMatchObject({ width: 1024, height: 1024 });
  });

  it("refuses roles without it, and allows others by setting or label", async () => {
    const refused = setup({ role: "jr-engineer" });
    await expect(refused.call({ prompt: "x" })).rejects.toBeInstanceOf(Refused);
    expect(refused.requests).toHaveLength(0);
    expect(refused.charges).toHaveLength(0);

    const byRole = setup({
      role: "jr-engineer",
      images: { roles: ["jr-engineer"] },
    });
    await byRole.call({ prompt: "x" });
    const byCard = setup({
      role: "jr-engineer",
      labels: "bug, needs-art",
      images: { labels: ["needs-art"] },
    });
    await byCard.call({ prompt: "x" });
    expect(byRole.requests).toHaveLength(1);
    expect(byCard.requests).toHaveLength(1);
  });

  it("holds a run to its count cap, and the setting can lower it", async () => {
    const t = setup({ role: "designer", images: { maxPerRun: 3 } });
    await t.call({ prompt: "a", count: 2 });
    await expect(t.call({ prompt: "b", count: 2 })).rejects.toThrow(
      "2 of its 3 images",
    );
    await t.call({ prompt: "c" });
    await expect(t.call({ prompt: "d" })).rejects.toBeInstanceOf(Refused);
    expect(t.run.imageCount).toBe(3);
    expect(t.requests).toHaveLength(2);
  });

  it("gives back the count and cost when the model throws or makes fewer", async () => {
    const failing = setup({
      role: "designer",
      images: { maxPerRun: 2 },
      fail: true,
    });
    await expect(failing.call({ prompt: "a", count: 2 })).rejects.toThrow(
      "content filtered",
    );
    expect(failing.run.imageCount).toBe(0);
    expect(failing.run.imageCostUsd).toBeCloseTo(0);
    const short = setup({
      role: "designer",
      images: { maxPerRun: 2 },
      short: true,
    });
    await short.call({ prompt: "a", count: 2 });
    expect(short.run.imageCount).toBe(1);
    expect(short.run.imageCostUsd).toBeCloseTo(0.04);
  });

  it("holds a run to its size cap", async () => {
    const t = setup({ role: "designer", images: { maxBytesPerRun: 10 } });
    await t.call({ prompt: "a" });
    await expect(t.call({ prompt: "b" })).rejects.toThrow("cap");
  });

  it("refuses when the organization's budget is spent", async () => {
    const t = setup({ role: "designer", atCap: true });
    await expect(t.call({ prompt: "a" })).rejects.toThrow("budget");
    expect(t.requests).toHaveLength(0);
  });

  it("checks what it's asked", async () => {
    const t = setup({ role: "designer" });
    await expect(t.call({ prompt: "" })).rejects.toBeInstanceOf(Refused);
    await expect(t.call({ prompt: "x", count: 5 })).rejects.toBeInstanceOf(
      Refused,
    );
    await expect(t.call({ prompt: "x", size: "huge" })).rejects.toBeInstanceOf(
      Refused,
    );
    await expect(t.call({ prompt: "x", mode: "variation" })).rejects.toThrow(
      "source",
    );
    await expect(
      t.call({
        prompt: "x",
        mode: "variation",
        sourceBase64: "bm90IGFuIGltYWdl",
      }),
    ).rejects.toThrow("PNG or JPEG");
    expect(t.requests).toHaveLength(0);
  });

  it("varies and edits a picture from the workspace", async () => {
    const t = setup({ role: "designer" });
    await t.call({
      prompt: "warmer",
      mode: "edit",
      edit: "the sky",
      sourceBase64: PNG.toString("base64"),
    });
    expect(t.requests[0].source).toMatchObject({ edit: "the sky" });
    await t.call({
      prompt: "again",
      mode: "variation",
      sourceBase64: PNG.toString("base64"),
    });
    expect(t.requests[1].source?.edit).toBeUndefined();
  });

  it("is a tool a code run may call, through the host", async () => {
    const host = new AssistantToolHost(
      [],
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(
      host.run("image", {}, { kind: "code", source: {} } as never),
    ).rejects.toThrow("there's no tool image");
  });
});

describe("provenance", () => {
  it("shows the images a run generated and what they cost", () => {
    const text = provenance({
      attemptId: "att_1",
      provenance: {
        agent: "claude",
        workerId: "wrk_1",
        workerVersion: "1",
      },
      images: { count: 3, costUsd: 0.12 },
    } as never);
    expect(text).toContain("- Images: 3 generated, $0.12");
  });
});
