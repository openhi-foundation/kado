import { draftLimitRequest, limitItem, limitStatus } from "../../checkins/pm";
import type { Coordinator } from "../../coordinator";
import type { AssistantContext, Tool } from "../assistant";
import { Refused } from "../assistant";
import type { CheckinInput, CheckinServices } from "./input";
import { object } from "./input";

export const limits = (services: CheckinServices): Tool => ({
  spec: {
    name: "limits",
    description:
      "Read-only, in check-ins and for an organization's admins: each organization's Kado spend this month against its cap, with the month's pace, a projection, ready-made check-in wording at 70% and 90%, and a drafted request for a person to approve. In check-ins, when Kado's count and the provider's bill are more than 5% apart, billGap says so: pass its wording on in the check-in. Provider limits (model quotas, GitHub API, runners) aren't reported yet.",
    inputSchema: object({}),
  },
  run: run.bind(null, services),
});

/** Whether a login administers the Kado org of a GitHub organization. */
const isAdminOf = async (
  { github, coordinator }: CheckinServices,
  owner: string,
  login: string | undefined,
) => {
  if (!login) {
    return false;
  }

  const scope = await coordinator.kadoOrgFor({ githubOwner: owner });

  if (coordinator.kadoOrgs.isAdmin(scope, login)) {
    return true;
  }

  try {
    await github.requireOrgOwner(owner, login);

    return true;
  } catch {
    return false;
  }
};

const limitReading = (
  spend: Awaited<ReturnType<Coordinator["orgSpend"]>>,
  at: Date,
) => {
  const status = limitStatus(
    {
      name: "spend",
      used: spend.costUsd,
      limit: spend.capUsd,
      unit: "$",
    },
    at,
  );

  const item = limitItem(status, at);

  return {
    org: spend.name ?? spend.org,
    usedUsd: spend.costUsd,
    capUsd: spend.capUsd,
    level: status.level,
    projectedUsd: Math.round(status.projected * 100) / 100,
    suggestedCapUsd: status.suggested,
    ...(item && {
      checkinItem: item,
      draftRequest: draftLimitRequest(
        status,
        at,
        `${spend.name ?? spend.org}'s Kado cap`,
      ),
    }),
  };
};

const collectLimits = async (
  services: CheckinServices,
  c: AssistantContext,
  at: Date,
) => {
  const { coordinator } = services;
  const seen = new Set<string>();
  const orgs: Array<ReturnType<typeof limitReading>> = [];

  const collect = async (owner: string) => {
    if (!c.checkin && !(await isAdminOf(services, owner, c.login))) {
      return;
    }

    const spend = await coordinator.orgSpend(owner);

    if (seen.has(spend.org)) {
      return;
    }

    seen.add(spend.org);
    orgs.push(limitReading(spend, at));
  };

  for (const owner of c.owners) {
    await collect(owner);
  }

  return orgs;
};

const run = async (
  services: CheckinServices,
  _input: CheckinInput,
  c: AssistantContext,
) => {
  const { coordinator } = services;
  const orgs = await collectLimits(services, c, services.now());

  if (!orgs.length) {
    throw new Refused("only an organization's admins can read its spend");
  }

  const gap = c.checkin ? await coordinator.spendGap() : undefined;

  return {
    orgs,
    ...(gap && {
      billGap: {
        month: gap.month,
        kadoCountedUsd: Math.round(gap.kadoUsd * 100) / 100,
        providerBilledUsd: Math.round(gap.billUsd * 100) / 100,
        percentApart: Math.round(gap.gapShare * 1000) / 10,
        checkinItem: `Kado counted $${gap.kadoUsd.toFixed(2)} of model spend this month and AWS billed $${gap.billUsd.toFixed(2)}, ${Math.round(gap.gapShare * 100)}% apart. Caps use the higher figure, $${gap.useUsd.toFixed(2)}.`,
      },
    }),
    providerLimits: "not reported to Kado yet",
  };
};
