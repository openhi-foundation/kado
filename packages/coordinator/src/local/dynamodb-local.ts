import { execFile, spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  CreateTableCommand,
  DynamoDBClient,
  ListTablesCommand,
} from "@aws-sdk/client-dynamodb";
import { createTableInput } from "../table";

const run = promisify(execFile);

export const DYNAMODB_LOCAL_IMAGE = "amazon/dynamodb-local:3.3.2";

/**
 * Local tooling only. These credentials are placeholders DynamoDB Local
 * requires; they grant nothing.
 */
export const LOCAL_AWS_CONFIG = {
  region: "us-east-1",
  credentials: { accessKeyId: "local", secretAccessKey: "local" },
};

export interface DynamoDbLocal {
  readonly endpoint: string;
  stop(): Promise<void>;
}

/** Where the worker image keeps the DynamoDB Local release. */
export const DEFAULT_DYNAMODB_LOCAL_JAR =
  "/opt/dynamodb-local/DynamoDBLocal.jar";

/** What startDynamoDbLocal needs from the machine; specs fake it. */
export interface DynamoDbLocalHost {
  env: Record<string, string | undefined>;
  /** Run a command to completion and return its stdout. */
  run(command: string, args: string[]): Promise<string>;
  /** Start a long-running child process. */
  spawn(command: string, args: string[]): { kill(): void };
  fileExists(path: string): Promise<boolean>;
  freePort(): Promise<number>;
  waitUntilReady(endpoint: string): Promise<void>;
}

const systemHost: DynamoDbLocalHost = {
  env: process.env,
  run: async (command, args) => (await run(command, args)).stdout,
  spawn: (command, args) => {
    const child = spawn(command, args, { stdio: "ignore" });
    // A missing binary surfaces through waitUntilReady's timeout.
    child.on("error", () => undefined);
    return { kill: () => void child.kill() };
  },
  fileExists: (path) =>
    access(path).then(
      () => true,
      () => false,
    ),
  freePort: () =>
    new Promise((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as AddressInfo;
        server.close(() => resolve(port));
      });
    }),
  waitUntilReady: (endpoint) => waitUntilReady(endpoint),
};

/**
 * Start DynamoDB Local, in memory, the first way that works:
 * 1. KADO_DYNAMODB_LOCAL_ENDPOINT: use that endpoint and start nothing.
 * 2. Java on the PATH and the DynamoDB Local jar (KADO_DYNAMODB_LOCAL_JAR,
 *    or the worker image's default): a child process on a free port.
 * 3. Docker.
 */
export const startDynamoDbLocal = async (
  host: DynamoDbLocalHost = systemHost,
): Promise<DynamoDbLocal> => {
  const endpoint = host.env.KADO_DYNAMODB_LOCAL_ENDPOINT;
  if (endpoint) return { endpoint, stop: async () => undefined };

  const jar = host.env.KADO_DYNAMODB_LOCAL_JAR || DEFAULT_DYNAMODB_LOCAL_JAR;
  if ((await hasJava(host)) && (await host.fileExists(jar))) {
    return startWithJava(host, jar);
  }

  if (await hasDocker(host)) return startWithDocker(host);

  throw new Error(
    "Cannot start DynamoDB Local. Use one of: " +
      "(1) set KADO_DYNAMODB_LOCAL_ENDPOINT to a running DynamoDB Local; " +
      `(2) install Java and the DynamoDB Local jar (set KADO_DYNAMODB_LOCAL_JAR, default ${DEFAULT_DYNAMODB_LOCAL_JAR}); ` +
      "(3) install Docker.",
  );
};

const hasJava = (host: DynamoDbLocalHost) =>
  host.run("java", ["-version"]).then(
    () => true,
    () => false,
  );

const hasDocker = (host: DynamoDbLocalHost) =>
  host.run("docker", ["version"]).then(
    () => true,
    () => false,
  );

const startWithJava = async (
  host: DynamoDbLocalHost,
  jar: string,
): Promise<DynamoDbLocal> => {
  const port = await host.freePort();
  const child = host.spawn("java", [
    `-Djava.library.path=${join(dirname(jar), "DynamoDBLocal_lib")}`,
    "-jar",
    jar,
    "-inMemory",
    "-disableTelemetry",
    "-port",
    String(port),
  ]);
  const stop = async () => child.kill();
  const endpoint = `http://127.0.0.1:${port}`;
  try {
    await host.waitUntilReady(endpoint);
    return { endpoint, stop };
  } catch (error) {
    await stop();
    throw error;
  }
};

const startWithDocker = async (
  host: DynamoDbLocalHost,
): Promise<DynamoDbLocal> => {
  const containerId = (
    await host.run("docker", [
      "run",
      "-d",
      "--rm",
      "-p",
      "127.0.0.1::8000",
      DYNAMODB_LOCAL_IMAGE,
      "-jar",
      "DynamoDBLocal.jar",
      "-inMemory",
      "-disableTelemetry",
    ])
  ).trim();
  const stop = async () => {
    await host.run("docker", ["stop", containerId]).catch(() => undefined);
  };

  try {
    const port = await host.run("docker", ["port", containerId, "8000/tcp"]);
    const hostPort = port.trim().split("\n")[0].split(":").pop();
    const endpoint = `http://127.0.0.1:${hostPort}`;
    await host.waitUntilReady(endpoint);
    return { endpoint, stop };
  } catch (error) {
    await stop();
    throw error;
  }
};

const waitUntilReady = async (endpoint: string) => {
  const client = new DynamoDBClient({ ...LOCAL_AWS_CONFIG, endpoint });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await client.send(new ListTablesCommand({}));
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => {
        setTimeout(resolve, 250);
      });
    }
  }
};

export const createTable = async (endpoint: string, tableName: string) => {
  const client = new DynamoDBClient({ ...LOCAL_AWS_CONFIG, endpoint });
  await client.send(new CreateTableCommand(createTableInput(tableName)));
};
