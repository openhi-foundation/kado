import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "bun:test";
import { buildInstallation } from "../src/kado";

const build = (egress?: Record<string, unknown>) => {
  const app = new App({
    context: {
      "kado:cloudWorker": "fargate",
      ...(egress ? { "kado:egress": egress } : {}),
    },
  });
  const { application, worker } = buildInstallation(app, {
    account: "111111111111",
    region: "us-east-1",
  });
  return {
    app: Template.fromStack(application),
    worker: Template.fromStack(worker!),
  };
};

type Resource = { Type: string; Properties: Record<string, unknown> };

const resources = (template: Template, type: string) =>
  Object.entries(template.findResources(type)) as Array<[string, Resource]>;

/** Each alarm by logical id prefix: its metric, threshold and whether it pages. */
const alarms = (template: Template) =>
  Object.fromEntries(
    resources(template, "AWS::CloudWatch::Alarm").map(([id, r]) => [
      id.replace(/[0-9A-F]{8}$/, ""),
      {
        metric: r.Properties.MetricName,
        threshold: r.Properties.Threshold,
        pages: Boolean(
          (r.Properties.AlarmActions as unknown[] | undefined)?.length,
        ),
      },
    ]),
  );

/** Each metric filter: the metric it writes and its pattern. */
const filters = (template: Template) =>
  resources(template, "AWS::Logs::MetricFilter").map(([, r]) => {
    const t = (
      r.Properties.MetricTransformations as Array<Record<string, unknown>>
    )[0];
    return {
      metric: t.MetricName as string,
      namespace: t.MetricNamespace as string,
      pattern: r.Properties.FilterPattern as string,
      dimensions: t.Dimensions,
    };
  });

describe("the security alarms", () => {
  it("count the guard's lines in every coordinator function's logs, and page only on a decoy while egress logs", () => {
    const { app } = build();
    const fns = resources(app, "AWS::Lambda::Function").length;
    const guard = filters(app);
    expect(guard.every((f) => f.namespace === "Kado/kado/Security")).toBe(true);
    for (const metric of ["GuardDenied", "GuardHeld", "DecoyHits"]) {
      expect(guard.filter((f) => f.metric === metric).length).toBe(fns);
    }
    expect(guard.find((f) => f.metric === "GuardHeld")?.pattern).toBe(
      '{ ($.msg = "kado.guard") && ($.decision = "hold") }',
    );
    expect(guard.find((f) => f.metric === "DecoyHits")?.pattern).toBe(
      '{ $.msg = "kado.decoy_hit" }',
    );
    const a = alarms(app);
    expect(a.DecoyHitAlarm).toEqual({
      metric: "DecoyHits",
      threshold: 1,
      pages: true,
    });
    // A deny-list stop is routine: refusals and holds page nobody until
    // egress enforces.
    expect(a.GuardDeniedLogOnlyAlarm).toEqual({
      metric: "GuardDenied",
      threshold: 5,
      pages: false,
    });
    expect(a.GuardHeldLogOnlyAlarm).toEqual({
      metric: "GuardHeld",
      threshold: 5,
      pages: false,
    });
    expect(a.GuardDeniedAlarm).toBeUndefined();
  });

  it("pages on refusals and holds once egress enforces, well past routine stops", () => {
    const a = alarms(build({ mode: "proxy", enforce: true }).app);
    expect(a.GuardDeniedAlarm).toEqual({
      metric: "GuardDenied",
      threshold: 20,
      pages: true,
    });
    expect(a.GuardHeldAlarm).toEqual({
      metric: "GuardHeld",
      threshold: 20,
      pages: true,
    });
    expect(a.DecoyHitAlarm).toMatchObject({ pages: true });
    expect(
      Object.keys(alarms(build({ mode: "open", enforce: true }).app)),
    ).toContain("GuardDeniedLogOnlyAlarm");
  });

  it("logging only, counts off-list egress under LogOnly names that page nobody", () => {
    const { worker } = build();
    const f = filters(worker);
    expect(
      f.filter((x) => x.metric === "EgressDenied").map((x) => x.dimensions),
    ).toEqual([undefined, [{ Key: "Pool", Value: "$user" }]]);
    expect(f.find((x) => x.metric === "EgressOfflist")?.pattern).toBe(
      '[mark = "OFFLIST", ts, client, user, method, url, status]',
    );
    expect(f.find((x) => x.metric === "EgressDenied")?.pattern).toContain(
      'result = "TCP_DENIED*"',
    );
    // A 407 counts as a refusal.
    expect(
      f
        .filter((x) => x.metric === "EgressDenied")
        .some((x) => String(x.pattern).includes("407")),
    ).toBe(false);
    expect(f.find((x) => x.metric === "DnsAlerted")?.pattern).toBe(
      '{ $.firewall_rule_action = "ALERT" }',
    );
    // The worker's own guard lines, and a worker token's shape in the
    // proxy or DNS logs, which no real token ever reaches.
    expect(
      f.filter((x) => x.metric === "DecoyHits").map((x) => x.pattern),
    ).toEqual(['{ $.msg = "kado.decoy_hit" }', '"kwt_wrk_"', '"kwt_wrk_"']);
    expect(alarms(worker)).toMatchObject({
      EgressDeniedLogOnlyAlarm: {
        metric: "EgressOfflist",
        threshold: 50,
        pages: false,
      },
      DnsBlockedLogOnlyAlarm: { metric: "DnsAlerted", pages: false },
    });
  });

  it("enforcing, pages when refusals keep coming", () => {
    const { worker } = build({ mode: "proxy", enforce: true });
    expect(alarms(worker)).toMatchObject({
      EgressDeniedAlarm: { metric: "EgressDenied", threshold: 20, pages: true },
      DnsBlockedAlarm: { metric: "DnsBlocked", pages: true },
    });
    expect(Object.keys(alarms(worker)).some((k) => k.includes("LogOnly"))).toBe(
      false,
    );
  });

  it("watches the firewall's alerts in firewall mode", () => {
    const logOnly = build({ mode: "firewall" }).worker;
    expect(
      filters(logOnly).find((x) => x.metric === "FirewallAlerts")?.pattern,
    ).toBe('{ $.event.event_type = "alert" }');
    expect(alarms(logOnly).FirewallDropsLogOnlyAlarm).toMatchObject({
      metric: "FirewallAlerts",
      pages: false,
    });
    const enforcing = build({ mode: "firewall", enforce: true }).worker;
    expect(alarms(enforcing).FirewallDropsAlarm).toMatchObject({
      metric: "FirewallDrops",
      pages: true,
    });
  });

  it("has no egress alarms when the network is open", () => {
    const { worker } = build({ mode: "open" });
    expect(
      Object.keys(alarms(worker)).filter((k) => /Egress|Dns|Firewall/.test(k)),
    ).toEqual([]);
    expect(
      filters(worker)
        .map((f) => f.metric)
        .sort(),
    ).toEqual(["DecoyHits", "GuardDenied", "GuardHeld"]);
  });
});

describe("the EFS alarm", () => {
  it("pages when the file system moves 500 GB in a day", () => {
    const { worker } = build();
    const [, alarm] = resources(worker, "AWS::CloudWatch::Alarm").find(([id]) =>
      id.startsWith("EfsDataTransferAlarm"),
    )!;
    expect(alarm.Properties).toMatchObject({
      Namespace: "AWS/EFS",
      MetricName: "MeteredIOBytes",
      Statistic: "Sum",
      Period: 86400,
      Threshold: 500 * 1024 ** 3,
    });
    expect(alarm.Properties.AlarmActions).toHaveLength(1);
  });
});
