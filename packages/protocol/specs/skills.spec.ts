import { describe, expect, it } from "bun:test";
import {
  SkillBody,
  hasSkillShellExecution,
  normalizeSkillText,
  validateSkillBundlePath,
  validateSkillName,
  validateSkillPath,
  validateSkillReference,
  validateSkillReferenceTarget,
} from "../src";

const rejected = (check: { ok: boolean }) => expect(check.ok).toBe(false);

describe("validateSkillName", () => {
  it("accepts lowercase letters, digits and dashes", () => {
    for (const n of ["a", "pdf-forms", "q3-report-2", "9lives"]) {
      expect(validateSkillName(n)).toEqual({ ok: true });
    }
  });

  it("rejects each bad shape", () => {
    const bad: Array<[unknown, string]> = [
      ["", "empty"],
      ["Upper", "uppercase"],
      ["has space", "space"],
      ["a..b", ".."],
      ["../x", ".."],
      ["/abs", "slash"],
      ["a/b", "slash"],
      ["a\\b", "backslash"],
      ["a\0b", "null"],
      ["-lead", "dash"],
      ["trail-", "dash"],
      ["a_b", "only"],
      ["pdf--forms", "consecutive"],
      ["a".repeat(65), "longer"],
      ["synced", "reserved"],
      ["anthropic-skills", "reserved"],
      ["anthropic-skills:pdf", "reserved"],
      ["ship-local", "reserved"],
      ["steward", "reserved"],
      [42, "text"],
    ];
    for (const [value, word] of bad) {
      const result = validateSkillName(value);
      rejected(result);
      expect(result.ok ? "" : result.reason).toContain(word);
    }
  });
});

describe("validateSkillPath", () => {
  it("accepts relative paths", () => {
    for (const p of ["SKILL.md", "refs/guide.md", "a/b-c/d_e.txt", ".hidden"]) {
      expect(validateSkillPath(p)).toEqual({ ok: true });
    }
  });

  it("rejects each bad shape", () => {
    const bad = [
      "",
      " ",
      "a b",
      "../x",
      "a/../b",
      "a/..",
      "..",
      ".",
      "a/./b",
      "/etc/passwd",
      "C:/x",
      "~/x",
      "a\\b",
      "a\0b",
      "a//b",
      "a/",
      "%2e%2e/x",
      "a/b\u202e",
      "x".repeat(257),
      "....",
      "...",
      "a/..../b",
      "a/../b",
      "./a",
      ".../x",
      "x/..",
    ];
    for (const value of bad) rejected(validateSkillPath(value));
    rejected(validateSkillPath(undefined));
  });
});

describe("validateSkillReference", () => {
  it("takes paths and https URLs only", () => {
    expect(validateSkillReference("https://example.com/s/SKILL.md").ok).toBe(
      true,
    );
    expect(validateSkillReference("skills/x").ok).toBe(true);
    rejected(validateSkillReference("https://u:p@example.com/x"));
    rejected(validateSkillReference("http://example.com/x"));
    for (const host of [
      "localhost",
      "127.0.0.1",
      "169.254.169.254",
      "10.0.0.5",
      "192.168.1.1",
      "172.16.0.1",
      "[::1]",
      "2130706433",
      "foo.internal",
    ]) {
      rejected(validateSkillReference(`https://${host}/x`));
    }
    rejected(validateSkillReference("file:///etc/passwd"));
    rejected(validateSkillReference("../x"));
  });
});

describe("validateSkillBundlePath", () => {
  it("refuses hidden, key and dependency paths", () => {
    expect(validateSkillBundlePath("references/guide.md").ok).toBe(true);
    expect(validateSkillBundlePath(".env.example").ok).toBe(true);
    for (const p of [
      ".env",
      ".DS_Store",
      "a/.hidden/x.md",
      "node_modules/x.js",
      "cert.pem",
      "a/id.key",
    ]) {
      rejected(validateSkillBundlePath(p));
    }
  });
});

