import {
  CloudFormationClient,
  DescribeStackResourcesCommand,
  DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation";
import {
  BatchWriteItemCommand,
  DynamoDBClient,
  ScanCommand,
  type AttributeValue,
  type WriteRequest,
} from "@aws-sdk/client-dynamodb";
import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { z } from "zod";

type Item = Record<string, AttributeValue>;

/** Secrets an installation's stacks output, by output name. */
const APP_SECRETS = [
  "AdminSecretArn",
  "GitHubSecretArn",
  "GitHubAccountSecretArn",
  "SlackSecretArn",
  "ModelKeysSecretArn",
  "SlackInstallsSecretArn",
] as const;
const WORKER_SECRETS = ["AgentCredentialsSecretArn"] as const;

/**
 * A record as it moves to the new table, or undefined to leave it behind.
 * Delivered outbox records are history: written again, the table stream
 * would deliver them a second time. A pool keeps its settings but not its
 * AWS resources, which belong to the old installation: the new provisioner
 * makes its own.
 */
export const prepare = (item: Item): Item | undefined => {
  if (item.type?.S === "outbox" && item.deliveredAt) return undefined;
  if (item.type?.S === "pool" && item.resources) {
    return { ...item, resources: { M: {} } };
  }
  return item;
};

/** The GitHub secret, copied as it is but for its account login. */
const GitHubSecret = z.record(z.string(), z.unknown());

/** The GitHub secret with the account login people assign issues to. */
export const withAccountLogin = (secret: string, login?: string): string => {
  if (!login) return secret;
  const parsed = GitHubSecret.parse(JSON.parse(secret));
  return JSON.stringify({ ...parsed, accountLogin: login });
};

export interface MigrateOptions {
  /** Installation names, such as "kanbot" and "kado". */
  readonly from: string;
  readonly to: string;
  readonly region?: string;
  readonly profile?: string;
  /** The renamed account login, written into the copied GitHub secret. */
  readonly githubLogin?: string;
  readonly log?: (line: string) => void;
}

/**
 * Copy one installation's table and secrets into another in the same
 * account. Run with both installations deployed and the old one paused.
 * Copying again is safe: records and secrets are overwritten with the same
 * values. The artifact bucket is copied separately with `aws s3 sync`.
 */
export const migrateInstallation = async (
  opts: MigrateOptions,
): Promise<{ records: number; skipped: number; secrets: number }> => {
  const config = { region: opts.region, profile: opts.profile };
  const log = opts.log ?? (() => undefined);
  const cfn = new CloudFormationClient(config);
  const dynamo = new DynamoDBClient(config);
  const sm = new SecretsManagerClient(config);

  const table = async (installation: string) => {
    const { StackResources = [] } = await cfn.send(
      new DescribeStackResourcesCommand({
        StackName: `${installation}-data`,
      }),
    );
    const found = StackResources.find(
      (r) =>
        r.ResourceType === "AWS::DynamoDB::Table" &&
        r.LogicalResourceId?.startsWith("Coordinator"),
    )?.PhysicalResourceId;
    if (!found) throw new Error(`${installation}-data has no table`);
    return found;
  };
  const outputs = async (stack: string) => {
    try {
      const { Stacks = [] } = await cfn.send(
        new DescribeStacksCommand({ StackName: stack }),
      );
      return Object.fromEntries(
        (Stacks[0]?.Outputs ?? []).map((o) => [o.OutputKey, o.OutputValue]),
      ) as Record<string, string | undefined>;
    } catch {
      return {};
    }
  };

  const source = await table(opts.from);
  const target = await table(opts.to);
  if (source === target) throw new Error("both installations use one table");
  log(`copying ${source} to ${target}`);
  let records = 0;
  let skipped = 0;
  let start: Item | undefined;
  do {
    const page = await dynamo.send(
      new ScanCommand({ TableName: source, ExclusiveStartKey: start }),
    );
    const items = (page.Items ?? []).flatMap((item) => {
      const moved = prepare(item);
      if (!moved) skipped++;
      return moved ? [moved] : [];
    });
    for (let i = 0; i < items.length; i += 25) {
      let requests: Array<WriteRequest> = items
        .slice(i, i + 25)
        .map((Item) => ({ PutRequest: { Item } }));
      for (let attempt = 0; requests.length > 0; attempt++) {
        if (attempt > 8) throw new Error("the new table kept throttling");
        if (attempt > 0) {
          await new Promise((r) => {
            setTimeout(r, 100 * 2 ** attempt);
          });
        }
        const out = await dynamo.send(
          new BatchWriteItemCommand({ RequestItems: { [target]: requests } }),
        );
        requests = out.UnprocessedItems?.[target] ?? [];
      }
    }
    records += items.length;
    start = page.LastEvaluatedKey;
  } while (start);
  log(`copied ${records} records, skipped ${skipped} delivered outbox records`);

  let secrets = 0;
  for (const [suffix, names] of [
    ["app", APP_SECRETS],
    ["worker", WORKER_SECRETS],
  ] as const) {
    const was = await outputs(`${opts.from}-${suffix}`);
    const now = await outputs(`${opts.to}-${suffix}`);
    for (const name of names) {
      if (!was[name] || !now[name]) continue;
      const { SecretString } = await sm.send(
        new GetSecretValueCommand({ SecretId: was[name] }),
      );
      if (SecretString === undefined) continue;
      await sm.send(
        new PutSecretValueCommand({
          SecretId: now[name],
          SecretString:
            name === "GitHubSecretArn"
              ? withAccountLogin(SecretString, opts.githubLogin)
              : SecretString,
        }),
      );
      log(`copied ${name.replace(/Arn$/, "")}`);
      secrets++;
    }
  }
  return { records, skipped, secrets };
};
