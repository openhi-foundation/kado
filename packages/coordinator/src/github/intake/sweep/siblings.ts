import type { Intake } from "../context";
import { isPermissionError } from "../../app";
import type { Installation } from "./installations";
import { sameIgnoreCase } from "../../../substrate/utils/strings";

async function siblingOwners(ctx: Intake, owner: string, strict: boolean) {
  try {
    const scope = await ctx.store.kadoOrgFor({ githubOwner: owner });

    return scope?.githubOrgs;
  } catch (error) {
    if (strict && isPermissionError(error)) {
      throw error;
    }

    return [];
  }
}

async function siblingInstallation(ctx: Intake, org: string, strict: boolean) {
  try {
    return { org, installationId: await ctx.app.installationFor(org) };
  } catch (error) {
    if (strict && isPermissionError(error)) {
      throw error;
    }

    return undefined;
  }
}

export async function loadSiblingInstallations(
  ctx: Intake,
  owner: string,
  strict: boolean,
) {
  const siblings: Installation[] = [];

  for (const org of (await siblingOwners(ctx, owner, strict)) ?? []) {
    await addSibling(ctx, org, { owner, strict, siblings });
  }

  return siblings;
}

async function addSibling(
  ctx: Intake,
  org: string,
  {
    owner,
    strict,
    siblings,
  }: { owner: string; strict: boolean; siblings: Installation[] },
) {
  if (sameIgnoreCase(org, owner)) {
    return;
  }

  const candidate = await siblingInstallation(ctx, org, strict);

  if (candidate) {
    siblings.push(candidate);
  }
}
