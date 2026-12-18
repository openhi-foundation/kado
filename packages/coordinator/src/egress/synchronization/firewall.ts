import {
  DescribeRuleGroupCommand,
  UpdateRuleGroupCommand,
} from "@aws-sdk/client-network-firewall";
import type { DescribeRuleGroupCommandOutput } from "@aws-sdk/client-network-firewall";
import {
  ListFirewallDomainsCommand,
  UpdateFirewallDomainsCommand,
} from "@aws-sdk/client-route53resolver";
import type { ListFirewallDomainsCommandOutput } from "@aws-sdk/client-route53resolver";
import { dnsFirewallDomains } from "@kado/protocol";
import { suricataRules } from "../aws";
import type { EgressSyncOptions } from "../sync";

/** The most domains one UpdateFirewallDomains call takes. */
const DNS_DOMAINS_PER_CALL = 1000;

export async function syncFirewall(
  firewall: NonNullable<EgressSyncOptions["firewall"]>,
  arn: string,
  list: readonly string[],
) {
  const rules = suricataRules(list);

  const current: Partial<DescribeRuleGroupCommandOutput> = await firewall.send(
    new DescribeRuleGroupCommand({ RuleGroupArn: arn }),
  );

  if (current.RuleGroup?.RulesSource?.RulesString === rules) {
    return [];
  }

  await firewall.send(
    new UpdateRuleGroupCommand({
      RuleGroupArn: arn,
      UpdateToken: current.UpdateToken,
      Type: "STATEFUL",
      RuleGroup: {
        ...current.RuleGroup,
        RulesSource: { RulesString: rules },
      },
    }),
  );

  return ["firewall"];
}

type DomainList = {
  resolver: NonNullable<EgressSyncOptions["resolver"]>;
  id: string;
};

const normal = (d: string) => d.toLowerCase().replace(/\.$/, "");

async function readDomains({ resolver, id }: DomainList) {
  const have: string[] = [];
  let next: string | undefined;

  async function readPage() {
    const page: Partial<ListFirewallDomainsCommandOutput> = await resolver.send(
      new ListFirewallDomainsCommand({
        FirewallDomainListId: id,
        MaxResults: 1000,
        NextToken: next,
      }),
    );

    have.push(...(page.Domains ?? []));
    next = page.NextToken;
  }

  do {
    await readPage();
  } while (next);

  return [...new Set(have.map(normal))].toSorted();
}

export async function syncDns(
  options: EgressSyncOptions,
  list: readonly string[],
  target: DomainList,
) {
  const { resolver, id } = target;
  const wanted = dnsFirewallDomains(list, { extra: options.config.dnsExtra });
  const current = await readDomains(target);

  if (JSON.stringify(current) === JSON.stringify(wanted)) {
    return [];
  }

  if (wanted.length > DNS_DOMAINS_PER_CALL) {
    options.log?.("egress DNS list too long; keeping the first domains", {
      domains: wanted.length,
    });
  }

  await resolver.send(
    new UpdateFirewallDomainsCommand({
      FirewallDomainListId: id,
      Operation: "REPLACE",
      Domains: wanted.slice(0, DNS_DOMAINS_PER_CALL),
    }),
  );

  return ["dns"];
}
