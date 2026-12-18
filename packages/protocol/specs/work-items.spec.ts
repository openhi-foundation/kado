import { describe, expect, it } from "bun:test";
import {
  Artifact,
  AssignmentSpec,
  ClaimResponse,
  canTransition,
  classifyOutcome,
  CommitUpload,
  Lease,
  OrgNote,
  RepositoryCommits,
  ReconcileRequest,
  ResultRequest,
  WorkItem,
  WorkflowArtifact,
  WorkflowChange,
  workItemWorkspaceOf,
} from "../src";

describe("work items without a repository", () => {
  it("creates, assigns, leases and completes work with no repository, baseRef, branch or bundle", () => {
    const item = WorkItem.parse({
      taskId: "tsk_1",
      title: "Compare vendor terms",
      instructions: "Read the quotes and summarize the differences.",
      expected: { kind: "artifact", artifact: "vendor-comparison" },
    });

    // Assigned: no repository, baseRef, branch or bundle is needed.
    const assignment = AssignmentSpec.parse({
      assignmentId: "asg_1",
      taskId: item.taskId,
      title: item.title,
      instructions: item.instructions,
      expected: item.expected,
    });
    expect(assignment.repository).toBeUndefined();
    expect(assignment.baseRef).toBeUndefined();
    expect(assignment.workspace).toBeUndefined();

    // Leased: the claim carries the assignment and its lease.
    const lease = Lease.parse({
      attemptId: "att_1",
      generation: 1,
      expiresAt: "2026-12-17T20:00:00.000Z",
    });
    const claim = ClaimResponse.parse({
      assignment,
      lease,
      retryAfterMs: 0,
    });
    expect(claim.assignment?.repository).toBeUndefined();
    expect(claim.assignment?.baseRef).toBeUndefined();
    expect(claim.checkout).toBeUndefined();
    // The lease moves the same lifecycle a repository assignment uses.
    expect(canTransition("queued", "claimed")).toBe(true);
    expect(canTransition("claimed", "running")).toBe(true);
    expect(canTransition("running", "succeeded")).toBe(true);

    // Completed: an artifact result, with no commits or git bundle.
    const result = ResultRequest.parse({
      attemptId: lease.attemptId,
      generation: lease.generation,
      outcome: {
        kind: "artifact",
        summary: "Compared the two quotes",
        artifact: {
          id: "comparison",
          kind: "vendor-comparison",
          title: "Vendor comparison",
          format: "markdown",
          content: "# Comparison\n\nVendor A is cheaper.",
        },
      },
      provenance: {
        agent: "fake",
        workerId: "wrk_1",
        workerVersion: "0.0.0",
      },
    });
    expect(result.commits).toBeUndefined();
    expect(result.outcome.artifact?.kind).toBe("vendor-comparison");
    expect(classifyOutcome(result.outcome)).toEqual({
      state: "succeeded",
      reason: "artifact produced",
    });
  });

  it("does not default a baseRef onto an assignment that names none", () => {
    const spec = AssignmentSpec.parse({
      assignmentId: "asg_1",
      taskId: "tsk_1",
      title: "t",
      instructions: "i",
      repository: "acme/app",
    });
    expect(spec.baseRef).toBeUndefined();
  });
});

describe("git-specific fields", () => {
  it("lets a commit upload leave out the branch and bundle", () => {
    const parsed = CommitUpload.parse({
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      message: "Change",
      files: [],
    });
    expect(parsed.branch).toBeUndefined();
    expect(parsed.bundleBase64).toBeUndefined();
  });

  it("keeps a workspace's saved commits git-backed so they can be resumed", () => {
    const commit = {
      repository: "acme/app",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      branch: "kado/x",
      bundleBase64: "x",
      message: "Change",
      files: [],
    };
    expect(RepositoryCommits.parse(commit).bundleBase64).toBe("x");
    expect(() =>
      RepositoryCommits.parse({ ...commit, bundleBase64: undefined }),
    ).toThrow();
  });

  it("requires a bundle on work handed back to resume", () => {
    const partial = {
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      bundleBase64: "x",
      message: "Work in progress",
      files: [],
    };
    expect(
      ReconcileRequest.parse({ attemptId: "att_1", partial }).partial
        ?.bundleBase64,
    ).toBe("x");
    expect(() =>
      ReconcileRequest.parse({
        attemptId: "att_1",
        partial: { ...partial, bundleBase64: undefined },
      }),
    ).toThrow();
  });

  it("exposes an assignment's git workspace only when it names a repository", () => {
    expect(workItemWorkspaceOf({ repository: "acme/app" })).toEqual({
      repository: "acme/app",
    });
    expect(
      workItemWorkspaceOf({ repository: "acme/app", baseRef: "main" }),
    ).toEqual({ repository: "acme/app", baseRef: "main" });
    expect(workItemWorkspaceOf({})).toBeUndefined();
  });

  it("lets a workflow change omit its branch", () => {
    expect(WorkflowChange.parse({ commit: "abcdef1" })).toEqual({
      commit: "abcdef1",
    });
    expect(
      WorkflowChange.parse({ branch: "kado/x", commit: "abcdef1" }).branch,
    ).toBe("kado/x");
  });
});

describe("the generic artifact contract", () => {
  it("is shared by workflow runs and worker results", () => {
    const artifact = {
      id: "brief",
      kind: "design-brief",
      content: "# Brief",
    };
    expect(WorkflowArtifact.parse(artifact)).toEqual(Artifact.parse(artifact));
    expect(Artifact.parse(artifact)).toEqual({
      id: "brief",
      kind: "design-brief",
      title: "",
      format: "markdown",
      content: "# Brief",
    });
  });
});

describe("memory without a repository", () => {
  it("records a note about the whole organization with no repository", () => {
    const note = OrgNote.parse({
      id: "nte_1",
      owner: "acme",
      kind: "decision",
      subject: "release-cadence",
      text: "Ship on Thursdays",
      source: "operator",
      status: "active",
      createdAt: "2026-12-17T00:00:00.000Z",
      lastSeenAt: "2026-12-17T00:00:00.000Z",
    });
    expect(note.repository).toBeUndefined();
  });

  it("attaches a note to any work item, not only a repository", () => {
    const note = OrgNote.parse({
      id: "nte_2",
      owner: "acme",
      kind: "area",
      subject: "vendor-renewal",
      workItem: "tsk_1",
      text: "The controller approves renewals.",
      source: "operator",
      status: "active",
      createdAt: "2026-12-17T00:00:00.000Z",
      lastSeenAt: "2026-12-17T00:00:00.000Z",
    });
    expect(note.repository).toBeUndefined();
    expect(note.workItem).toBe("tsk_1");
  });
});
