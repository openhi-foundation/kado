import { z } from "zod";
import { createHash } from "node:crypto";
import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import type { HeadObjectCommandOutput } from "@aws-sdk/client-s3";
import { renderSquidRules } from "@kado/protocol";
import type { SquidPool } from "@kado/protocol";
import type { EgressSyncOptions } from "../sync";
import type { effectiveLists, PoolList } from "./lists";
import { sha512Crypt, stableSalt } from "../crypt";

const fingerprintOf = (body: string) =>
  createHash("sha256").update(body).digest("hex").slice(0, 32);

type ProxyTarget = { s3: NonNullable<EgressSyncOptions["s3"]>; bucket: string };

async function proxyFiles(
  options: EgressSyncOptions,
  { lists, base }: Awaited<ReturnType<typeof effectiveLists>>,
) {
  const { config } = options;
  const pools: Array<SquidPool> = [];
  const users: Array<string> = [];

  async function addPool({ pool, hosts }: PoolList) {
    const credentials = await options.credentials?.(pool);

    if (!credentials) {
      return;
    }

    pools.push({ user: credentials.user, hosts });
    users.push(
      `${credentials.user}:${sha512Crypt(credentials.password, stableSalt(`${credentials.user}:${credentials.password}`))}`,
    );
  }

  for (const entry of lists) {
    await addPool(entry);
  }

  const files: Array<[string, string]> = [
    // Users first, so a new pool's user is there when its rules load.
    ["users", `${users.toSorted().join("\n")}\n`],
    ["rules.conf", renderSquidRules({ enforce: config.enforce, base, pools })],
  ];

  return files;
}

export async function syncProxy(
  options: EgressSyncOptions,
  lists: Awaited<ReturnType<typeof effectiveLists>>,
  target: ProxyTarget,
) {
  const written: string[] = [];

  for (const [name, body] of await proxyFiles(options, lists)) {
    await putIfChanged(options, target, { name, body, written });
  }

  return written;
}

export const AwsFailure = z.object({
  name: z.string().default(""),
  $metadata: z.object({ httpStatusCode: z.number().optional() }).optional(),
});

function headFailure(
  options: EgressSyncOptions,
  key: string,
  failure: z.infer<typeof AwsFailure>,
) {
  const status = failure.$metadata?.httpStatusCode;
  const name = failure.name;

  // HEAD returns 403 rather than 404 for a missing key without ListBucket.
  if (status === 403 || ["Forbidden", "AccessDenied"].includes(name)) {
    options.log?.("egress file can't be read; writing it", { key, status });

    return true;
  }

  return isMissing(status, name);
}

function isMissing(status: number | undefined, name: string) {
  return status === 404 || ["NotFound", "NoSuchKey"].includes(name);
}

async function putIfChanged(
  options: EgressSyncOptions,
  { s3, bucket }: ProxyTarget,
  { name, body, written }: { name: string; body: string; written: string[] },
) {
  const key = options.config.prefix + name;
  const fingerprint = fingerprintOf(body);

  async function matches() {
    const head: Partial<HeadObjectCommandOutput> = await s3.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key }),
    );

    return head.Metadata?.fingerprint === fingerprint;
  }

  try {
    if (await matches()) {
      return;
    }
  } catch (error) {
    const failure = AwsFailure.safeParse(error);

    if (!failure.success || !headFailure(options, key, failure.data)) {
      throw error;
    }
  }

  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: "text/plain",
      Metadata: { fingerprint },
    }),
  );
  written.push(`proxy:${name}`);
}
