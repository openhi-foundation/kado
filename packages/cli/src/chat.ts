import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { kadoHome } from "@kado/worker";
import { remoteOwner } from "./gh-owner";
import { HttpError, readSession, type StoredSession } from "./session";

/** What a person set with `kado config set`. */
export interface CliConfig {
  readonly org?: string;
}

/** Settings `kado config set` takes, and what each is for. */
export const CONFIG_KEYS = {
  org: "the Kado org `kado chat` talks to when nothing else says which",
} as const;

export const configPath = (home = kadoHome()) => join(home, "config.json");

const readJson = async <T>(path: string): Promise<T | undefined> => {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

const writePrivate = async (path: string, value: unknown) => {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
};

export const readConfig = async (home = kadoHome()): Promise<CliConfig> =>
  (await readJson<CliConfig>(configPath(home))) ?? {};

export const writeConfig = (config: CliConfig, home = kadoHome()) =>
  writePrivate(configPath(home), config);

/** `kado chat` talks as a person: without one signed in, it doesn't run. */
export const requireSession = async (
  home = kadoHome(),
): Promise<StoredSession> => {
  const session = await readSession(home);
  if (!session) throw new Error("not signed in; run kado login");
  return session;
};

/** A Kado org the person belongs to, as the installation lists it. */
export interface ChatOrg {
  readonly id: string;
  readonly name: string;
  readonly githubOrgs: ReadonlyArray<string>;
}

/** Where the org came from, for saying so. */
export type OrgSource =
  | "--org"
  | "KADO_ORG"
  | "the git remote"
  | "kado config"
  | "your only org"
  | "this conversation";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What someone typed as an org, as the id of a listed org when it names one. */
const named = (value: string, orgs: ReadonlyArray<ChatOrg>): string =>
  orgs.find((o) => same(o.id, value) || same(o.name, value))?.id ?? value;

/**
 * Which Kado org a command talks to, the way the AWS CLI picks a profile;
 * the first that applies wins:
 * 1. `--org`
 * 2. `KADO_ORG`
 * 3. the current repository's remote owner, when it belongs to exactly one
 *    of the person's orgs
 * 4. what `kado config set org` saved
 * 5. the person's only org
 * Otherwise it stops and lists the orgs: it never guesses.
 */
export const pickOrg = async (args: {
  readonly flag?: string;
  readonly env?: string;
  /** The owner of the current repository's git remote, if there is one. */
  readonly remoteOwner?: string;
  readonly configured?: string;
  /** The person's orgs; read only when a step needs them. */
  readonly orgs: () => Promise<ReadonlyArray<ChatOrg>>;
}): Promise<{ readonly org: string; readonly source: OrgSource }> => {
  // Said outright, the org goes to the server as it is: it resolves it and
  // checks membership, so the person's orgs aren't listed on every run.
  const flag = args.flag?.trim();
  if (flag) return { org: flag, source: "--org" };
  const env = args.env?.trim();
  if (env) return { org: env, source: "KADO_ORG" };
  const orgs = await args.orgs();
  if (args.remoteOwner) {
    const owner = args.remoteOwner;
    const matching = orgs.filter((o) =>
      o.githubOrgs.some((g) => same(g, owner)),
    );
    if (matching.length === 1) {
      return { org: matching[0].id, source: "the git remote" };
    }
  }
  const configured = args.configured?.trim();
  if (configured) {
    return { org: named(configured, orgs), source: "kado config" };
  }
  if (orgs.length === 1) return { org: orgs[0].id, source: "your only org" };
  throw new Error(
    orgs.length
      ? `Which org? You belong to ${orgs.map((o) => o.id).join(", ")}. Pass --org <org>, set KADO_ORG, or run kado config set org <org>.`
      : "You don't belong to any Kado org, so there is nobody to talk to. Ask an admin of your GitHub organization to connect it to Kado.",
  );
};

/** What `kado chat` remembers between runs: the conversations it can continue. */
interface ChatState {
  readonly last?: string;
  readonly conversations: Record<
    string,
    { readonly org: string; readonly pending: ReadonlyArray<string> }
  >;
}

const MAX_KEPT = 20;

export const chatStatePath = (home = kadoHome()) => join(home, "chat.json");

const readState = async (home: string): Promise<ChatState> =>
  (await readJson<ChatState>(chatStatePath(home))) ?? { conversations: {} };

const remember = async (
  home: string,
  id: string,
  entry: { org: string; pending: ReadonlyArray<string> },
) => {
  const state = await readState(home);
  const conversations = { ...state.conversations };
  delete conversations[id];
  conversations[id] = entry;
  const kept = Object.entries(conversations).slice(-MAX_KEPT);
  await writePrivate(chatStatePath(home), {
    last: id,
    conversations: Object.fromEntries(kept),
  });
};

/** What the installation says to one message. */
interface Reply {
  readonly conversationId: string;
  readonly org: { readonly id: string; readonly name: string };
  readonly reply: string;
  readonly actions: ReadonlyArray<{
    readonly tool: string;
    readonly links: ReadonlyArray<string>;
  }>;
  readonly pending: ReadonlyArray<{
    readonly id: string;
    readonly summary: string;
  }>;
}

export interface ChatIo {
  /** A person at a terminal, who can be asked and kept in a conversation. */
  readonly interactive: boolean;
  out(text: string): void;
  /** Ask one line; undefined at the end of input. */
  ask(question: string): Promise<string | undefined>;
}

export interface ChatOptions {
  readonly message?: string;
  readonly org?: string;
  readonly continue?: boolean;
  readonly conversation?: string;
  readonly yes?: boolean;
  readonly json?: boolean;
}

/** The owner of the current repository's `origin`, when there is one. */
export const currentRemoteOwner = (cwd = process.cwd()): string | undefined => {
  try {
    return remoteOwner(
      execFileSync("git", ["remote", "get-url", "origin"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } catch {
    return undefined;
  }
};

/** A line of the terminal's own: what Kado would do, to be confirmed. */
const heldLines = (reply: Reply) => [
  `Kado would do this in ${reply.org.name}:`,
  ...reply.pending.map((p) => `  - ${p.summary.replace(/\n/g, "\n    ")}`),
];

/**
 * `kado chat`: the same conversation as Slack or a GitHub mention, from a
 * terminal, as the person signed in. One message prints the reply; none
 * opens a conversation.
 */
export const runChat = async (args: {
  readonly client: {
    call<T>(method: string, path: string, body?: unknown): Promise<T>;
  };
  readonly options: ChatOptions;
  readonly io: ChatIo;
  readonly env?: NodeJS.ProcessEnv;
  readonly remoteOwner?: string;
  readonly home?: string;
}): Promise<void> => {
  const { client, options, io } = args;
  const env = args.env ?? process.env;
  const home = args.home ?? kadoHome();
  const state = await readState(home);
  const continued =
    options.conversation ?? (options.continue ? state.last : undefined);
  if (options.continue && !continued) {
    throw new Error(
      "there's no conversation to continue; start one with kado chat",
    );
  }
  const earlier = continued ? state.conversations[continued] : undefined;
  const message = options.message?.trim();
  if (!message && !options.yes && (options.json || !io.interactive)) {
    throw new Error(
      'say what you want: kado chat "<message>" (an interactive conversation needs a terminal, and --json takes a message)',
    );
  }

  // A conversation stays in the org it started in unless --org says otherwise.
  let orgs: Promise<ReadonlyArray<ChatOrg>> | undefined;
  const listed = () =>
    (orgs ??= client
      .call<{ orgs: Array<ChatOrg> }>("GET", "/v1/me/orgs")
      .then((r) => r.orgs));
  const chosen =
    earlier && !options.org
      ? { org: earlier.org, source: "this conversation" as OrgSource }
      : await pickOrg({
          flag: options.org,
          env: env.KADO_ORG,
          remoteOwner: args.remoteOwner,
          configured: (await readConfig(home)).org,
          orgs: listed,
        });

  let conversationId = continued;
  const send = async (body: Record<string, unknown>): Promise<Reply> => {
    try {
      const reply = await client.call<Reply>("POST", "/v1/me/chat", {
        org: chosen.org,
        ...(conversationId ? { conversationId } : {}),
        ...body,
      });
      conversationId = reply.conversationId;
      await remember(home, reply.conversationId, {
        org: reply.org.id,
        pending: reply.pending.map((p) => p.id),
      });
      return reply;
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        throw new Error("your sign-in has ended; run kado login");
      }
      throw error;
    }
  };

  /** Carry out what a reply held; what Kado says it came to. */
  const confirm = (pending: ReadonlyArray<string>) =>
    send({ confirm: pending });

  const show = async (reply: Reply): Promise<string | undefined> => {
    let confirmed: string | undefined;
    if (!options.json) {
      io.out(`[${reply.org.name}] ${reply.reply}`);
      for (const a of reply.actions) {
        if (a.links.length) io.out(`  ${a.tool}: ${a.links.join(" ")}`);
      }
      if (reply.pending.length) heldLines(reply).forEach((l) => io.out(l));
    }
    if (reply.pending.length) {
      const ids = reply.pending.map((p) => p.id);
      const yes =
        options.yes ||
        (io.interactive && !options.json
          ? /^y(es)?$/i.test(
              (
                (await io.ask(`Do it in ${reply.org.name}? [y/N] `)) ?? ""
              ).trim(),
            )
          : false);
      if (yes) {
        const done = await confirm(ids);
        confirmed = done.reply;
        if (!options.json) io.out(`[${done.org.name}] ${confirmed}`);
      } else if (!options.json) {
        io.out(
          io.interactive
            ? "Not done."
            : `Nothing done yet. To confirm, run: kado chat --conversation ${reply.conversationId} --yes`,
        );
      }
    }
    return confirmed;
  };

  if (!message) {
    // Only a yes to what an earlier run held.
    if (options.yes && continued && earlier?.pending.length) {
      const done = await confirm(earlier.pending);
      if (options.json) {
        io.out(
          JSON.stringify({
            conversationId: done.conversationId,
            org: done.org,
            confirmed: done.reply,
          }),
        );
      } else {
        io.out(`[${done.org.name}] ${done.reply}`);
      }
      return;
    }
    if (options.yes) {
      throw new Error("nothing is held for a yes in that conversation");
    }
    io.out(
      `Talking to Kado for ${chosen.org} (from ${chosen.source}). Ask for anything you would ask in Slack; Ctrl-D or "exit" ends it.`,
    );
    for (;;) {
      const line = (await io.ask("> "))?.trim();
      if (line === undefined || /^(exit|quit)$/i.test(line)) return;
      if (!line) continue;
      await show(await send({ message: line }));
    }
  }

  const reply = await send({ message });
  const confirmed = await show(reply);
  if (options.json) {
    io.out(
      JSON.stringify({
        conversationId: reply.conversationId,
        org: reply.org,
        reply: reply.reply,
        actions: reply.actions,
        pending: confirmed === undefined ? reply.pending : [],
        ...(confirmed === undefined ? {} : { confirmed }),
      }),
    );
  }
};

/** The terminal as `kado chat`'s input and output. */
export const terminalIo = (): ChatIo & { close(): void } => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ended = new Promise<undefined>((done) =>
    rl.once("close", () => done(undefined)),
  );
  return {
    out: (text) => console.log(text),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    ask: (question) => Promise.race([rl.question(question), ended]),
    close: () => rl.close(),
  };
};
