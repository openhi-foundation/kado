import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { App, Tags, type Environment } from "aws-cdk-lib";
import { RetentionDays } from "aws-cdk-lib/aws-logs";
import { z } from "zod";
import { AppStack } from "./app-stack";
import { DataStack } from "./data-stack";
import { parseEgressSettings } from "./egress";
import { WorkerStack } from "./worker-stack";

/**
 * Settings for one deployment stage, committed under `stages/<stage>.json` and
 * selected with `--context kado:stage=<stage>`. Context passed explicitly
 * still wins, so the CLI's remembered options keep working.
 */
/** A stage's settings file: context keys and their values. */
const StageFile = z.record(z.string(), z.unknown());

const settingsFor = (app: App) => {
  const stage = app.node.tryGetContext("kado:stage") as string | undefined;
  let file: Record<string, unknown> = {};
  if (stage !== undefined) {
    if (!/^[a-z][a-z0-9-]*$/.test(stage)) {
      throw new Error(`kado:stage "${stage}" is not a stage name`);
    }
    const path = join(__dirname, "..", "stages", `${stage}.json`);
    if (!existsSync(path)) throw new Error(`no stage file ${path}`);
    file = StageFile.parse(JSON.parse(readFileSync(path, "utf8")));
  }
  const value = (key: string): unknown =>
    app.node.tryGetContext(key) ?? file[key];
  return {
    value,
    string: (key: string, fallback?: string) => {
      const v = value(key);
      if (v === undefined) return fallback;
      return typeof v === "string" ? v : JSON.stringify(v);
    },
    number: (key: string, fallback: number) => {
      const v = value(key);
      return v === undefined ? fallback : Number(v);
    },
  };
};

/**
 * One installation: a retained data stack and an application stack. Limits
 * come from context so an owner can tune them without editing code.
 */
export const buildInstallation = (app: App, env?: Environment) => {
  const settings = settingsFor(app);
  const name = settings.string("kado:installationName", "kado")!;
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(name)) {
    throw new Error(
      `installation name "${name}" must be lowercase letters, digits, and dashes`,
    );
  }

  const domainName = settings.string("kado:domainName");
  if (
    domainName !== undefined &&
    !/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(domainName)
  ) {
    throw new Error(`kado:domainName "${domainName}" is not a host name`);
  }

  const data = new DataStack(app, `${name}-data`, {
    env,
    artifactRetentionDays: settings.number("kado:artifactRetentionDays", 90),
  });
  const egress = parseEgressSettings(settings.value("kado:egress"));
  const application = new AppStack(app, `${name}-app`, {
    env,
    installationName: name,
    egressEnforce: egress.mode !== "open" && egress.enforce,
    table: data.table,
    artifacts: data.artifacts,
    screenshots: data.screenshots,
    screenshotsDomain: data.screenshotsDomain,
    leaseSeconds: settings.number("kado:leaseSeconds", 120),
    defaultMonthlyCapUsd: settings.number("kado:defaultMonthlyCapUsd", 100),
    apiRateLimit: settings.number("kado:apiRateLimit", 20),
    apiBurstLimit: settings.number("kado:apiBurstLimit", 40),
    logRetention: RetentionDays.ONE_MONTH,
    domainName,
    routerModel: settings.string(
      "kado:routerModel",
      "us.anthropic.claude-haiku-5-5",
    )!,
    // Who hears about any alarm. Context first, then the deploy's
    // environment (a CI variable).
    alarmEmail:
      settings.string("kado:alarmEmail") ??
      (process.env.KADO_ALARM_EMAIL || undefined),
  });
  application.addStackDependency(data);

  // Worker pools, only when asked for: `kado:cloudWorker=fargate`. The
  // pools themselves are coordinator records, created with `kado pool`.
  const cloudWorker = settings.string("kado:cloudWorker");
  let worker: WorkerStack | undefined;
  if (cloudWorker !== undefined && cloudWorker !== "fargate") {
    throw new Error(`kado:cloudWorker must be "fargate", not "${cloudWorker}"`);
  }
  if (cloudWorker === "fargate") {
    worker = new WorkerStack(app, `${name}-worker`, {
      env,
      installationName: name,
      coordinatorUrl: application.apiUrl,
      table: data.table,
      artifacts: data.artifacts,
      decoyKey: application.decoyKey,
      bedrock: String(settings.value("kado:cloudWorkerBedrock")) === "true",
      bedrockModel: settings.string(
        "kado:cloudWorkerModel",
        "us.anthropic.claude-sonnet-5-5",
      )!,
      settings: settings.string("kado:cloudWorkerSettings"),
      logRetention: RetentionDays.ONE_MONTH,
      alarmTopic: application.alarmTopic,
      egress,
      workerImage: settings.string("kado:workerImage"),
      egressImage: settings.string("kado:egressImage"),
      spendAlarmTokensPerHour:
        settings.value("kado:spendAlarmTokensPerHour") === undefined
          ? undefined
          : settings.number("kado:spendAlarmTokensPerHour", 0),
    });
    worker.addStackDependency(application);
  }

  for (const stack of [data, application, ...(worker ? [worker] : [])]) {
    Tags.of(stack).add("kado:installation", name);
  }
  return { data, application, worker };
};
