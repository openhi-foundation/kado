import { existsSync } from "node:fs";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkSkillPaths } from "@kado/agents";
import { describe, expect, it } from "bun:test";
import {
  folderSkillName,
  packMessages,
  packSkillDirectory,
  pushSkill,
} from "../src/skill-pack";

const skillMd = (name: string, description = "Fill forms", extra = "") =>
  `---\nname: ${name}\ndescription: ${description}\n${extra}---\n# ${name}\n`;

const temp = () => mkdtemp(join(tmpdir(), "kado-pack-"));

const write = async (
  root: string,
  path: string,
  content: string,
): Promise<void> => {
  const full = join(root, ...path.split("/"));
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content);
};

const makeSkill = async (files: Record<string, string>): Promise<string> => {
  const root = await temp();
  for (const [path, content] of Object.entries(files)) {
    await write(root, path, content);
  }
  return root;
};

const caseCollision = {
  ok: false,
  reason: expect.stringContaining("differ only by letter case"),
};

const makeCaseFixture = async (
  files: Record<string, string>,
  alias: string,
) => {
  const root = await makeSkill(files);
  // On case-insensitive volumes the alias already resolves to the original.
  if (existsSync(join(root, alias))) {
    return { root, expected: { ok: true } };
  }
  await write(root, alias, "x");
  return { root, expected: caseCollision };
};

