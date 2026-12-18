import { Help, type Command } from "commander";
import { cliUi, type CliUi } from "./ui";

const GROUP_HEADINGS: ReadonlyArray<{
  readonly heading: string;
  readonly commands: ReadonlyArray<string>;
}> = [
  {
    heading: "01 // Getting started & daily use:",
    commands: ["login", "logout", "auth", "chat", "config", "guide", "help"],
  },
  {
    heading: "02 // Local worker:",
    commands: ["worker", "doctor", "update"],
  },
  {
    heading: "03 // Self-hosting & deployment:",
    commands: ["init", "deploy", "attach", "local", "connect", "migrate"],
  },
  {
    heading: "04 // Organization & operator:",
    commands: [
      "org",
      "roles",
      "board",
      "repo",
      "pool",
      "models",
      "workflows",
      "secret",
      "grant",
      "task",
      "status",
      "github",
      "slack",
      "agents",
      "cloud",
    ],
  },
  {
    heading: "05 // Agent runtime (internal):",
    commands: ["notes", "github-token", "assistant"],
  },
];

const WORKER_GROUPS: ReadonlyArray<{
  readonly heading: string;
  readonly commands: ReadonlyArray<string>;
}> = [
  {
    heading: "01 // Setup & readiness:",
    commands: ["setup", "check", "start", "enroll"],
  },
  {
    heading: "02 // Daily control & service:",
    commands: ["pause", "resume", "service", "set"],
  },
  {
    heading: "03 // Pool approvals & operator:",
    commands: [
      "requests",
      "approve",
      "deny",
      "list",
      "join",
      "leave",
      "revoke",
    ],
  },
];

const orderMap = (
  groups: ReadonlyArray<{
    readonly heading: string;
    readonly commands: ReadonlyArray<string>;
  }>,
) => {
  const headingOf = new Map<string, string>();
  const rankOf = new Map<string, number>();
  let rank = 0;
  for (const g of groups) {
    for (const name of g.commands) {
      headingOf.set(name, g.heading);
      rankOf.set(name, rank++);
    }
  }
  return { headingOf, rankOf };
};

const rootOrder = orderMap(GROUP_HEADINGS);
const workerOrder = orderMap(WORKER_GROUPS);

/**
 * Configures Commander v15 native command grouping, deterministic section order,
 * visibility filtering, and Kado-themed help typography across the CLI.
 */
export const configureKadoHelp = (
  program: Command,
  showTopLevel: (name: string) => boolean,
  ui: CliUi = cliUi(),
): void => {
  for (const sub of program.commands) {
    const heading = rootOrder.headingOf.get(sub.name());
    if (heading) sub.helpGroup(heading);
    if (sub.name() === "worker") {
      for (const w of sub.commands) {
        const wHeading = workerOrder.headingOf.get(w.name());
        if (wHeading) w.helpGroup(wHeading);
      }
    }
  }
  const base = new Help();
  const sortBy = (
    list: ReadonlyArray<Command>,
    ranks: ReadonlyMap<string, number>,
  ) =>
    list.toSorted(
      (a, b) =>
        (ranks.get(a.name()) ?? Number.MAX_SAFE_INTEGER) -
        (ranks.get(b.name()) ?? Number.MAX_SAFE_INTEGER),
    );
  const helpConfig = {
    visibleCommands: (command: Command) => {
      const visible = base
        .visibleCommands(command)
        .filter(
          (c) =>
            command.parent || c.name() === "help" || showTopLevel(c.name()),
        );
      if (command === program) {
        const helpHeading = rootOrder.headingOf.get("help");
        for (const c of visible) {
          if (c.name() === "help" && helpHeading) c.helpGroup(helpHeading);
        }
        return sortBy(visible, rootOrder.rankOf);
      }
      if (command.parent === program && command.name() === "worker") {
        return sortBy(visible, workerOrder.rankOf);
      }
      return visible;
    },
    groupItems: <T>(
      _unsorted: ReadonlyArray<T>,
      visible: ReadonlyArray<T>,
      getGroup: (item: T) => string,
    ): Map<string, Array<T>> => {
      const result = new Map<string, Array<T>>();
      for (const item of visible) {
        const group = getGroup(item);
        const list = result.get(group) ?? [];
        list.push(item);
        result.set(group, list);
      }
      return result;
    },
    styleTitle: (title: string) => ui.bold(ui.cerulean(title)),
    styleCommandText: (str: string) => ui.bold(str),
    styleSubcommandText: (str: string) => ui.cmd(str),
    styleOptionText: (str: string) => ui.cerulean(str),
    styleArgumentText: (str: string) => ui.ochre(str),
    styleDescriptionText: (str: string) => ui.dim(str),
  };
  program.configureHelp(helpConfig);
  const workerCmd = program.commands.find((c) => c.name() === "worker");
  if (workerCmd) workerCmd.configureHelp(helpConfig);
};
