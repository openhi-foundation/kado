import { Duration } from "aws-cdk-lib";
import {
  Alarm,
  ComparisonOperator,
  Metric,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import {
  FilterPattern,
  MetricFilter,
  type IFilterPattern,
  type ILogGroup,
} from "aws-cdk-lib/aws-logs";
import type { ITopic } from "aws-cdk-lib/aws-sns";
import type { Construct } from "constructs";

/**
 * Phase 4's alarms: metric filters on the logs Kado already writes (the
 * guard's `kado.guard` and `kado.decoy_hit` lines, Squid's access log,
 * Network Firewall's alerts, DNS Firewall's query log) and a few alarms
 * on them. Only a decoy pages from day one. While egress only logs, the
 * egress and guard alarms are named LogOnly and page nobody: they're for
 * the week of review before enforcing. Enforcing, refusals page only when
 * they keep coming well past what a repository's deny list stops.
 */

/** Every installation's security metrics, apart from another's in the account. */
export const securityNamespace = (installationName: string) =>
  `Kado/${installationName}/Security`;

/** The metrics the filters write. */
export const SECURITY_METRICS = {
  guardDenied: "GuardDenied",
  guardHeld: "GuardHeld",
  decoyHits: "DecoyHits",
  egressDenied: "EgressDenied",
  egressOfflist: "EgressOfflist",
  firewallAlerts: "FirewallAlerts",
  firewallDrops: "FirewallDrops",
  dnsAlerted: "DnsAlerted",
  dnsBlocked: "DnsBlocked",
} as const;

const guardLine = (decision: string) =>
  FilterPattern.all(
    FilterPattern.stringValue("$.msg", "=", "kado.guard"),
    FilterPattern.stringValue("$.decision", "=", decision),
  );

/**
 * The filters on a log group the guard writes to: the coordinator's
 * functions and the workers. Each counts into the installation's metric,
 * whichever group it came from.
 */
export const watchGuardLogs = (
  scope: Construct,
  id: string,
  logGroup: ILogGroup,
  namespace: string,
) => {
  const filters: Array<[string, string, IFilterPattern]> = [
    ["Denied", SECURITY_METRICS.guardDenied, guardLine("deny")],
    ["Held", SECURITY_METRICS.guardHeld, guardLine("hold")],
    [
      "Decoy",
      SECURITY_METRICS.decoyHits,
      FilterPattern.stringValue("$.msg", "=", "kado.decoy_hit"),
    ],
  ];
  for (const [name, metricName, filterPattern] of filters) {
    new MetricFilter(scope, `${id}${name}Filter`, {
      logGroup,
      metricNamespace: namespace,
      metricName,
      filterPattern,
      metricValue: "1",
      defaultValue: 0,
    });
  }
};

/** Squid's `kado` access log: time, client, pool user, method, URL, status, result. */
const SQUID_FIELDS = ["ts", "client", "user", "method", "url", "status"];

/**
 * The egress logs: Squid's refusals per pool and its OFFLIST lines, the
 * firewall's alerts and drops, DNS Firewall's alerts and blocks, and a
 * Kado worker token's shape in any of them, which counts as a decoy hit:
 * no real worker token ever goes into a URL or a name lookup either.
 */
export const watchEgressLogs = (
  scope: Construct,
  args: {
    readonly namespace: string;
    readonly proxy?: ILogGroup;
    readonly firewall?: ILogGroup;
    readonly dns: ILogGroup;
  },
) => {
  const filter = (
    id: string,
    logGroup: ILogGroup,
    metricName: string,
    filterPattern: IFilterPattern,
    dimensions?: Record<string, string>,
  ) =>
    new MetricFilter(scope, id, {
      logGroup,
      metricNamespace: args.namespace,
      metricName,
      filterPattern,
      metricValue: "1",
      ...(dimensions ? { dimensions } : { defaultValue: 0 }),
    });
  const decoyShape = FilterPattern.allTerms("kwt_wrk_");
  if (args.proxy) {
    // 407s count: a bad or missing credential is a refusal too.
    const denied = FilterPattern.spaceDelimited(...SQUID_FIELDS, "result")
      .whereString("result", "=", "TCP_DENIED*")
      .whereString("ts", "!=", "OFFLIST");
    const offlist = FilterPattern.spaceDelimited(
      "mark",
      ...SQUID_FIELDS,
    ).whereString("mark", "=", "OFFLIST");
    // Once without a dimension for the alarm, once per pool to see which.
    filter(
      "ProxyDeniedFilter",
      args.proxy,
      SECURITY_METRICS.egressDenied,
      denied,
    );
    filter(
      "ProxyDeniedByPoolFilter",
      args.proxy,
      SECURITY_METRICS.egressDenied,
      denied,
      { Pool: "$user" },
    );
    filter(
      "ProxyOfflistFilter",
      args.proxy,
      SECURITY_METRICS.egressOfflist,
      offlist,
    );
    filter(
      "ProxyOfflistByPoolFilter",
      args.proxy,
      SECURITY_METRICS.egressOfflist,
      offlist,
      { Pool: "$user" },
    );
    filter(
      "ProxyDecoyFilter",
      args.proxy,
      SECURITY_METRICS.decoyHits,
      decoyShape,
    );
  }
  if (args.firewall) {
    // Allowed hosts pass without an alert, so every alert is off the list.
    filter(
      "FirewallAlertsFilter",
      args.firewall,
      SECURITY_METRICS.firewallAlerts,
      FilterPattern.stringValue("$.event.event_type", "=", "alert"),
    );
    filter(
      "FirewallDropsFilter",
      args.firewall,
      SECURITY_METRICS.firewallDrops,
      FilterPattern.stringValue("$.event.alert.action", "=", "blocked"),
    );
  }
  filter(
    "DnsAlertedFilter",
    args.dns,
    SECURITY_METRICS.dnsAlerted,
    FilterPattern.stringValue("$.firewall_rule_action", "=", "ALERT"),
  );
  filter(
    "DnsBlockedFilter",
    args.dns,
    SECURITY_METRICS.dnsBlocked,
    FilterPattern.stringValue("$.firewall_rule_action", "=", "BLOCK"),
  );
  filter("DnsDecoyFilter", args.dns, SECURITY_METRICS.decoyHits, decoyShape);
};

const sum = (namespace: string, metricName: string, period: Duration) =>
  new Metric({ namespace, metricName, statistic: "Sum", period });

/** An alarm on one security metric; without `topic` it pages nobody. */
const alarmOn = (
  scope: Construct,
  id: string,
  args: {
    readonly metric: Metric;
    readonly threshold: number;
    readonly description: string;
    readonly topic?: ITopic;
  },
) => {
  const alarm = new Alarm(scope, id, {
    alarmDescription: args.description,
    metric: args.metric,
    threshold: args.threshold,
    evaluationPeriods: 1,
    comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: TreatMissingData.NOT_BREACHING,
  });
  if (args.topic) alarm.addAlarmAction(new SnsAction(args.topic));
  return alarm;
};

/**
 * Refusals or holds in an hour that page once egress enforces. A deny-list
 * stop or a held post is normal; twenty in an hour means something keeps
 * trying.
 */
export const GUARD_ALARM_PER_HOUR = 20;
/** The same, counted but paging nobody, while egress only logs. */
export const GUARD_LOG_ONLY_PER_HOUR = 5;
/** Squid refusals in 15 minutes that mean an agent keeps hitting blocked hosts. */
export const EGRESS_DENIED_PER_15_MINUTES = 20;
/** Off-list requests in an hour that a log-only alarm notes. */
export const LOG_ONLY_PER_HOUR = 50;

/**
 * The guard's alarms, in the stack that holds the alarm topic. A decoy hit
 * pages at once, always. Refusals and holds page only once egress
 * enforces, and only when they keep coming; before that they're LogOnly
 * alarms with no action, for the review.
 */
export const guardAlarms = (
  scope: Construct,
  namespace: string,
  topic: ITopic,
  args: { readonly enforce: boolean },
) => {
  alarmOn(scope, "DecoyHitAlarm", {
    metric: sum(namespace, SECURITY_METRICS.decoyHits, Duration.minutes(1)),
    threshold: 1,
    topic,
    description:
      "A decoy value Kado planted in a run turned up in something leaving it, or in a proxy or DNS log. Something read it and tried to send it: look at the run in the logs (kado.decoy_hit) and the text it read.",
  });
  const { enforce } = args;
  const logOnly = enforce ? "" : "LogOnly";
  const threshold = enforce ? GUARD_ALARM_PER_HOUR : GUARD_LOG_ONLY_PER_HOUR;
  const note = enforce ? "" : " Log only: this pages nobody.";
  alarmOn(scope, `GuardDenied${logOnly}Alarm`, {
    metric: sum(namespace, SECURITY_METRICS.guardDenied, Duration.hours(1)),
    threshold,
    ...(enforce ? { topic } : {}),
    description: `Kado's guard refused ${threshold} or more actions in an hour. Each one stopped a run; many may mean planted instructions. Look for kado.guard lines with decision deny.${note}`,
  });
  alarmOn(scope, `GuardHeld${logOnly}Alarm`, {
    metric: sum(namespace, SECURITY_METRICS.guardHeld, Duration.hours(1)),
    threshold,
    ...(enforce ? { topic } : {}),
    description: `Kado held ${threshold} or more posts or actions for a person in an hour. Look for kado.guard lines with decision hold.${note}`,
  });
};

/**
 * The egress alarms. Enforcing, they page on refusals that keep coming.
 * Logging only, they count what would have been refused, under LogOnly
 * names, and page nobody.
 */
export const egressAlarms = (
  scope: Construct,
  args: {
    readonly namespace: string;
    readonly topic: ITopic;
    readonly enforce: boolean;
    readonly proxy: boolean;
    readonly firewall: boolean;
  },
) => {
  const { namespace, enforce } = args;
  const topic = enforce ? args.topic : undefined;
  const logOnly = enforce ? "" : "LogOnly";
  const quarter = Duration.minutes(15);
  const hour = Duration.hours(1);
  if (args.proxy) {
    alarmOn(scope, `EgressDenied${logOnly}Alarm`, {
      metric: enforce
        ? sum(namespace, SECURITY_METRICS.egressDenied, quarter)
        : sum(namespace, SECURITY_METRICS.egressOfflist, hour),
      threshold: enforce ? EGRESS_DENIED_PER_15_MINUTES : LOG_ONLY_PER_HOUR,
      ...(topic ? { topic } : {}),
      description: enforce
        ? `Kado's egress proxy refused ${EGRESS_DENIED_PER_15_MINUTES} or more requests in 15 minutes: an agent keeps trying blocked hosts. The EgressDenied metric by Pool says which pool.`
        : `Log only: ${LOG_ONLY_PER_HOUR} or more requests in an hour went to hosts off the allowlist (OFFLIST). Review them before enforcing; this pages nobody.`,
    });
  }
  if (args.firewall) {
    alarmOn(scope, `FirewallDrops${logOnly}Alarm`, {
      metric: enforce
        ? sum(namespace, SECURITY_METRICS.firewallDrops, quarter)
        : sum(namespace, SECURITY_METRICS.firewallAlerts, hour),
      threshold: enforce ? EGRESS_DENIED_PER_15_MINUTES : LOG_ONLY_PER_HOUR,
      ...(topic ? { topic } : {}),
      description: enforce
        ? `The egress firewall dropped ${EGRESS_DENIED_PER_15_MINUTES} or more connections in 15 minutes: an agent keeps trying blocked hosts.`
        : `Log only: ${LOG_ONLY_PER_HOUR} or more connections in an hour went to hosts off the allowlist. Review them before enforcing; this pages nobody.`,
    });
  }
  alarmOn(scope, `DnsBlocked${logOnly}Alarm`, {
    metric: enforce
      ? sum(namespace, SECURITY_METRICS.dnsBlocked, quarter)
      : sum(namespace, SECURITY_METRICS.dnsAlerted, hour),
    threshold: enforce ? EGRESS_DENIED_PER_15_MINUTES : LOG_ONLY_PER_HOUR,
    ...(topic ? { topic } : {}),
    description: enforce
      ? `DNS Firewall blocked ${EGRESS_DENIED_PER_15_MINUTES} or more lookups in 15 minutes from the workers: something keeps looking up names off the allowlist, which can carry data out.`
      : `Log only: ${LOG_ONLY_PER_HOUR} or more lookups in an hour were for names off the allowlist. Review them before enforcing; this pages nobody.`,
  });
};

/**
 * Bytes a day through the pool's EFS that page. Elastic throughput bills per
 * GB read or written (about $0.03 and $0.06), so 500 GB is roughly $20: well
 * above a normal day ($1 to $7), well below 3 November's $44.
 */
export const EFS_BYTES_PER_DAY = 500 * 1024 ** 3;

/**
 * An alarm on the pool file system's daily data transferred, so a day of
 * package installs over EFS is noticed while it's cheap.
 */
export const efsThroughputAlarm = (
  scope: Construct,
  args: { readonly fileSystemId: string; readonly topic: ITopic },
) =>
  alarmOn(scope, "EfsDataTransferAlarm", {
    metric: new Metric({
      namespace: "AWS/EFS",
      metricName: "MeteredIOBytes",
      dimensionsMap: { FileSystemId: args.fileSystemId },
      statistic: "Sum",
      period: Duration.days(1),
    }),
    threshold: EFS_BYTES_PER_DAY,
    topic: args.topic,
    description:
      "The workers' EFS moved 500 GB or more in a day, which Elastic throughput bills per GB. Package caches belong on local disk; look for something reading or writing them on the tools mount.",
  });
