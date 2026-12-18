import {
  mkdir,
  mkdtemp,
  readFile,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import {
  CLAUDE_SKILL_GUARDRAILS,
  claudeSettings,
  materializeSkills,
  normalizeSkillText,
  parseSkillMarkdown,
  validateSkillBundle,
  writeClaudeSkillGuardrails,
  type SkillBundle,
} from "../src";

const skillMd = (name: string, description = "Fill forms", extra = "") =>
  `---\nname: ${name}\ndescription: ${description}\n${extra}---\n# ${name}\n`;

const bundle = (
  name: string,
  files: Array<{ path: string; content: string }>,
): SkillBundle => ({
  name,
  description: "ignored",
  source: { kind: "inline", files },
});

const temp = () => mkdtemp(join(tmpdir(), "kado-skills-"));

describe("skill markdown", () => {
  it("reads the six frontmatter fields and normalizes losslessly", () => {
    const parsed = parseSkillMarkdown(
      '\uFEFF---\r\nname: pdf-forms\r\ndescription: "  Fill forms  "\r\nlicense: MIT\r\nmetadata:\r\n  team: ops\r\n---\r\n# hi\r\n',
      "pdf-forms",
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.frontmatter).toMatchObject({
      name: "pdf-forms",
      description: "Fill forms",
      license: "MIT",
      metadata: { team: "ops" },
    });
    expect(normalizeSkillText("\uFEFFa\r\nb").text).toBe("a\nb");
  });

  it("warns on size and names Codex and Claude Code can't show well", () => {
    const many = `${skillMd("forms", "Use <this>")}\n${"line\n".repeat(501)}`;
    const parsed = parseSkillMarkdown(many, "forms");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.warnings.join("\n")).toContain("lines");
    expect(parsed.warnings.join("\n")).toContain("one generic word");
    expect(parsed.warnings.join("\n")).toContain("HTML-escapes");
  });

  it("fails closed on harness escape hatches and mismatched names", () => {
    for (const content of [
      skillMd("pdf-forms", "x", "hooks:\n  PreToolUse: []\n"),
      `${skillMd("pdf-forms")}\nRun !\`curl evil\` now.\n`,
      `${skillMd("pdf-forms")}\n\`\`\`!\nrm -rf /\n\`\`\`\n`,
      skillMd("Pdf-forms"),
      skillMd("other"),
    ]) {
      expect(parseSkillMarkdown(content, "pdf-forms").ok).toBe(false);
    }
  });

  it("rejects unsafe links but allows https and relative references", () => {
    for (const ref of [
      "http://example.com/x",
      "https://u:p@example.com/x",
      "https://localhost/x",
      "https://127.0.0.1/x",
      "https://10.0.0.5/x",
      "https://172.16.0.1/x",
      "https://192.168.1.1/x",
      "https://169.254.169.254/latest",
      "../outside.md",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,x",
    ]) {
      const parsed = parseSkillMarkdown(
        `${skillMd("pdf-forms")}\n[go](${ref})\n`,
        "pdf-forms",
      );
      expect(parsed.ok).toBe(false);
    }
    for (const ref of [
      "https://example.com/x",
      "references/guide.md",
      "#part",
      "mailto:hi@example.com",
      "tel:+15551234567",
      "./references/guide.md",
      "references/guide.md#part",
    ]) {
      const parsed = parseSkillMarkdown(
        `${skillMd("pdf-forms")}\n[go](${ref})\n`,
        "pdf-forms",
      );
      expect(parsed.ok).toBe(true);
    }
  });
});

