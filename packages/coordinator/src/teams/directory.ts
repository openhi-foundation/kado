/**
 * Which Kado org a Teams tenant belongs to, and which GitHub login a Teams
 * person acts as. Both are set up by an admin; anything not listed here is
 * refused, so a tenant or person nobody mapped never reaches the assistant.
 */
export interface TeamsDirectory {
  /** The Kado org id a tenant is mapped to. */
  orgOfTenant(tenantId: string): Promise<string | undefined>;
  /** The GitHub login a person (by Entra ID object id) acts as in a tenant. */
  loginOf(tenantId: string, aadObjectId: string): Promise<string | undefined>;
}

export interface TeamsMapping {
  readonly tenants: Readonly<Record<string, string>>;
  /** `tenantId/aadObjectId` to a GitHub login. */
  readonly users: Readonly<Record<string, string>>;
}

/** A directory from a fixed mapping, such as an org's settings. */
export class StaticTeamsDirectory implements TeamsDirectory {
  private readonly tenants: ReadonlyMap<string, string>;
  private readonly users: ReadonlyMap<string, string>;

  /** Keys are matched case-insensitively: GUIDs are, whatever an admin typed. */
  public constructor(mapping: TeamsMapping) {
    const lower = (m: Readonly<Record<string, string>>) =>
      new Map(Object.entries(m).map(([k, v]) => [k.toLowerCase(), v]));
    this.tenants = lower(mapping.tenants);
    this.users = lower(mapping.users);
  }

  public async orgOfTenant(tenantId: string) {
    return this.tenants.get(tenantId.toLowerCase());
  }

  public async loginOf(tenantId: string, aadObjectId: string) {
    return this.users.get(`${tenantId}/${aadObjectId}`.toLowerCase());
  }
}
