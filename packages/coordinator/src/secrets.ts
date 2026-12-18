import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DeleteCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import {
  MAX_SECRET_FIELDS,
  MAX_SECRET_VALUE,
  SecretField,
  SecretName,
  type SecretMetadata,
} from "@kado/protocol";
import { z } from "zod";
import { CoordinatorError } from "./errors";
import { orgOfOne, type KadoOrgResolver, type KadoOrgScope } from "./kado-orgs";
import { key } from "./table";
import { textValue } from "./text";

/**
 * Where secret values are kept: Secrets Manager in the cloud, memory in
 * specs and on a local installation. Values never touch the table.
 */
export interface SecretValues {
  get(id: string): Promise<Record<string, string> | undefined>;
  put(id: string, fields: Record<string, string>): Promise<void>;
  remove(id: string): Promise<void>;
}

const errorName = (error: unknown) =>
  (error as { name?: string } | undefined)?.name ?? "";

/** A secret kept as a JSON object of text values, such as keys or tokens. */
export const StringFields = z.record(z.string(), z.string());

/**
 * Secrets Manager, one secret per login, named `<prefix>/<org>/<name>`
 * with its fields as JSON. The coordinator's role reaches only that prefix.
 */
export class AwsSecretValues implements SecretValues {
  public constructor(
    private readonly prefix: string,
    private readonly client = new SecretsManagerClient({}),
  ) {}

  private name(id: string) {
    return `${this.prefix}/${id}`;
  }

  public async get(id: string): Promise<Record<string, string> | undefined> {
    try {
      const result = await this.client.send(
        new GetSecretValueCommand({ SecretId: this.name(id) }),
      );
      return StringFields.parse(JSON.parse(result.SecretString ?? "{}"));
    } catch (error) {
      if (errorName(error) === "ResourceNotFoundException") return undefined;
      throw error;
    }
  }

  public async put(id: string, fields: Record<string, string>): Promise<void> {
    const value = JSON.stringify(fields);
    try {
      await this.client.send(
        new PutSecretValueCommand({
          SecretId: this.name(id),
          SecretString: value,
        }),
      );
      return;
    } catch (error) {
      if (errorName(error) !== "ResourceNotFoundException") throw error;
    }
    await this.client.send(
      new CreateSecretCommand({
        Name: this.name(id),
        Description: "A login Kado's QA runs may use",
        SecretString: value,
      }),
    );
  }

  public async remove(id: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteSecretCommand({
          SecretId: this.name(id),
          // People expect "delete" to mean gone, not recoverable for weeks.
          ForceDeleteWithoutRecovery: true,
        }),
      );
    } catch (error) {
      if (errorName(error) !== "ResourceNotFoundException") throw error;
    }
  }
}

/** Values held in memory, for specs and a local installation. */
export class MemorySecretValues implements SecretValues {
  private readonly values = new Map<string, Record<string, string>>();

  public get(id: string): Promise<Record<string, string> | undefined> {
    const found = this.values.get(id);
    return Promise.resolve(found ? { ...found } : undefined);
  }

  public put(id: string, fields: Record<string, string>): Promise<void> {
    this.values.set(id, { ...fields });
    return Promise.resolve();
  }

  public remove(id: string): Promise<void> {
    this.values.delete(id);
    return Promise.resolve();
  }
}

/** A secret's name, checked: lowercase letters, digits and dashes. */
export const secretName = (name: string): string => {
  const parsed = SecretName.safeParse(name);
  if (!parsed.success) {
    throw new CoordinatorError(
      "bad_request",
      `${JSON.stringify(name)} isn't a secret name: lowercase letters, digits and dashes, up to 40`,
    );
  }
  return parsed.data;
};

const checkFields = (fields: Record<string, string>) => {
  const names = Object.keys(fields);
  if (!names.length || names.length > MAX_SECRET_FIELDS) {
    throw new CoordinatorError(
      "bad_request",
      `a secret has between 1 and ${MAX_SECRET_FIELDS} fields`,
    );
  }
  for (const [field, value] of Object.entries(fields)) {
    if (!SecretField.safeParse(field).success) {
      throw new CoordinatorError(
        "bad_request",
        `${JSON.stringify(field)} isn't a field name, such as username or password`,
      );
    }
    if (!value || value.length > MAX_SECRET_VALUE) {
      throw new CoordinatorError(
        "bad_request",
        `${field} must have a value of at most ${MAX_SECRET_VALUE} characters`,
      );
    }
  }
};

/**
 * Where a login is kept in the secret store: `<login>/<name>` for a
 * GitHub organization's, as before Kado orgs, and `korg/<id>/<name>` for a
 * Kado org's (GitHub logins have no slash, so the two never meet).
 */
