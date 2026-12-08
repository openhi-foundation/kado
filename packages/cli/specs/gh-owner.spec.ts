import { describe, expect, it } from "bun:test";
import {
  ghOwner,
  ghRepository,
  remoteOwner,
  remoteRepository,
} from "../src/gh-owner";

describe("which organization a gh command reads", () => {
  it("reads it from -R, a link, an API path or a reference", () => {
    expect(ghOwner(["issue", "view", "12", "-R", "tailspin/toys"])).toBe(
      "tailspin",
    );
    expect(ghOwner(["pr", "view", "--repo=gizmo/gizmos", "9"])).toBe("gizmo");
    expect(
      ghOwner([
        "issue",
        "view",
        "https://github.com/mercuryco/mercury/issues/37",
      ]),
    ).toBe("mercuryco");
    expect(ghOwner(["api", "repos/mercuryco/mercury/issues/37"])).toBe(
      "mercuryco",
    );
    expect(ghOwner(["api", "/orgs/acme/members"])).toBe("acme");
    expect(ghOwner(["issue", "view", "acme/app#7"])).toBe("acme");
  });

  it("leaves it to the repository or the task when the command doesn't say", () => {
    expect(ghOwner(["issue", "view", "12"])).toBeUndefined();
    expect(ghOwner(["run", "view", "123", "--log-failed"])).toBeUndefined();
    expect(ghOwner(["-R"])).toBeUndefined();
  });

  it("reads a git remote's owner", () => {
    expect(remoteOwner("https://github.com/tailspin/toys.git\n")).toBe(
      "tailspin",
    );
    expect(remoteOwner("git@github.com:gizmo/gizmos.git")).toBe("gizmo");
    expect(remoteOwner("/home/kado/repos/tailspin/toys")).toBeUndefined();
  });

  it("names the repository when the command does, so the token covers only it", () => {
    expect(ghRepository(["issue", "view", "12", "-R", "acme/app"])).toBe(
      "acme/app",
    );
    expect(ghRepository(["pr", "view", "--repo=acme/app.js", "9"])).toBe(
      "acme/app.js",
    );
    expect(
      ghRepository(["issue", "view", "https://github.com/acme/app/issues/3"]),
    ).toBe("acme/app");
    expect(
      ghRepository(["api", "repos/acme/app/actions/runs?per_page=5"]),
    ).toBe("acme/app");
    expect(ghRepository(["issue", "view", "acme/app#7"])).toBe("acme/app");
    expect(ghRepository(["api", "/orgs/acme/members"])).toBeUndefined();
    expect(ghRepository(["search", "issues", "bug"])).toBeUndefined();
    expect(remoteRepository("git@github.com:acme/app.git")).toBe("acme/app");
  });
});
