import { describe, expect, it } from "bun:test";
import {
  codeCommitConnector,
  CodeCommitCheckout,
  CodeCommitPublisher,
  type AssignmentRecord,
  type CodeCommitClient,
} from "../src";

const WRITE_SECRET = "iam-push-secret";

/** A client that records its calls; it is the coordinator's push access. */
const fakeClient = () => {
  const calls: Array<string> = [];
  const messages = new Map<string, string>();
  const branches = new Map([["main", "c0"]]);
  let pr: { pullRequestId: string; destinationReference: string } | undefined;
  const client: CodeCommitClient & { pushSecret: string } = {
    getCommit: async (_r, id) => ({ message: messages.get(id) ?? "" }),
    getRepository: async () => ({
      cloneUrlHttp:
        "https://git-codecommit.us-east-1.amazonaws.com/v1/repos/app",
    }),
    pushSecret: WRITE_SECRET,
    getBranch: async (_r, b) => {
      const commitId = branches.get(b);
      return commitId ? { commitId } : undefined;
    },
    createBranch: async (_r, b, id) => {
      calls.push(`branch:${b}`);
      branches.set(b, id);
    },
    createCommit: async (input) => {
      calls.push(
        `commit:${input.putFiles.length}:${input.deleteFiles.length}:${input.putFiles[0]?.fileMode}`,
      );
      const id = `c${branches.size + calls.length}`;
      messages.set(id, input.commitMessage);
      branches.set(input.branchName, id);
      return { commitId: id };
    },
    findOpenPullRequest: async () => pr,
    createPullRequest: async () => {
      calls.push("pr");
      pr = { pullRequestId: "7", destinationReference: "main" };
      return pr;
    },
  };
  return { client, calls };
};

const change = {
  repositoryName: "app",
  defaultBranch: "main",
  branch: "kado/x-1",
  title: "feat: x",
  description: "body",
  message: "feat: x",
  attemptId: "a1",
  files: [
    { path: "a.sh", mode: "100755" as const, contentBase64: "eA==" },
    { path: "old.txt", deleted: true as const },
  ],
};

