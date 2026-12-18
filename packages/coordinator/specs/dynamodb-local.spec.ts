import { describe, expect, it } from "bun:test";
import {
  DEFAULT_DYNAMODB_LOCAL_JAR,
  startDynamoDbLocal,
  type DynamoDbLocalHost,
} from "../src";

const fakeHost = (
  options: {
    env?: Record<string, string>;
    java?: boolean;
    jar?: boolean;
    docker?: boolean;
  } = {},
) => {
  const calls: string[] = [];
  const host: DynamoDbLocalHost = {
    env: options.env ?? {},
    run: async (command, args) => {
      calls.push(`run ${command} ${args[0]}`);
      if (command === "java" && !options.java) throw new Error("ENOENT");
      if (command === "docker" && !options.docker) throw new Error("ENOENT");
      if (command === "docker" && args[0] === "run") return "container\n";
      if (command === "docker" && args[0] === "port") {
        return "127.0.0.1:49153\n";
      }
      return "";
    },
    spawn: (command, args) => {
      calls.push(`spawn ${command} ${args.join(" ")}`);
      return { kill: () => void calls.push("kill") };
    },
    fileExists: async () => options.jar ?? false,
    freePort: async () => 4567,
    waitUntilReady: async (endpoint) => void calls.push(`ready ${endpoint}`),
  };
  return { host, calls };
};

describe("startDynamoDbLocal", () => {
  it("uses the configured endpoint and starts nothing", async () => {
    const { host, calls } = fakeHost({
      env: { KADO_DYNAMODB_LOCAL_ENDPOINT: "http://db:8000" },
      java: true,
      jar: true,
      docker: true,
    });
    const db = await startDynamoDbLocal(host);
    expect(db.endpoint).toBe("http://db:8000");
    await db.stop();
    expect(calls).toEqual([]);
  });

  it("runs the jar with Java before trying Docker, and kills it on stop", async () => {
    const { host, calls } = fakeHost({
      env: { KADO_DYNAMODB_LOCAL_JAR: "/x/DynamoDBLocal.jar" },
      java: true,
      jar: true,
      docker: true,
    });
    const db = await startDynamoDbLocal(host);
    expect(db.endpoint).toBe("http://127.0.0.1:4567");
    expect(calls).toContain(
      "spawn java -Djava.library.path=/x/DynamoDBLocal_lib -jar /x/DynamoDBLocal.jar -inMemory -disableTelemetry -port 4567",
    );
    expect(calls.some((c) => c.startsWith("run docker"))).toBe(false);
    await db.stop();
    expect(calls.at(-1)).toBe("kill");
  });

  it("falls back to Docker without the jar", async () => {
    const { host, calls } = fakeHost({ java: true, jar: false, docker: true });
    const db = await startDynamoDbLocal(host);
    expect(db.endpoint).toBe("http://127.0.0.1:49153");
    expect(calls.some((c) => c.startsWith("spawn"))).toBe(false);
  });

  it("falls back to Docker without Java", async () => {
    const { host } = fakeHost({ java: false, jar: true, docker: true });
    expect((await startDynamoDbLocal(host)).endpoint).toBe(
      "http://127.0.0.1:49153",
    );
  });

  it("names all three options when none works", async () => {
    const { host } = fakeHost();
    const error = (await startDynamoDbLocal(host).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("KADO_DYNAMODB_LOCAL_ENDPOINT");
    expect(error.message).toContain(DEFAULT_DYNAMODB_LOCAL_JAR);
    expect(error.message).toContain("Docker");
  });
});
