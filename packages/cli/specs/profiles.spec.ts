import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { pickOrg } from "../src/chat";
import {
  findPin,
  nameForSignIn,
  parsePin,
  pickProfile,
  readProfiles,
  selectInstallation,
} from "../src/profiles";
import {
  readSession,
  removeSession,
  writeSession,
  type StoredSession,
} from "../src/session";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "kado-profiles-"));
  selectInstallation({});
});
afterEach(async () => {
  selectInstallation({});
  await rm(home, { recursive: true, force: true });
});

const session = (url: string, login = "alice"): StoredSession => ({
  url,
  token: `kus_${login}.secret`,
  login,
  expiresAt: "2030-01-01T00:00:00.000Z",
});
const cloud = "https://api.kado.openhi.org";
const corp = "https://kado.corp.example";

describe("profiles", () => {
  it("keeps one session per installation and makes the first the default", async () => {
    await writeSession(session(cloud), home);
    await writeSession(session(corp, "alice-corp"), home);
    const store = await readProfiles(home);
    expect(store.default).toBe("api.kado.openhi.org");
    expect(Object.keys(store.profiles).sort()).toEqual([
      "api.kado.openhi.org",
      "kado.corp.example",
    ]);
    expect((await readSession(home))?.login).toBe("alice");
  });

  it("signing in again to an installation replaces its session, not another's", async () => {
    await writeSession(session(corp, "one"), home);
    await writeSession(session(corp, "two"), home);
    expect(Object.keys((await readProfiles(home)).profiles)).toHaveLength(1);
    expect((await readSession(home))?.login).toBe("two");
  });

  it("--profile picks one, and a profile that doesn't exist says how to make it", async () => {
    await writeSession(session(cloud), home);
    await writeSession(session(corp, "bob"), home, "work");
    selectInstallation({ profile: "work" });
    expect((await readSession(home))?.login).toBe("bob");
    selectInstallation({ profile: "nope" });
    await expect(readSession(home)).rejects.toThrow(
      "no profile nope (profiles: api.kado.openhi.org, work); sign in with kado login --profile nope --url <installation>",
    );
  });

  it("KADO_PROFILE picks one, below --profile and the pin", async () => {
    await writeSession(session(cloud), home);
    await writeSession(session(corp, "bob"), home, "work");
    const store = await readProfiles(home);
    const env = { KADO_PROFILE: "work" };
    expect(pickProfile(store, {}, env)?.name).toBe("work");
    expect(
      pickProfile(store, { profile: "api.kado.openhi.org" }, env)?.name,
    ).toBe("api.kado.openhi.org");
    expect(pickProfile(store, { url: cloud }, env)?.name).toBe(
      "api.kado.openhi.org",
    );
  });

  it("names a new sign-in by --profile, KADO_PROFILE, the same installation's profile, then its host", async () => {
    await writeSession(session(corp), home, "work");
    const store = await readProfiles(home);
    expect(nameForSignIn(store, cloud, "mine", {})).toBe("mine");
    expect(nameForSignIn(store, cloud, undefined, { KADO_PROFILE: "x" })).toBe(
      "x",
    );
    expect(nameForSignIn(store, `${corp}/`, undefined, {})).toBe("work");
    expect(nameForSignIn(store, cloud, undefined, {})).toBe(
      "api.kado.openhi.org",
    );
  });

  it("signing out drops the profile and moves the default", async () => {
    await writeSession(session(cloud), home);
    await writeSession(session(corp, "bob"), home);
    await removeSession(home);
    const store = await readProfiles(home);
    expect(store.default).toBe("kado.corp.example");
    expect(Object.keys(store.profiles)).toEqual(["kado.corp.example"]);
    await removeSession(home);
    expect(await readSession(home)).toBeUndefined();
  });

  it("ignores legacy session.json", async () => {
    await writeFile(
      join(home, "session.json"),
      JSON.stringify(session(corp, "old")),
    );
    expect(await readProfiles(home)).toEqual({ profiles: {} });
    expect(await readSession(home)).toBeUndefined();
  });

  it("a repo pinned to an installation uses its profile, or says to sign in", async () => {
    await writeSession(session(cloud), home);
    await writeSession(session(corp, "bob"), home);
    selectInstallation({ url: corp });
    expect((await readSession(home))?.login).toBe("bob");
    selectInstallation({ url: "https://other.example.com" });
    await expect(readSession(home)).rejects.toThrow(
      "pinned to https://other.example.com, which you haven't signed in to; run kado login --url https://other.example.com",
    );
  });
});

describe("repo pinning", () => {
  it("reads .kado.json from the repo or a folder below it", async () => {
    await writeFile(
      join(home, ".kado.json"),
      JSON.stringify({ installation: "kado.corp.example/", org: "acme" }),
    );
    const deep = join(home, "packages", "app");
    await mkdir(deep, { recursive: true });
    const pin = await findPin(deep);
    expect(pin?.installation).toBe("https://kado.corp.example");
    expect(pin?.org).toBe("acme");
    expect(pin?.path).toBe(join(home, ".kado.json"));
  });

  it("is absent where there is none", async () => {
    // A temp folder has none of its own; the lookup stops at the root.
    expect(await findPin(join(home, "nothing"))).toBeUndefined();
  });

  it("refuses a file it can't use, naming it", () => {
    expect(() => parsePin("{nope", "/r/.kado.json")).toThrow(
      "/r/.kado.json isn't valid JSON",
    );
    expect(() => parsePin("{}", "/r/.kado.json")).toThrow(
      'names neither an "installation" nor an "org"',
    );
    expect(() => parsePin('{"org": 3}', "/r/.kado.json")).toThrow(
      '"org" should be a non-empty string',
    );
  });

  it("puts the pinned org before KADO_ORG, the git remote and the config, but not --org", async () => {
    const orgs = async () => [
      { id: "acme", name: "Acme", githubOrgs: ["acme-co"] },
      { id: "beta", name: "Beta", githubOrgs: ["beta-inc"] },
    ];
    const base = {
      env: "beta",
      remoteOwner: "beta-inc",
      configured: "beta",
      orgs,
    };
    expect(await pickOrg({ ...base, pinned: "acme" })).toEqual({
      org: "acme",
      source: "the repository's .kado.json",
    });
    expect(await pickOrg({ ...base, pinned: "acme", flag: "beta" })).toEqual({
      org: "beta",
      source: "--org",
    });
  });
});