describe("CodeCommitPublisher", () => {
  it("creates the branch, commit and PR, and reuses them on a retry", async () => {
    const { client, calls } = fakeClient();
    const publisher = new CodeCommitPublisher(client, "us-east-1", [
      "app",
      "a b",
    ]);
    const first = await publisher.publish(change);
    expect(first.pullRequestId).toBe("7");
    expect(first.url).toContain("/repositories/app/pull-requests/7");
    expect(calls).toEqual(["branch:kado/x-1", "commit:1:1:EXECUTABLE", "pr"]);
    const again = await publisher.publish(change);
    expect(again.pullRequestId).toBe("7");
    expect(calls).toHaveLength(3);
  });

  it("commits again when the branch exists at base after a failed commit", async () => {
    const { client, calls } = fakeClient();
    let failOnce = true;
    const real = client.createCommit;
    client.createCommit = async (input) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("timeout");
      }
      return real(input);
    };
    const publisher = new CodeCommitPublisher(client, "us-east-1", [
      "app",
      "a b",
    ]);
    await expect(publisher.publish(change)).rejects.toThrow("timeout");
    const got = await publisher.publish(change);
    expect(got.commitId).toBeDefined();
    expect(calls).toEqual(["branch:kado/x-1", "commit:1:1:EXECUTABLE", "pr"]);
  });

  it("commits a follow-up change on top of an earlier one", async () => {
    const { client, calls } = fakeClient();
    const publisher = new CodeCommitPublisher(client, "us-east-1", [
      "app",
      "a b",
    ]);
    await publisher.publish(change);
    await publisher.publish({ ...change, attemptId: "a2" });
    expect(calls.filter((c) => c.startsWith("commit"))).toHaveLength(2);
  });

  it("commits a same-message follow-up with different files", async () => {
    const { client, calls } = fakeClient();
    const publisher = new CodeCommitPublisher(client, "us-east-1", ["app"]);
    await publisher.publish(change);
    await publisher.publish({
      ...change,
      attemptId: "a2",
      files: [
        { path: "b.txt", mode: "100644" as const, contentBase64: "eA==" },
      ],
    });
    expect(calls.filter((c) => c.startsWith("commit"))).toHaveLength(2);
  });

  it("makes no client calls for unconnected repositories or bad branches", async () => {
    const { client, calls } = fakeClient();
    const spy = new Proxy(client, {
      get: (t, k) => {
        calls.push(`touch:${String(k)}`);
        return (t as never)[k];
      },
    });
    const publisher = new CodeCommitPublisher(spy, "us-east-1", ["app"]);
    for (const bad of [
      { repositoryName: "other" },
      { repositoryName: "../app" },
      { branch: "main" },
      { branch: "feature/x" },
      { branch: "kado/../main" },
    ]) {
      await expect(publisher.publish({ ...change, ...bad })).rejects.toThrow();
    }
    expect(calls).toEqual([]);
  });

  it("refuses a PR reused with another destination", async () => {
    const { client } = fakeClient();
    client.findOpenPullRequest = async () => ({
      pullRequestId: "9",
      destinationReference: "release",
    });
    await expect(
      new CodeCommitPublisher(client, "us-east-1", ["app"]).publish(change),
    ).rejects.toThrow("targets release");
  });

  it("tells attempts a1 and a10 apart", async () => {
    const { client, calls } = fakeClient();
    const publisher = new CodeCommitPublisher(client, "us-east-1", ["app"]);
    await publisher.publish({ ...change, attemptId: "a10" });
    await publisher.publish(change);
    expect(calls.filter((c) => c.startsWith("commit"))).toHaveLength(2);
  });

  it("refuses an empty change and an invalid region", async () => {
    const { client, calls } = fakeClient();
    const publisher = new CodeCommitPublisher(client, "us-east-1", ["app"]);
    await expect(publisher.publish({ ...change, files: [] })).rejects.toThrow(
      "at least one file",
    );
    expect(calls).toEqual([]);
    expect(() => new CodeCommitPublisher(client, "x/../y", ["app"])).toThrow();
  });

  it("treats a no-change error as landed once the branch has a commit", async () => {
    const { client } = fakeClient();
    const publisher = new CodeCommitPublisher(client, "us-east-1", ["app"]);
    await publisher.publish(change);
    client.createCommit = async () => {
      throw Object.assign(new Error("no change"), {
        name: "NoChangeException",
      });
    };
    const got = await publisher.publish({ ...change, attemptId: "a2" });
    expect(got.pullRequestId).toBe("7");
    const fresh = fakeClient();
    fresh.client.createCommit = client.createCommit;
    await expect(
      new CodeCommitPublisher(fresh.client, "us-east-1", ["app"]).publish(
        change,
      ),
    ).rejects.toThrow("no change");
  });

  it("rejects branch names git refuses", async () => {
    const { client } = fakeClient();
    const publisher = new CodeCommitPublisher(client, "us-east-1", ["app"]);
    for (const branch of ["kado//x", "kado/.x", "kado/x/.y", "kado/a@{b"]) {
      await expect(publisher.publish({ ...change, branch })).rejects.toThrow();
    }
  });

  it("pins egress to the region's hosts", () => {
    expect(codeCommitConnector("us-east-1").egress).toEqual([
      "git-codecommit.us-east-1.amazonaws.com",
      "codecommit.us-east-1.amazonaws.com",
    ]);
    expect(() => codeCommitConnector("*.s3")).toThrow();
  });

  it("refuses a repository without the default branch", async () => {
    const { client } = fakeClient();
    const publisher = new CodeCommitPublisher(client, "us-east-1", [
      "app",
      "a b",
    ]);
    await expect(
      publisher.publish({ ...change, defaultBranch: "nope" }),
    ).rejects.toThrow("no branch nope");
  });
});

describe("credential boundary", () => {
  const assignment = (name: unknown) =>
    ({
      source: { kind: "codecommit", context: { codecommitRepository: name } },
    }) as unknown as AssignmentRecord;
  const mint = async () => ({
    token: "pull-only-session",
    expiresAt: "2030-01-01T00:00:00Z",
  });
  // The checkout only ever sees getRepository: no push methods exist on it.
  const pullClient = {
    getRepository: async () => ({
      cloneUrlHttp: "https://example/v1/repos/app",
    }),
  };

  it("gives the worker a pull-only credential, never the push one", async () => {
    const { client } = fakeClient();
    const checkout = new CodeCommitCheckout(pullClient, mint, ["app"]);
    const got = await checkout.checkout(assignment("app"));
    expect(got?.token).toBe("pull-only-session");
    expect(JSON.stringify(got)).not.toContain(client.pushSecret);
    expect(
      await checkout.checkout({
        source: { kind: "github", context: {} },
      } as unknown as AssignmentRecord),
    ).toBeUndefined();
    expect(await checkout.checkoutRepository("owner/repo")).toBeUndefined();
  });

  it("mints nothing for invalid or unconnected repositories", async () => {
    let minted = 0;
    const checkout = new CodeCommitCheckout(pullClient, async () => {
      minted++;
      return mint();
    }, ["app"]);
    expect(await checkout.checkout(assignment("other"))).toBeUndefined();
    expect(await checkout.checkout(assignment("../app"))).toBeUndefined();
    expect(
      await checkout.checkoutRepository("codecommit:other"),
    ).toBeUndefined();
    expect(minted).toBe(0);
    expect(await checkout.checkoutRepository("codecommit:app")).toBeDefined();
    expect(minted).toBe(1);
  });
});