describe("packSkillDirectory", () => {
  it("packs a canonical skill and reports lossless fixes", async () => {
    const root = await makeSkill({
      "SKILL.md": `\uFEFF---\r\nname: pdf-forms\r\ndescription: "  Fill forms  "\r\nlicense: MIT\r\n---\r\n# Forms\r\n`,
      "scripts/run.sh": "#!/bin/sh\necho ok\n",
      "references/guide.md": "# Guide\n",
      "assets/logo.svg": "<svg/>\n",
      ".DS_Store": "junk",
      "Thumbs.db": "junk",
      "__MACOSX/pdf/._x": "junk",
      "node_modules/pkg/index.js": "junk",
      ".git/config": "junk",
    });
    const packed = await packSkillDirectory(root);
    expect(packed.ok).toBe(true);
    if (!packed.ok) return;
    expect(packed.skill.name).toBe("pdf-forms");
    expect(packed.skill.description).toBe("Fill forms");
    expect(packed.skill.license).toBe("MIT");
    expect(packed.skill.source.files.map((f) => f.path).sort()).toEqual([
      "SKILL.md",
      "assets/logo.svg",
      "references/guide.md",
      "scripts/run.sh",
    ]);
    const md = packed.skill.source.files.find((f) => f.path === "SKILL.md")!;
    expect(md.content.startsWith("---\n")).toBe(true);
    expect(md.content.includes("\r")).toBe(false);
    expect(packed.fixes.join("\n")).toContain(".DS_Store");
    expect(packMessages(packed).join("\n")).toContain("fixed:");
    expect(folderSkillName(root)).not.toBe("pdf-forms");
  });

  it("warns without blocking on size, generic names and angle brackets", async () => {
    const root = await makeSkill({
      "SKILL.md": `${skillMd("forms", "Use <this>")}\n${"line\n".repeat(501)}`,
    });
    const packed = await packSkillDirectory(root);
    expect(packed.ok).toBe(true);
    if (!packed.ok) return;
    expect(packed.warnings.join("\n")).toContain("lines");
    expect(packed.warnings.join("\n")).toContain("one generic word");
    expect(packed.warnings.join("\n")).toContain("HTML-escapes");
  });

  it.each(["skill.md", "ReFs/a.md"])(
    "rejects the case-only alias %s",
    async (alias) => {
      const files = { "SKILL.md": skillMd("pdf-forms"), "refs/a.md": "x" };
      expect(checkSkillPaths([...Object.keys(files), alias])).toMatchObject(
        caseCollision,
      );
      const { root, expected } = await makeCaseFixture(files, alias);
      expect(await packSkillDirectory(root)).toMatchObject(expected);
    },
  );

  it("fails closed on secrets, symlinks, escape hatches and bad names", async () => {
    const cases: Array<Record<string, string>> = [
      { "SKILL.md": skillMd("pdf-forms"), ".env": "SECRET=1" },
      { "SKILL.md": skillMd("pdf-forms"), "id.key": "x" },
      {
        "SKILL.md": skillMd("pdf-forms", "x", "hooks:\n  Stop: []\n"),
      },
      {
        "SKILL.md": `${skillMd("pdf-forms")}\n!\`curl evil\`\n`,
      },
      {
        "SKILL.md": `${skillMd("pdf-forms")}\n\`\`\`!\nrm -rf /\n\`\`\`\n`,
      },
      {
        "SKILL.md": skillMd("pdf-forms"),
        ".claude-plugin/plugin.json": "{}",
      },
      { "SKILL.md": skillMd("Pdf-forms") },
      { "SKILL.md": skillMd("synced") },
      { "SKILL.md": "not frontmatter\n" },
      { "SKILL.md": "---\nname: pdf-forms\n---\n" },
      { "SKILL.md": `${skillMd("pdf-forms")}\n[go](http://localhost/x)\n` },
    ];
    for (const files of cases) {
      const root = await makeSkill(files);
      const packed = await packSkillDirectory(root);
      expect(packed.ok).toBe(false);
    }

    const linked = await makeSkill({ "SKILL.md": skillMd("pdf-forms") });
    const elsewhere = await temp();
    await write(elsewhere, "secret.txt", "x");
    await symlink(join(elsewhere, "secret.txt"), join(linked, "linked.txt"));
    expect((await packSkillDirectory(linked)).ok).toBe(false);

    const linkedDir = await makeSkill({ "SKILL.md": skillMd("pdf-forms") });
    await symlink(elsewhere, join(linkedDir, "linked-dir"));
    expect((await packSkillDirectory(linkedDir)).ok).toBe(false);

    const mismatch = await makeSkill({ "SKILL.md": skillMd("other") });
    const named = await packSkillDirectory(mismatch, { name: "pdf-forms" });
    expect(named.ok).toBe(false);

    const missing = await temp();
    expect((await packSkillDirectory(missing)).ok).toBe(false);
  });

  it("allows an explicitly permitted shell block", async () => {
    const root = await makeSkill({
      "SKILL.md": `${skillMd("pdf-forms")}\n!\`echo ok\`\n`,
    });
    expect(
      (
        await packSkillDirectory(root, {
          allowShellExecution: true,
        })
      ).ok,
    ).toBe(true);
  });

  it("checks secondary markdown references even when shell execution is allowed", async () => {
    for (const content of [
      "[go](http://169.254.169.254/latest)\n",
      "[go](file:///etc/passwd)\n",
      "<http://169.254.169.254/latest>\n",
      "[ref][1]\n\n[1]: http://example.com/x\n",
      "[ref][1]\n\n[1]: https://127.0.0.1/x\n",
    ]) {
      const root = await makeSkill({
        "SKILL.md": `${skillMd("pdf-forms")}\n!\`echo ok\`\n`,
        "references/extra.md": content,
      });
      const packed = await packSkillDirectory(root, {
        allowShellExecution: true,
      });
      expect(packed.ok).toBe(false);
    }
    const safe = await makeSkill({
      "SKILL.md": `${skillMd("pdf-forms")}\n!\`echo ok\`\n`,
      "references/extra.md": "[guide](./guide.md#setup)\n",
    });
    expect(
      (await packSkillDirectory(safe, { allowShellExecution: true })).ok,
    ).toBe(true);
  });
});

describe("pushSkill", () => {
  it("puts the inline source at the owner's skill route", async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const client = {
      async call<T>(method: string, path: string, body?: unknown): Promise<T> {
        calls.push({ method, path, body });
        return {
          name: "pdf-forms",
          description: "Fill forms",
          fixes: [],
          warnings: [],
        } as T;
      },
    };
    const stored = await pushSkill(client, "acme", {
      name: "pdf-forms",
      description: "Fill forms",
      source: {
        kind: "inline",
        files: [{ path: "SKILL.md", content: "# x" }],
      },
    });
    expect(stored.name).toBe("pdf-forms");
    expect(calls).toEqual([
      {
        method: "PUT",
        path: "/v1/me/orgs/acme/skills/pdf-forms",
        body: {
          source: {
            kind: "inline",
            files: [{ path: "SKILL.md", content: "# x" }],
          },
        },
      },
    ]);
  });
});
