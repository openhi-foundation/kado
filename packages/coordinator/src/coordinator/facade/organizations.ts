import type { KadoOrgs } from "../../kado-orgs";
import type {
  Connection,
  ConnectionProvider,
  ConnectRequest,
  FigmaWriteScope,
  MigrationReport,
} from "@kado/protocol";
import {
  kadoOrgId as resolveKadoOrgId,
  kadoOrgView as buildKadoOrgView,
} from "../domains/orgs/accounts";
import {
  connectKadoOrg as connectOrgAccount,
  disconnectKadoOrg as disconnectOrgAccount,
  migrateKadoOrgs as runMigrateKadoOrgs,
  setFigmaWrite as updateFigmaWrite,
} from "../domains/orgs/connections";
import type { FacadeMethods } from "./groups/receiver";

export const organizationMethods = {
  kadoOrgView(ref: string): ReturnType<typeof buildKadoOrgView> {
    return buildKadoOrgView(this.ctx, ref);
  },

  connectKadoOrg(
    ref: string,
    request: ConnectRequest,
    by: string,
  ): Promise<Connection> {
    return connectOrgAccount(this.ctx, { ref, request, by });
  },

  setFigmaWrite(
    ref: string,
    scope: FigmaWriteScope | null,
    by: string,
  ): Promise<Connection> {
    return updateFigmaWrite(this.ctx, { ref, scope, by });
  },

  disconnectKadoOrg(
    ref: string,
    provider: ConnectionProvider,
    account: string,
  ): Promise<void> {
    return disconnectOrgAccount(this.ctx, { ref, provider, account });
  },

  async setKadoOrgAdmins(
    ref: string,
    change: Parameters<KadoOrgs["setAdmins"]>[1],
  ): ReturnType<KadoOrgs["setAdmins"]> {
    return this.kadoOrgs.setAdmins(await this.kadoOrgId(ref), change);
  },

  async setKadoOrgEgress(
    ref: string,
    change: Parameters<KadoOrgs["setEgress"]>[1],
  ): ReturnType<KadoOrgs["setEgress"]> {
    return this.kadoOrgs.setEgress(await this.kadoOrgId(ref), change);
  },

  kadoOrgId(ref: string): Promise<string> {
    return resolveKadoOrgId(this.ctx, ref);
  },

  migrateKadoOrgs(apply: boolean): Promise<MigrationReport> {
    return runMigrateKadoOrgs(this.ctx, apply);
  },
} satisfies FacadeMethods;
