import type { Coordinator } from "@kado/coordinator";
import {
  createEgressSync,
  type EgressConfig,
  installEgressControls,
} from "@kado/coordinator/egress";
import { afterEach, describe, expect, it } from "bun:test";
import { cachedEgress } from "../src/lambda/pools";

const config = {
  mode: "proxy",
  enforce: true,
  region: "us-east-1",
  coordinatorUrl: "https://api.kado.example",
  bucket: "rules",
  prefix: "egress/",
  dnsExtra: [],
} as const satisfies EgressConfig;

const coordinator = {
  pools: {
    list: async () => [],
    ownersFor: async () => [],
  } as unknown as Coordinator["pools"],
  guard: {
    egressForOwners: async () => [],
  },
};

interface SentCommand {
  constructor: { name: string };
  input: Record<string, unknown>;
}

/** An S3 bucket that keeps what the sync writes and answers HEAD for it. */
const fakeBucket = () => {
  const objects = new Map<
    string,
    { body: string; metadata: Record<string, string> }
  >();

  return {
    objects,
    client: {
      send: async (command: SentCommand) => {
        const name = command.constructor.name;
        const key = String(command.input.Key);

        if (name === "HeadObjectCommand") {
          const object = objects.get(key);

          if (!object) {
            throw Object.assign(new Error("missing"), {
              name: "NotFound",
              $metadata: { httpStatusCode: 404 },
            });
          }

          return { Metadata: object.metadata };
        }

        if (name === "PutObjectCommand") {
          objects.set(key, {
            body: String(command.input.Body),
            metadata: command.input.Metadata as Record<string, string>,
          });

          return {};
        }

        throw new Error(`unexpected ${name}`);
      },
    },
  };
};

describe("the pool provisioner's cached egress sync", () => {
  afterEach(() => {
    installEgressControls(undefined);
  });

  it("reloads controls installed after the first sync", async () => {
    const bucket = fakeBucket();
    let loads = 0;
    const getEgress = cachedEgress(() => {
      loads += 1;

      return createEgressSync({
        config,
        coordinator,
        credentials: async () => undefined,
        s3: bucket.client,
        env: {},
      });
    });

    const first = getEgress();

    if (!first) throw new Error("egress sync was not created");

    await first.sync();

    expect(loads).toBe(1);
    expect(bucket.objects.get("egress/rules.conf")?.body).toContain(
      "^pypi\\.org$",
    );

    installEgressControls([
      {
        name: "block-pypi",
        check: (request) =>
          request.host === "pypi.org"
            ? { allow: false, reason: "pypi blocked" }
            : { allow: true },
      },
    ]);

    const next = getEgress();

    if (!next) throw new Error("egress sync was not created");

    expect(next).not.toBe(first);

    await next.sync();

    expect(loads).toBe(2);

    const rules = bucket.objects.get("egress/rules.conf")?.body ?? "";

    expect(rules).not.toContain("^pypi\\.org$");
    expect(rules).toContain("^github\\.com$");
  });
});
