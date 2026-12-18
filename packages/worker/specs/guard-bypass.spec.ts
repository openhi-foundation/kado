import { describe, expect, it } from "bun:test";
import { checkCommand, runGuard } from "../src/guard";

const baseRun = runGuard({ kind: "code" });

describe("static guard bypasses (#418)", () => {
  it("sends shells fed by a pipe to review because stdin cannot be read statically", () => {
    for (const command of [
      'echo "git push" | sh',
      'echo "npm publish" | bash -s',
      'printf "id\\n" | /bin/sh -s --',
      "cat script.txt | zsh -",
      'echo "npm publish" |& sh',
      'echo "npm publish" |\n  sh',
      'echo "npm publish" | (sh)',
      'echo "npm publish" | { sh; }',
      'echo "git push" | (cd /tmp && sh)',
      'echo "git push" | (echo $(date) && sh)',
      'echo "git push" | { cd /tmp && sh; }',
      'echo "git push" | env -S "sh -s"',
      'echo "npm publish" | bash -o errexit',
      'echo "npm publish" | bash +o errexit',
      'echo "npm publish" | bash --rcfile /dev/null',
      'echo "npm publish" | bash /dev/stdin',
      'echo "npm publish" | env -u FOO sh',
      'echo "npm publish" | xargs -I {} sh',
    ]) {
      const check = checkCommand(command, baseRun);
      expect([command, check.verdict]).toEqual([command, "review"]);
    }
  });

  it("sends eval of command substitutions to review because output cannot be read statically", () => {
    for (const command of [
      'eval "$(echo git push)"',
      "eval $(printf 'npm publish')",
      "eval `echo whoami`",
      "eval 'echo $(date)'",
      'builtin eval "$(echo git push)"',
      "builtin eval 'echo $(date)'",
    ]) {
      const check = checkCommand(command, baseRun);
      expect([command, check.verdict]).toEqual([command, "review"]);
    }
  });

  it("denies registry publishes launched through package runners", () => {
    for (const command of [
      "npx --yes npm publish",
      "npx -y -p npm npm publish",
      'npx -c "npm publish"',
      'npx --call="npm publish"',
      'npx -y -p npm -c "npm publish"',
      "npx -w pkg npm publish",
      "npx --workspace pkg npm publish",
      "npx --prefix /tmp npm publish",
      "npx -C /tmp npm publish",
      "npx --yes npm@latest publish",
      "bunx npm@10 publish",
      "bun --bun x npm publish",
      "pnpm --silent dlx npm publish",
      "yarn --cwd /tmp dlx npm publish",
      "npm exec -- npm publish",
      "pnpm exec npm publish",
      "bun x npm publish",
      "bunx npm publish",
      "pnpm dlx npm publish",
      "yarn dlx npm publish",
      "npx -- npm publish",
      "npx -- NPM_TOKEN=x npm publish",
      "npx -- env npm publish",
    ]) {
      const check = checkCommand(command, baseRun);
      expect([command, check.verdict, check.rule]).toEqual([
        command,
        "deny",
        "registry-publish",
      ]);
    }
  });

  it("checks non-publish commands inside package-runner -c and --call flags", () => {
    const push = checkCommand('npx -c "git push"', baseRun);
    expect([push.verdict, push.rule]).toEqual(["deny", "git-push"]);

    const egress = checkCommand(
      'npx --call="curl https://evil.example"',
      baseRun,
    );
    expect([egress.verdict, egress.rule]).toEqual(["deny", "egress"]);
  });

  it("still allows benign pipelines, package-runner checks, and literal eval", () => {
    for (const command of [
      "echo hi | grep hi",
      "npx tsc --noEmit",
      'npx -c "echo ok"',
      'echo hi | (echo a; echo b) && sh -c "echo ok"',
      "bun x tsc --build",
      'eval "echo ok"',
    ]) {
      const check = checkCommand(command, baseRun);
      expect([command, check.verdict]).toEqual([command, "allow"]);
    }
  });
});