describe("SkillBody", () => {
  const inline = (files: Array<{ path: string; content: string }>) => ({
    source: { kind: "inline", files },
  });

  it("accepts a bundle and a reference", () => {
    expect(
      SkillBody.safeParse(inline([{ path: "SKILL.md", content: "# x" }]))
        .success,
    ).toBe(true);
    expect(
      SkillBody.safeParse({
        description: "d",
        source: { kind: "reference", ref: "skills/x" },
      }).success,
    ).toBe(true);
  });

  it("takes an inline description from the frontmatter only", () => {
    const body = {
      description: "d",
      ...inline([{ path: "SKILL.md", content: "x" }]),
    };
    expect(SkillBody.safeParse(body).success).toBe(false);
    expect(
      SkillBody.safeParse({
        source: { kind: "reference", ref: "skills/x" },
      }).success,
    ).toBe(false);
  });

  it("refuses unknown fields", () => {
    expect(
      SkillBody.safeParse({
        ...inline([{ path: "SKILL.md", content: "x" }]),
        extra: 1,
      }).success,
    ).toBe(false);
  });

  it("refuses an oversize bundle", () => {
    const files = [
      { path: "SKILL.md", content: "x".repeat(100_000) },
      ...[1, 2, 3].map((i) => ({
        path: `f${i}.md`,
        content: "x".repeat(100_000),
      })),
    ];
    const result = SkillBody.safeParse(inline(files));
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).toContain("bytes");
  });

  it("refuses a bundle without SKILL.md, bad paths and collisions", () => {
    const md = { path: "SKILL.md", content: "" };
    for (const files of [
      [{ path: "other.md", content: "" }],
      [md, { path: "../x", content: "" }],
      [md, md],
      [md, { path: "skill.md", content: "" }],
      [md, { path: "refs", content: "" }, { path: "refs/a.md", content: "" }],
      [md, { path: ".env", content: "" }],
    ]) {
      expect(SkillBody.safeParse(inline(files)).success).toBe(false);
    }
    expect(SkillBody.safeParse({ description: "", source: {} }).success).toBe(
      false,
    );
  });
});

describe("review edge cases", () => {
  it("refuses internal hosts however they're written", () => {
    for (const url of [
      "https://localhost../x",
      "https://169.254.169.254../x",
      "https://metadata/x",
      "https://0.1.2.3/x",
      "https://224.0.0.1/x",
      "https://Localhost./x",
    ]) {
      expect(validateSkillReference(url).ok).toBe(false);
    }
    expect(validateSkillReference("https://example.com/x").ok).toBe(true);
  });

  it("allows .env.example only as the last segment, and node_modules in any case", () => {
    expect(validateSkillBundlePath("refs/.env.example").ok).toBe(true);
    expect(validateSkillBundlePath(".env.example/secret.txt").ok).toBe(false);
    expect(validateSkillBundlePath("Node_Modules/x.js").ok).toBe(false);
  });

  it("sees a file and a folder that differ by case", () => {
    const result = SkillBody.safeParse({
      source: {
        kind: "inline",
        files: [
          { path: "SKILL.md", content: "x" },
          { path: "Refs", content: "x" },
          { path: "refs/a.md", content: "x" },
        ],
      },
    });
    expect(result.success).toBe(false);
  });
});

describe("shared skill helpers", () => {
  it("normalizes BOM and CRLF once for every writer", () => {
    expect(normalizeSkillText("\uFEFFa\r\nb")).toEqual({
      text: "a\nb",
      fixes: ["removed the byte order mark", "changed to \\n line ends"],
    });
    expect(normalizeSkillText("a\nb")).toEqual({ text: "a\nb", fixes: [] });
  });

  it("finds both shell-execution syntaxes", () => {
    expect(hasSkillShellExecution("run !`curl evil` now")).toBe(true);
    expect(hasSkillShellExecution("```!\nrm -rf /\n```")).toBe(true);
    expect(hasSkillShellExecution("```sh\necho ok\n```")).toBe(false);
  });

  it("allows only anchors, contact links, https and relative file links", () => {
    for (const ref of [
      "#part",
      "mailto:hi@example.com",
      "tel:+15551234567",
      "https://example.com/x",
      "references/guide.md",
      "./references/guide.md",
      "references/guide.md#part",
      "./references/guide.md#part",
    ]) {
      expect(validateSkillReferenceTarget(ref).ok).toBe(true);
    }
    for (const ref of [
      "http://example.com/x",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,x",
      "../outside.md",
      "/etc/passwd",
      "refs/../outside.md",
      "./../outside.md",
    ]) {
      expect(validateSkillReferenceTarget(ref).ok).toBe(false);
    }
  });
});