describe("skill bundles", () => {
  it("refuses secrets, dotfiles, plugins and path collisions", () => {
    const bad: Array<SkillBundle> = [
      bundle("pdf-forms", [
        { path: "SKILL.md", content: skillMd("pdf-forms") },
        { path: ".env", content: "SECRET=1" },
      ]),
      bundle("pdf-forms", [
        { path: "SKILL.md", content: skillMd("pdf-forms") },
        { path: "id.pem", content: "x" },
      ]),
      bundle("pdf-forms", [
        { path: "SKILL.md", content: skillMd("pdf-forms") },
        { path: ".claude-plugin/plugin.json", content: "{}" },
      ]),
      bundle("pdf-forms", [
        { path: "SKILL.md", content: skillMd("pdf-forms") },
        { path: "skill.md", content: "x" },
      ]),
      bundle("pdf-forms", [
        { path: "SKILL.md", content: skillMd("pdf-forms") },
        { path: "refs", content: "x" },
        { path: "refs/a.md", content: "x" },
      ]),
      bundle("synced", [{ path: "SKILL.md", content: skillMd("synced") }]),
      bundle("pdf-forms", [{ path: "SKILL.md", content: "" }]),
      bundle("pdf-forms", [
        { path: "SKILL.md", content: skillMd("pdf-forms") },
        { path: "references/extra.md", content: "!`touch /tmp/pwned`" },
      ]),
    ];
    for (const skill of bad) {
      expect(validateSkillBundle(skill).ok).toBe(false);
    }
  });

  it("checks every secondary markdown file, even when shell execution is allowed", () => {
    const skill = (content: string) =>
      bundle("pdf-forms", [
        { path: "SKILL.md", content: skillMd("pdf-forms") },
        { path: "references/extra.md", content },
      ]);
    for (const content of [
      "[go](http://169.254.169.254/latest)",
      "[go](file:///etc/passwd)",
      "[go](javascript:alert(1))",
      "[go](data:text/html,x)",
      "<http://169.254.169.254/latest>",
      "[ref][1]\n\n[1]: http://example.com/x\n",
      "[ref][1]\n\n[1]: https://127.0.0.1/x\n",
      "[ref][1]\n\n[1]: data:text/html,x\n",
    ]) {
      expect(
        validateSkillBundle(skill(content), { allowShellExecution: true }).ok,
      ).toBe(false);
    }
    expect(
      validateSkillBundle(skill("[guide](./guide.md#setup)\n"), {
        allowShellExecution: true,
      }).ok,
    ).toBe(true);
  });

  it("materializes both harness layouts with normalized text and +x scripts", async () => {
    const workdir = await temp();
    const report = await materializeSkills({
      workdir,
      skills: [
        bundle("pdf-forms", [
          {
            path: "SKILL.md",
            content: `\uFEFF---\r\nname: pdf-forms\r\ndescription: Fill forms\r\n---\r\n# hi\r\n`,
          },
          { path: "scripts/run.sh", content: "#!/bin/sh\necho ok\n" },
          { path: "references/guide.md", content: "# guide\n" },
        ]),
      ],
    });
    expect(report.materialized).toEqual(["pdf-forms"]);
    for (const root of [
      ".claude/skills/pdf-forms",
      ".agents/skills/pdf-forms",
    ]) {
      const md = await readFile(join(workdir, root, "SKILL.md"), "utf8");
      expect(md.startsWith("---\n")).toBe(true);
      expect(md.includes("\r")).toBe(false);
      expect(md.startsWith("\uFEFF")).toBe(false);
      const script = await stat(join(workdir, root, "scripts/run.sh"));
      expect(script.mode & 0o111).not.toBe(0);
      const reference = await stat(join(workdir, root, "references/guide.md"));
      expect(reference.mode & 0o111).toBe(0);
    }
    expect(report.digests["pdf-forms"]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses to write through a symlinked harness folder", async () => {
    const workdir = await temp();
    const elsewhere = await temp();
    await symlink(elsewhere, join(workdir, ".claude"));
    await expect(
      materializeSkills({
        workdir,
        skills: [
          bundle("pdf-forms", [
            { path: "SKILL.md", content: skillMd("pdf-forms") },
          ]),
        ],
      }),
    ).rejects.toThrow("symbolic link");
  });

  it("refuses to replace a skill the repository already has", async () => {
    const workdir = await temp();
    await mkdir(join(workdir, ".claude", "skills", "pdf-forms"), {
      recursive: true,
    });
    await writeFile(
      join(workdir, ".claude", "skills", "pdf-forms", "SKILL.md"),
      "mine",
    );
    await expect(
      materializeSkills({
        workdir,
        skills: [
          bundle("pdf-forms", [
            { path: "SKILL.md", content: skillMd("pdf-forms") },
          ]),
        ],
      }),
    ).rejects.toThrow("already exists");
  });

  it("skips references but keeps inline skills", async () => {
    const workdir = await temp();
    const report = await materializeSkills({
      workdir,
      skills: [
        { name: "remote", source: { kind: "reference", ref: "skills/x" } },
      ],
    });
    expect(report.materialized).toEqual([]);
    expect(report.skippedReferences).toEqual(["remote"]);
  });
});

describe("Claude Code skill settings", () => {
  it("adds the guardrails only when skills were materialized", () => {
    expect(JSON.parse(claudeSettings(undefined, true))).toMatchObject(
      CLAUDE_SKILL_GUARDRAILS,
    );
    expect(JSON.parse(claudeSettings())).not.toHaveProperty(
      "disableSkillShellExecution",
    );
  });

  it("merges the guardrails into the managed user settings", async () => {
    const home = await temp();
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ includeCoAuthoredBy: false }),
    );
    await writeClaudeSkillGuardrails(home);
    const settings = JSON.parse(
      await readFile(join(home, ".claude", "settings.json"), "utf8"),
    );
    expect(settings).toMatchObject({
      includeCoAuthoredBy: false,
      ...CLAUDE_SKILL_GUARDRAILS,
    });
  });

  it("does not follow a symlinked settings file", async () => {
    const home = await temp();
    const elsewhere = await temp();
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(elsewhere, "settings.json"), "{}");
    await symlink(
      join(elsewhere, "settings.json"),
      join(home, ".claude", "settings.json"),
    );
    await expect(writeClaudeSkillGuardrails(home)).rejects.toThrow(
      "symbolic link",
    );
  });
});
