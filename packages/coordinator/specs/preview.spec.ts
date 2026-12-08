import { describe, expect, it } from "bun:test";
import {
  changesUi,
  previewSection,
  previewTask,
  previewUrl,
  withPreview,
} from "../src/github/preview";

const png = (name: string) => ({
  name,
  url: `https://cdn.example/${name}`,
  contentType: "image/png",
  body: Buffer.alloc(0),
});

const getter =
  (routes: Record<string, unknown>) =>
  async <T>(path: string): Promise<T> => {
    if (!(path in routes)) throw new Error(`404 ${path}`);
    return routes[path] as T;
  };

describe("previewUrl", () => {
  const base = { number: 7, branch: "feat/New Thing", sha: "abcdef1234567" };

  it("fills in a template", async () => {
    const url = await previewUrl({
      ...base,
      get: getter({}),
      setting: {
        url: { template: "https://pr-{number}.{branch}.dev.test/{sha}" },
      },
    });
    expect(url).toBe("https://pr-7.feat-new-thing.dev.test/abcdef1");
  });

  it("reads a successful check run's link", async () => {
    const get = getter({
      "/commits/abcdef1234567/check-runs?per_page=100": {
        check_runs: [
          {
            name: "deploy",
            status: "completed",
            conclusion: "failure",
            details_url: "https://bad.test",
          },
          {
            name: "preview",
            status: "completed",
            conclusion: "success",
            details_url: "https://p.test/7",
          },
        ],
      },
    });
    expect(
      await previewUrl({
        ...base,
        get,
        setting: { url: { check: "preview" } },
      }),
    ).toBe("https://p.test/7");
  });

  it("falls back to a status's target", async () => {
    const get = getter({
      "/commits/abcdef1234567/check-runs?per_page=100": { check_runs: [] },
      "/commits/abcdef1234567/status": {
        statuses: [
          {
            context: "preview",
            state: "success",
            target_url: "https://s.test/7",
          },
        ],
      },
    });
    expect(
      await previewUrl({
        ...base,
        get,
        setting: { url: { check: "preview" } },
      }),
    ).toBe("https://s.test/7");
  });

  it("never guesses: no check, pending check, or only a start command", async () => {
    const pending = getter({
      "/commits/abcdef1234567/check-runs?per_page=100": {
        check_runs: [
          {
            name: "preview",
            status: "in_progress",
            details_url: "https://p.test",
          },
        ],
      },
      "/commits/abcdef1234567/status": { statuses: [] },
    });
    expect(
      await previewUrl({
        ...base,
        get: pending,
        setting: { url: { check: "preview" } },
      }),
    ).toBeUndefined();
    expect(
      await previewUrl({
        ...base,
        get: getter({}),
        setting: { start: { command: "bun dev", port: 3000, env: {} } },
      }),
    ).toBeUndefined();
    expect(
      await previewUrl({ ...base, get: getter({}), setting: undefined }),
    ).toBeUndefined();
  });
});

describe("changesUi", () => {
  it("is true only for files people see", () => {
    expect(changesUi([{ filename: "src/Button.tsx" }])).toBe(true);
    expect(changesUi([{ filename: "web/styles/app.css" }])).toBe(true);
    expect(
      changesUi([{ filename: "src/server.ts" }, { filename: "README.md" }]),
    ).toBe(false);
  });
});

describe("previewTask", () => {
  const get = getter({
    "/pulls/7": {
      title: "Add button",
      html_url: "https://github.com/o/r/pull/7",
      base: { ref: "main" },
    },
    "/pulls/7/files?per_page=100&page=1": [
      { filename: "src/Button.tsx", status: "modified" },
    ],
  });
  const args = {
    get,
    installationId: 1,
    owner: "o",
    repo: "r",
    number: 7,
    sha: "abcdef1234567",
    branch: "feat/x",
    taskId: "tsk_1",
  };

  it("starts the app locally and says nothing is exposed", async () => {
    const task = await previewTask({
      ...args,
      setting: {
        start: { command: "bun dev", port: 3000, env: { MODE: "dev" } },
      },
    });
    expect(task.kind).toBe("qa");
    expect(task.baseRef).toBe("abcdef1234567");
    expect(task.instructions).toContain("`bun dev`");
    expect(task.instructions).toContain("localhost:3000");
    expect(task.instructions).toContain("MODE=dev");
    expect(task.instructions).toContain("src/Button.tsx");
    expect(task.source.context).toMatchObject({
      preview: 1,
      previewTaskId: "tsk_1",
    });
    expect(task.source.context).not.toHaveProperty("previewUrl");
  });

  it("opens the repository's own preview when there is one", async () => {
    const task = await previewTask({
      ...args,
      setting: { url: { check: "preview" } },
      url: "https://p.test/7",
    });
    expect(task.instructions).toContain("https://p.test/7");
    expect(task.instructions).not.toContain("Start the app");
    expect(task.source.context?.previewUrl).toBe("https://p.test/7");
  });
});

describe("the preview in the status comment", () => {
  const report = {
    summary: "Looked at the button.",
    steps: [
      { step: "Button", result: "pass" as const, screenshot: "1-button.png" },
    ],
    needs: [],
    learned: [],
  };

  it("shows the link and screenshots", () => {
    const text = previewSection({
      report,
      screenshots: [png("1-button.png"), png("2-extra.png")],
      url: "https://p.test/7",
    });
    expect(text).toContain("[Open the preview](https://p.test/7)");
    expect(text).toContain("![Button](https://cdn.example/1-button.png)");
    expect(text).toContain("![2-extra.png](https://cdn.example/2-extra.png)");
  });

  it("has no link for a run-local preview", () => {
    const text = previewSection({ report, screenshots: [png("1-button.png")] });
    expect(text).not.toContain("Open the preview");
    expect(text).not.toContain("localhost");
  });

  it("replaces an earlier block instead of stacking", () => {
    const status = "<!-- kado:status -->\nOpened PR #7.";
    const first = withPreview(
      status,
      previewSection({ report, screenshots: [png("a.png")] }),
    );
    const second = withPreview(
      first,
      previewSection({ report, screenshots: [png("b.png")] }),
    );
    expect(second.startsWith(status)).toBe(true);
    expect(second).toContain("b.png");
    expect(second).not.toContain("a.png");
    expect(second.match(/kado:preview -->/g)?.length).toBe(2);
  });
});
