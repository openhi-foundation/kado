import { describe, expect, it } from "bun:test";
import { SlackDeliveryTarget } from "../src/slack/delivery";

describe("Slack check-in summary", () => {
  it("links short and bare references in the board's post and thread", async () => {
    const posted: Array<string> = [];
    const coordinator = {
      getSlackWorkspace: async () => ({ owners: ["acme"] }),
      repositoriesOf: async () => ["acme/gadget-web"],
      getTask: async () => ({ checkinTs: undefined }),
      putCheckinThread: async () => undefined,
      commitCheckinReports: async () => undefined,
      putChat: async () => undefined,
    };
    const replies = {
      checkinSummary: async (
        _task: string,
        _team: string,
        _channel: string,
        _board: string,
        text: string,
      ) => {
        posted.push(text);
        return "1.1";
      },
      say: async (_t: string, _c: string, _ts: string, text: string) => {
        posted.push(text);
      },
    };
    const target = new SlackDeliveryTarget(
      coordinator as never,
      replies as never,
    );
    await (
      target as unknown as {
        answerCheckin: (...args: Array<unknown>) => Promise<void>;
      }
    ).answerCheckin(
      { state: "succeeded" },
      {
        assignmentId: "asg_1",
        taskId: "tsk_1",
        source: {
          context: {
            team: "T1",
            channel: "C1",
            threadTs: "checkin",
            checkin: "acme/1",
            checkinName: "Board",
            slackUser: "kado",
          },
        },
      },
      {
        result: {
          kind: "answer",
          summary: "• gadget-web#9 needs review\n• #101 is stuck",
        },
      },
    );
    const all = posted.join("\n");
    expect(all).toContain(
      "<https://github.com/acme/gadget-web/issues/9|acme/gadget-web#9>",
    );
    expect(all).toContain(
      "<https://github.com/acme/gadget-web/issues/101|#101>",
    );
  });
});
