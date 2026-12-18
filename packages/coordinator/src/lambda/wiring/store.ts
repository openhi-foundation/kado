import type { AssistantToolHost } from "../../assistant";
import { textValue } from "../../text";
import {
  GitHubApp,
  RepositoryAccess,
  GitHubCheckout,
  memberCheck,
} from "../../github";
import { HeldActions } from "../../guard/held";
import { setOutboundGate } from "../../guard/outbound";
import { createDocumentClient } from "../../client";
import { Coordinator } from "../../coordinator";
import { bedrockRates, DynamoRatesStore } from "../../models";
import { SlackApi, SlackReplies } from "../../slack";
import { required, getArtifacts } from "./environment";
import { githubSettings, slackInstalls, getSlackSettings } from "./settings";
import type { LabelReader } from "../../substrate/middleware/context";
import type { HeldSenders } from "../../guard/held";

/** The installation's default monthly cap; unset or not a number, Kado's own. */
const monthlyCap = (value: string | undefined): number | undefined => {
  const usd = Number(value);

  return value && Number.isFinite(usd) && usd >= 0 ? usd : undefined;
};

const labelName = (label: string | { name: string }) =>
  typeof label === "string" ? label : label.name;

export class RuntimeStore {
  constructor(
    private readonly getAssistantToolHost: () => Promise<
      AssistantToolHost | undefined
    >,
  ) {}

  private coordinator: Coordinator | undefined;

  /**
   * One coordinator per Lambda container, built from the environment the CDK
   * app sets.
   */
  public readonly getCoordinator = (): Coordinator => {
    if (this.coordinator) {
      return this.coordinator;
    }

    const client = createDocumentClient();
    const tableName = required("KADO_TABLE_NAME");
    this.coordinator = new Coordinator({
      client,
      tableName,
      artifacts: getArtifacts(),
      leaseMs: Number(process.env.KADO_LEASE_MS ?? 120_000),
      idlePollMs: Number(process.env.KADO_IDLE_POLL_MS ?? 15_000),
      defaultMonthlyCapUsd: monthlyCap(
        process.env.KADO_DEFAULT_MONTHLY_CAP_USD,
      ),
      // What Bedrock publishes, for pricing every token kind a call reports.
      rates: bedrockRates(
        process.env.AWS_REGION ?? "us-east-1",
        undefined,
        undefined,
        new DynamoRatesStore(client, tableName),
      ),
    });
    // Runs read the card's labels as they are now, not as they were.
    this.coordinator.withLabelReader(this.readLabels);
    // The outbound scan is on from the first thing this container sends.
    this.getHeld();

    return this.coordinator;
  };

  private readonly readLabels: LabelReader = async (c) => {
    if (![c.installationId, c.owner, c.repo, c.issueNumber].every(Boolean)) {
      return undefined;
    }

    const settings = await this.getGitHubSettings();

    if (!settings) {
      return undefined;
    }

    const issue = await new GitHubApp(settings).request<{
      labels?: Array<Parameters<typeof labelName>[0]>;
    }>(
      Number(c.installationId),
      "GET",
      `/repos/${textValue.parse(c.owner)}/${textValue.parse(c.repo)}/issues/${Number(c.issueNumber)}`,
      undefined,
      textValue.parse(c.repo),
    );

    return (issue.labels ?? []).map(labelName);
  };

  public readonly getGitHubSettings = githubSettings(this.getCoordinator);
  private held: HeldActions | undefined;

  /**
   * What the guard held, waiting for a person, and the outbound scan's
   * gate: every GitHub and Slack post this container sends is scanned.
   */
  public readonly getHeld = (): HeldActions => {
    if (this.held) {
      return this.held;
    }

    const store = this.coordinator ?? this.getCoordinator();

    if (this.held) {
      return this.held;
    }

    this.held = new HeldActions(store, async () => {
      const settings = await this.getGitHubSettings();
      const host = await this.getAssistantToolHost().catch(() => undefined);
      const app = settings ? new GitHubApp(settings) : undefined;

      const slack: HeldSenders["slack"] = {
        api: new SlackApi(),
        token: async (team) => (await slackInstalls().get(team))?.botToken,
      };

      const senders = app
        ? { github: app, access: new RepositoryAccess(app), slack }
        : { slack };

      if (!host) {
        return senders;
      }

      return {
        ...senders,
        tool: (name, input, a) => host.run(name, input, a, { allowed: true }),
      } satisfies HeldSenders;
    });
    setOutboundGate(this.held);

    return this.held;
  };

  /** Membership checks for notes, once GitHub is connected. */
  public readonly getMembers = async () => {
    const settings = await this.getGitHubSettings();

    return settings ? memberCheck(new GitHubApp(settings)) : undefined;
  };

  public readonly slackReplies = async (): Promise<SlackReplies | undefined> =>
    (await getSlackSettings())
      ? new SlackReplies(this.getCoordinator(), slackInstalls(), new SlackApi())
      : undefined;

  public readonly getCheckout = async (): Promise<
    GitHubCheckout | undefined
  > => {
    const settings = await this.getGitHubSettings();

    return settings ? new GitHubCheckout(new GitHubApp(settings)) : undefined;
  };
}
