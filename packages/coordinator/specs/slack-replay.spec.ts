import { tmpdir } from "node:os";
import { afterAll, beforeAll, expect, it } from "bun:test";
import type { DynamoDbLocal } from "../src";
import type { SlackInstall, SlackInstallStore } from "../src/slack";
import { SlackApi, SlackIntegration, SlackReplies } from "../src/slack";
import { SlackEventPayload } from "../src/slack/intake/payload";
import { slackImages } from "../src/attachments";
import {
  Coordinator,
  createDocumentClient,
  createTable,
  FileArtifactStore,
  LOCAL_AWS_CONFIG,
  startDynamoDbLocal,
} from "../src";

const historical = {
  source: "slack",
  deliveryId: "Ev1",
  receivedAt: "2026-12-01T00:00:00.000Z",
  payload: {
    type: "event_callback",
    team_id: "T1",
    event: {
      type: "app_mention",
      channel: "C1",
      ts: "123.456",
      user: "U1",
      text: "fix acme/app",
      files: [{ id: "F1", name: null }],
    },
  },
};

function integration(coordinator: Coordinator) {
  const teams = new Map<string, SlackInstall>();
  const installs: SlackInstallStore = {
    get: async (team) => teams.get(team),
    put: async (install) => {
      teams.set(install.team, install);
    },
  };

  return new SlackIntegration(
    { clientId: "local", clientSecret: "local", signingSecret: "local" },
    installs,
    coordinator,
    new SlackReplies(coordinator, installs, new SlackApi()),
  );
}

let dynamo: DynamoDbLocal;
let coordinator: Coordinator;

beforeAll(async () => {
  dynamo = await startDynamoDbLocal();
  const tableName = "kado-slack-replay";
  await createTable(dynamo.endpoint, tableName);
  coordinator = new Coordinator({
    client: createDocumentClient({
      ...LOCAL_AWS_CONFIG,
      endpoint: dynamo.endpoint,
    }),
    tableName,
    artifacts: new FileArtifactStore(tmpdir()),
  });
}, 120_000);

afterAll(async () => {
  await dynamo?.stop();
});

it("claims a held Slack mention with a null filename on replay", async () => {
  await coordinator.holdSlackRequest("U1", historical);
  const [held] = await coordinator.takeSlackRequests("U1");

  // The unserved workspace stops intake after the real message claim, before Slack I/O.
  await integration(coordinator).normalize(held);
  expect(await coordinator.claimMessage("T1:C1:123.456", "Ev2")).toBe(false);
  expect(await coordinator.takeSlackRequests("U1")).toEqual([]);
});

it("uses the file ID and private URL when optional metadata is null", () => {
  const event = SlackEventPayload.parse({
    event: {
      files: [
        {
          id: "F1",
          name: null,
          mimetype: "image/png",
          size: null,
          url_private: "https://files.slack.com/shot.png",
          url_private_download: null,
        },
      ],
    },
  }).event;

  const files = event?.files ?? [];

  expect(files[0].name).toBeUndefined();
  expect(files[0].size).toBeUndefined();
  expect(files[0].url_private_download).toBeUndefined();
  expect(slackImages(files, "local", "Slack")[0].name).toBe("F1.png");
});
