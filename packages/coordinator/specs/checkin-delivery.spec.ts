import { tmpdir } from "node:os";
import { describe, expect, it } from "bun:test";
import {
  Coordinator,
  createDocumentClient,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  SlackApi,
  SlackDeliveryTarget,
  SlackReplies,
} from "../src";

const deliverCheckin = async (summary: string) => {
  const posted: Array<{ kind: string; text: string }> = [];
  let repoLookups = 0;
  const coordinator = new Coordinator({
    client: createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: "http://127.0.0.1:1",
    }),
    tableName: "delivery",
    artifacts: new FileArtifactStore(tmpdir()),
  });
  const createdAt = "2026-10-28T15:00:00Z";
  const source = {
    kind: "slack",
    deliveryId: "checkin",
    context: {
      team: "T1",
      channel: "C1",
      threadTs: "checkin",
      checkin: "acme/1",
      checkinName: "Board",
      slackUser: "kado",
      owner: "acme",
      repo: "_conversation",
    },
  };
  const record = {
    outboxId: "o",
    taskId: "tsk_1",
    assignmentId: "asg_1",
    source,
    createdAt,
  };
  coordinator.getAssignment = async () => ({
    ...record,
    title: "Check-in",
    instructions: "Report",
    kind: "converse",
    repository: "acme/_conversation",
    baseRef: "main",
    requiredCapabilities: [],
    generation: 1,
    state: "succeeded",
    currentAttemptId: "att_1",
    updatedAt: createdAt,
  });
  coordinator.getAttempt = async (assignmentId, attemptId) => ({
    assignmentId,
    attemptId,
    workerId: "worker",
    generation: 1,
    claimedAt: createdAt,
    result: { kind: "no_changes", summary },
  });
  coordinator.claimEvent = async () => true;
  coordinator.getSlackWorkspace = async (team) => ({
    team,
    owners: ["acme"],
    updatedAt: createdAt,
  });
  coordinator.repositoriesOf = async () => {
    repoLookups++;
    return ["acme/gadget-web"];
  };
  coordinator.checkins.putThread = async () => undefined;
  coordinator.checkins.commitReports = async () => undefined;
  coordinator.putChat = async () => undefined;
  const replies = new SlackReplies(
    coordinator,
    { get: async () => undefined, put: async () => undefined },
    new SlackApi(),
  );
  replies.checkinSummary = async (...[, , , , text]) => {
    posted.push({ kind: "summary", text });
    return "1.1";
  };
  replies.say = async (...[, , , text]) => {
    posted.push({ kind: "thread", text });
  };
  await new SlackDeliveryTarget(coordinator, replies).deliver({
    ...record,
    state: "succeeded",
  });
  return { posted, repoLookups };
};

describe("Slack check-in summary", () => {
  it("links short and bare references in the board's post and thread", async () => {
    const { posted } = await deliverCheckin(
      "• gadget-web#9 needs review\n• #101 is stuck",
    );
    const all = posted.map(({ text }) => text).join("\n");
    expect(all).toContain(
      "<https://github.com/acme/gadget-web/issues/9|gadget-web#9>",
    );
    expect(all).toContain(
      "<https://github.com/acme/gadget-web/issues/101|gadget-web#101>",
    );
  });

  it("fetches workspace repositories once when posting both a summary and its thread reply", async () => {
    const { posted, repoLookups } = await deliverCheckin(
      "<@U1> 1 quick decision. Details in the thread.\n---\n• #101 needs a call on gadget-web#9",
    );
    expect(repoLookups).toBe(1);
    expect(posted).toHaveLength(2);
    expect(posted[0]?.kind).toBe("summary");
    expect(posted[1]?.kind).toBe("thread");
    expect(posted[1]?.text).toContain(
      "<https://github.com/acme/gadget-web/issues/101|gadget-web#101>",
    );
    expect(posted[1]?.text).toContain(
      "<https://github.com/acme/gadget-web/issues/9|gadget-web#9>",
    );
  });
});