const valueId = (scope: KadoOrgScope, name: string) =>
  scope.seeded ? `korg/${scope.id}/${name}` : `${scope.id}/${name}`;

/** Where a kept login's values are: as recorded, else where they always were. */
const valueOf = (item: Record<string, unknown>) =>
  item.valueId
    ? textValue.parse(item.valueId)
    : `${String(item.owner).toLowerCase()}/${String(item.name)}`;

/**
 * Logins a Kado org's QA runs may use, such as a staging account, from
 * any repository in any of its GitHub organizations. The table keeps who
 * set each one, when, and its field names; the values sit in the secret
 * store, and only a QA run's worker, and redaction, read them.
 */
export class SecretStore {
  public constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly secrets: SecretValues,
    private readonly now: () => Date = () => new Date(),
    /** Kado orgs; without them each GitHub organization keeps its own. */
    private readonly orgs?: KadoOrgResolver,
  ) {}

  private async scopeOf(owner: string): Promise<KadoOrgScope> {
    return this.orgs ? this.orgs.resolve(owner) : orgOfOne(owner);
  }

  /** Every row an owner's logins have, the Kado org's own over its fallbacks. */
  private async rows(
    scope: KadoOrgScope,
  ): Promise<Array<Record<string, unknown>>> {
    const found = new Map<string, Record<string, unknown>>();
    for (const pk of [scope.pk, ...scope.fallback]) {
      let start: Record<string, unknown> | undefined;
      do {
        const page = await this.client.send(
          new QueryCommand({
            TableName: this.tableName,
            KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
            ExpressionAttributeValues: { ":pk": pk, ":sk": "SECRET#" },
            ExclusiveStartKey: start,
          }),
        );
        for (const item of page.Items ?? []) {
          if (!found.has(String(item.sk))) found.set(String(item.sk), item);
        }
        start = page.LastEvaluatedKey;
      } while (start);
    }
    return [...found.values()];
  }

  /** Store a login's values and what Kado may know about it. */
  public async set(
    owner: string,
    name: string,
    input: {
      readonly description?: string;
      readonly fields: Record<string, string>;
      readonly createdBy: string;
    },
  ): Promise<SecretMetadata> {
    const checked = secretName(name);
    checkFields(input.fields);
    const scope = await this.scopeOf(owner);
    const where = valueId(scope, checked);
    await this.secrets.put(where, input.fields);
    const metadata: SecretMetadata = {
      owner: scope.id,
      name: checked,
      description: (input.description ?? "").trim().slice(0, 500),
      fields: Object.keys(input.fields).sort(),
      createdBy: input.createdBy,
      updatedAt: this.now().toISOString(),
    };
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...key.scoped(scope.pk, `SECRET#${checked}`),
          type: "secret",
          ...metadata,
          valueId: where,
        },
      }),
    );
    return metadata;
  }

  /**
   * Every login a Kado org has, by name, for its id or any of its GitHub
   * organizations: never their values.
   */
  public async list(owner: string): Promise<Array<SecretMetadata>> {
    const scope = await this.scopeOf(owner);
    return (await this.rows(scope))
      .map((item) => ({
        owner: String(item.owner),
        name: String(item.name),
        description: textValue.parse(item.description ?? ""),
        fields: (item.fields as Array<string> | undefined) ?? [],
        createdBy: textValue.parse(item.createdBy ?? ""),
        updatedAt: textValue.parse(item.updatedAt ?? ""),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Forget a login: its values and its record, and until the Kado org is
   * migrated, a GitHub organization's of the same name, so it doesn't
   * come back.
   */
  public async remove(owner: string, name: string): Promise<boolean> {
    const checked = secretName(name);
    const scope = await this.scopeOf(owner);
    let existed = false;
    for (const pk of [scope.pk, ...scope.fallback]) {
      const { Attributes } = await this.client.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: key.scoped(pk, `SECRET#${checked}`),
          ReturnValues: "ALL_OLD",
        }),
      );
      if (Attributes) {
        existed = true;
        await this.secrets.remove(valueOf(Attributes));
      }
    }
    if (!existed) await this.secrets.remove(valueId(scope, checked));
    return existed;
  }

  /**
   * Every login's values, for a QA run's worker and for redacting what
   * Kado posts from one. One whose values are gone is left out.
   */
  public async values(
    owner: string,
  ): Promise<Array<{ name: string; fields: Record<string, string> }>> {
    const out: Array<{ name: string; fields: Record<string, string> }> = [];
    const rows = (await this.rows(await this.scopeOf(owner))).sort((a, b) =>
      String(a.name).localeCompare(String(b.name)),
    );
    for (const row of rows) {
      const fields = await this.secrets.get(valueOf(row));
      if (fields) out.push({ name: String(row.name), fields });
    }
    return out;
  }
}
