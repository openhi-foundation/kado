import { keyAccountOf, nestKeyId, nestKeyPrefix } from "@kado/coordinator";
import type { Connection, KadoOrgView } from "@kado/protocol";

/** What the connect and disconnect commands need from the admin API, the key store and the terminal. */
export interface NestDeps {
  readonly admin: {
    call: <T = unknown>(
      method: string,
      path: string,
      body?: unknown,
    ) => Promise<T>;
  };
  readonly secret: {
    change: (
      id: string,
      key: string | undefined,
    ) => Promise<string | undefined>;
    prune: (prefix: string, keep?: string) => Promise<void>;
  };
  readonly print: (value: unknown) => void;
  /** The path of a Kado org's route, `ref` being what the person typed. */
  readonly path: (ref: string, rest?: string) => string;
}

export interface NestRequest {
  readonly ref: string;
  readonly provider: string;
  readonly account: string;
  readonly url: string;
  readonly key: string;
  readonly mcpTools?: ReadonlyArray<{ name: string; access: string }>;
  readonly capabilities: ReadonlyArray<string>;
}

/**
 * Connect a contextnest, mcp or openhi account with its key. The key goes to
 * the secret store first, since the coordinator tests the connection with it;
 * it's taken back out (or the one it replaced restored) if the URL isn't
 * accepted. Returns the connection, or undefined when it was rolled back.
 */
export const connectNest = async (
  deps: NestDeps,
  req: NestRequest,
): Promise<Connection | undefined> => {
  const { admin, secret, print, path } = deps;
  const { ref, provider, account, mcpTools } = req;
  const view = await admin.call<KadoOrgView>("GET", path(ref));
  if (!view.seeded) {
    throw new Error(
      `${ref} isn't a Kado org yet; create one first: kado org create <id> <name>`,
    );
  }
  // The key is stored for this URL only; one kept for another URL is
  // never sent here, and this one never goes there.
  const keyId = nestKeyId(view.id, keyAccountOf(provider, account), req.url);
  const nestOf = (v: KadoOrgView) =>
    v.connections.find(
      (n) =>
        n.provider === provider &&
        n.accountId.toLowerCase() === account.toLowerCase(),
    );
  // What was connected before, to put back if the new one doesn't work.
  const before = nestOf(view);
  const started = new Date().toISOString();
  const previous = await secret.change(keyId, req.key);
  // A failed reconnect: this key goes, and a nest that worked at another
  // URL is connected there again (its key is still kept for that URL).
  const undo = async () => {
    await secret.change(keyId, previous);
    if (before?.url && before.url !== req.url) {
      const back = await admin
        .call<Connection>("PUT", path(ref, "/connections"), {
          provider,
          accountId: account,
          url: before.url,
          hasSecret: true,
          ...(before.mcpTools ? { mcpTools: before.mcpTools } : {}),
          capabilities: before.capabilities,
        })
        .catch(() => undefined);
      print(
        back?.status === "active"
          ? `The nest is connected at ${before.url} again.`
          : `Couldn't connect the nest at ${before.url} again; run kado org connect with that URL and its key.`,
      );
    }
  };
  let connection: Connection;
  try {
    connection = await admin.call<Connection>(
      "PUT",
      path(ref, "/connections"),
      {
        provider,
        accountId: account,
        url: req.url,
        hasSecret: true,
        ...(mcpTools ? { mcpTools } : {}),
        ...(req.capabilities.length ? { capabilities: req.capabilities } : {}),
      },
    );
  } catch (error) {
    // Only a request cut off in flight may have saved and tested the
    // connection; then a test made since this command started shows it
    // worked. Anything else, or an older record, rolls back.
    const message = error instanceof Error ? error.message : "";
    const cutOff =
      error instanceof TypeError || /timed out|timeout/i.test(message);
    const saved = cutOff
      ? await admin
          .call<KadoOrgView>("GET", path(ref))
          .then(nestOf)
          .catch(() => undefined)
      : undefined;
    if (
      !saved ||
      saved.url !== req.url ||
      saved.status !== "active" ||
      saved.lastError ||
      !saved.lastUsedAt ||
      saved.lastUsedAt < started
    ) {
      await undo();
      throw error;
    }
    connection = saved;
  }
  print(connection);
  if (connection.status === "failed") {
    process.exitCode = 1;
    print(
      `Kado couldn't read the nest: ${connection.lastError ?? "no reason given"}`,
    );
    await undo();
    return undefined;
  }
  // Keys kept for the nest's earlier URLs aren't needed any more, unless
  // another admin has pointed it elsewhere since.
  const now = nestOf(await admin.call<KadoOrgView>("GET", path(ref)));
  if (now?.url === req.url) {
    await secret.prune(
      nestKeyPrefix(view.id, keyAccountOf(provider, account)),
      keyId,
    );
  }
  return connection;
};

/** Drop the keys of a disconnected account: the connection is already gone. */
export const pruneNestKeys = async (
  deps: NestDeps,
  ref: string,
  provider: string,
  account: string,
): Promise<void> => {
  const view = await deps.admin.call<KadoOrgView>("GET", deps.path(ref));
  await deps.secret.prune(
    nestKeyPrefix(view.id, keyAccountOf(provider, account)),
  );
};
