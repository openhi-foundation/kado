import { setDecoyKey } from "@kado/protocol";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

beforeAll(() => setDecoyKey("test-decoy-key-".padEnd(40, "k")));
afterAll(() => setDecoyKey(undefined));
import {
  OutboundHeld,
  scanGitHub,
  setOutboundGate,
  withRunSecrets,
} from "../src/guard/outbound";

// Built at run time, so nothing here looks like a credential to a scanner.
const TOKEN = `ghp_${"aB3dE5gH7j".repeat(4)}`;
const JWT = `eyJ${"aB3dE5gH7j".repeat(2)}.eyJ${"aB3dE5gH7j".repeat(3)}.${"aB3dE5gH7j".repeat(3)}`;

afterEach(() => {
  setOutboundGate(undefined);
});

/** What the publish was held for, or undefined when it went through. */
const heldWhere = (method: string, path: string, body: unknown) => {
  try {
    scanGitHub(method, path, body);
    return undefined;
  } catch (error) {
    if (error instanceof OutboundHeld) return error.where;
    throw error;
  }
};

describe("the outbound scan on a publish", () => {
  it("holds a browser build's QA password in a file, a message or a PR", async () => {
    setOutboundGate({ held: async () => undefined });
    const password = "hunter2-staging-pw";
    const file = {
      path: "docs/notes.md",
      encoding: "utf-8",
      content: `login: ${password}`,
    };
    const scans = () => [
      heldWhere("PUT", "/repos/acme/app/contents/docs/notes.md", {
        content: Buffer.from(file.content).toString("base64"),
        message: "notes",
      }),
      heldWhere("POST", "/repos/acme/app/git/commits", {
        message: `notes ${password}`,
        tree: "a",
        parents: [],
      }),
    ];
    expect(scans()).toEqual([undefined, undefined]);
    await withRunSecrets([password], async () => {
      expect(scans()).toEqual(["docs/notes.md", "the commit message"]);
      const pr = scanGitHub("POST", "/repos/acme/app/pulls", {
        title: "t",
        body: `pw ${password}`,
      });
      expect(pr.kind).toBe("held");
    });
  });

  it("holds a token in the commit message", () => {
    setOutboundGate({ held: async () => undefined });
    expect(
      heldWhere("POST", "/repos/acme/app/git/commits", {
        message: `Fix the build\n\nkey: ${TOKEN}`,
        tree: "abc",
        parents: ["def"],
      }),
    ).toBe("the commit message");
    expect(
      heldWhere("POST", "/repos/acme/app/git/commits", {
        message: "Fix the build\n\nRefs #12",
        tree: "abc",
        parents: ["def"],
      }),
    ).toBeUndefined();
  });

  it("holds a token in a branch name, new or moved", () => {
    setOutboundGate({ held: async () => undefined });
    expect(
      heldWhere("POST", "/repos/acme/app/git/refs", {
        ref: `refs/heads/fix/${TOKEN}`,
        sha: "abc",
      }),
    ).toBe("the branch name");
    expect(
      heldWhere("PATCH", `/repos/acme/app/git/refs/heads/fix/${TOKEN}`, {
        sha: "abc",
        force: true,
      }),
    ).toBe("the branch name");
    expect(
      heldWhere("POST", "/repos/acme/app/git/refs", {
        ref: "refs/heads/fix/the-button-att_1",
        sha: "abc",
      }),
    ).toBeUndefined();
  });

  it("holds a token in a file path, deleted files too", () => {
    setOutboundGate({ held: async () => undefined });
    expect(
      heldWhere("POST", "/repos/acme/app/git/trees", {
        base_tree: "abc",
        tree: [
          {
            path: `notes/${TOKEN}.md`,
            mode: "100644",
            type: "blob",
            sha: null,
          },
        ],
      }),
    ).toBe("a file path");
    expect(
      heldWhere(
        "PUT",
        `/repos/acme/app/contents/${encodeURIComponent(`x-${TOKEN}.txt`)}`,
        { content: Buffer.from("hello").toString("base64") },
      ),
    ).toBe("a file path");
  });

  it("leaves a JWT in a test fixture, and holds it elsewhere", () => {
    setOutboundGate({ held: async () => undefined });
    const tree = (path: string) => ({
      base_tree: "abc",
      tree: [{ path, mode: "100644", type: "blob", content: `t = "${JWT}"` }],
    });
    expect(
      heldWhere(
        "POST",
        "/repos/acme/app/git/trees",
        tree("specs/auth.spec.ts"),
      ),
    ).toBeUndefined();
    expect(
      heldWhere(
        "POST",
        "/repos/acme/app/git/trees",
        tree("src/fixtures/a.json"),
      ),
    ).toBeUndefined();
    expect(
      heldWhere("POST", "/repos/acme/app/git/trees", tree("src/auth.ts")),
    ).toBe("src/auth.ts");
  });
});
