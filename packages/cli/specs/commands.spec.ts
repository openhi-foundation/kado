import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Command } from "commander";
import { addAuthCommands, addInstallationSelection } from "../src/commands";
import { selectInstallation, writeProfiles } from "../src/profiles";

let home: string;
let repo: string;
let savedHome: string | undefined;
let savedProfile: string | undefined;
let savedCwd: string;
beforeEach(async () => {
  savedHome = process.env.KADO_HOME;
  savedProfile = process.env.KADO_PROFILE;
  savedCwd = process.cwd();
  delete process.env.KADO_PROFILE;
  home = await mkdtemp(join(tmpdir(), "kado-cmd-home-"));
  repo = await mkdtemp(join(tmpdir(), "kado-cmd-repo-"));
  process.env.KADO_HOME = home;
  process.chdir(repo);
  selectInstallation({});
  await writeProfiles({
    default: "cloud",
    profiles: {
      cloud: {
        url: "https://api.kado.openhi.org",
        token: "kus_a.secret",
        login: "alice",
        expiresAt: "2030-01-01T00:00:00.000Z",
      },
    },
  });
});
afterEach(async () => {
  process.chdir(savedCwd);
  if (savedHome === undefined) delete process.env.KADO_HOME;
  else process.env.KADO_HOME = savedHome;
  if (savedProfile !== undefined) process.env.KADO_PROFILE = savedProfile;
  selectInstallation({});
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

const build = () => {
  const program = new Command().exitOverride();
  addInstallationSelection(program);
  addAuthCommands(program);
  program.command("doctor").action(() => {});
  program.command("chat").action(() => {});
  return program;
};

const capture = async (args: Array<string>): Promise<Array<string>> => {
  const lines: Array<string> = [];
  const spy = spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  try {
    await build().parseAsync(args, { from: "user" });
  } finally {
    spy.mockRestore();
  }
  return lines;
};

describe("kado auth status", () => {
  it("lists profiles and notes a pin to an installation you haven't signed in to", async () => {
    await writeFile(
      join(repo, ".kado.json"),
      JSON.stringify({ installation: "https://kado.corp.example" }),
    );
    const lines = await capture(["auth", "status"]);
    expect(lines.some((l) => l.startsWith("cloud (default)"))).toBe(true);
    expect(
      lines.some(
        (l) => l.startsWith("note: ") && l.includes("kado.corp.example"),
      ),
    ).toBe(true);
  });

  it("lists profiles and notes an unknown --profile", async () => {
    const lines = await capture(["auth", "status", "--profile", "nope"]);
    expect(lines.some((l) => l.startsWith("cloud (default)"))).toBe(true);
    expect(
      lines.some(
        (l) => l.startsWith("note: ") && l.includes("no profile nope"),
      ),
    ).toBe(true);
  });
});

describe("a malformed .kado.json", () => {
  beforeEach(async () => {
    await writeFile(join(repo, ".kado.json"), "{ not json");
  });

  it("doesn't break a command that ignores the pin", async () => {
    await expect(capture(["doctor"])).resolves.toEqual([]);
  });

  it("is reported by name on a command that reads the pin", async () => {
    await expect(capture(["chat"])).rejects.toThrow(
      `${join(repo, ".kado.json")} isn't valid JSON`,
    );
  });
});
