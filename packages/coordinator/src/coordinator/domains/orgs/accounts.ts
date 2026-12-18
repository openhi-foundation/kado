import { CoordinatorError } from "../../../errors";
import type { KadoOrgScope } from "../../../kado-orgs";
import { orgOfOne } from "../../../kado-orgs";
import type { CoordinatorContext } from "../../../substrate/middleware/context";
import { orgSpend } from "../budget/spend-view";

export const scopeOf = (
  ctx: CoordinatorContext,
  ref: string,
): Promise<KadoOrgScope> => ctx.kadoOrgs.resolve(ref);

export const scopeByPk = (
  ctx: CoordinatorContext,
  pk: string,
): Promise<KadoOrgScope> =>
  pk.startsWith("KORG#")
    ? scopeOf(ctx, pk.slice(5))
    : Promise.resolve(orgOfOne(pk.replace(/^ORG#/, "")));

export const kadoOrgId = async (
  ctx: CoordinatorContext,
  ref: string,
): Promise<string> => {
  const scope = await scopeOf(ctx, ref);

  if (!scope.seeded) {
    throw new CoordinatorError(
      "not_found",
      `no Kado org ${ref}; make one with kado org create`,
    );
  }

  return scope.id;
};

export const kadoOrgView = async (ctx: CoordinatorContext, ref: string) => {
  const [org, spend] = await Promise.all([
    ctx.kadoOrgs.view(ref),
    orgSpend(ctx, ref),
  ]);

  return { ...org, spend };
};
