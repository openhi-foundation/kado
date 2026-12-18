import { MODEL_SIZES } from "@kado/protocol";
import {
  DEFAULT_LOCAL_IMAGE,
  LAPTOP_MODEL_KEYS,
  PUBLISHED_WORKER_IMAGE,
} from "@kado/worker";
import { EGRESS_IMAGE, PUBLISHED_EGRESS_IMAGE } from "./egress-sidecar";
import {
  defaultMaxSize,
  defaultSizes,
  formatModelServerList,
  MODEL_SIZE_GUIDE,
} from "./setup";
import { cliUi } from "./ui";
import type { CliUi } from "./ui";
import { legacyHost, resolveHostAdapter } from "./platform/registry";
import type { HostSelection, HostPlatformAdapter } from "./platform/types";

export interface GuideTopic {
  readonly id: string;
  readonly summary: string;
  readonly lines: (
    ui: CliUi,
    windows?: boolean,
    adapter?: HostPlatformAdapter,
  ) => ReadonlyArray<string>;
}

/**
 * Built-in CLI guides rendered directly from shared worker/CLI constants so
 * terminal help stays in sync with runtime behavior.
 */
export const GUIDE_TOPICS: ReadonlyArray<GuideTopic> = [
  {
    id: "quickstart",
    summary: "install, sign in, chat, and set up a local worker",
    lines: (ui, windows, adapter = legacyHost(windows)) => [
      ui.banner("Quickstart guide"),
      "",
      ...(adapter.guide.quickstartInstallNote
        ? [adapter.guide.quickstartInstallNote, ""]
        : []),
      ui.section(1, "Sign in"),
      "  Defaults to OpenHI Cloud (pass --url for a self-hosted installation):",
      `    ${ui.cmd("kado login")}`,
      "",
      ui.section(2, "Chat from your terminal"),
      `    ${ui.cmd("kado chat")}`,
      "",
      ui.section(3, "Turn this computer into a worker"),
      adapter.guide.quickstartWorkerNote,
      `    ${ui.cmd("kado worker setup")}`,
      "",
      ui.section(4, "Verify readiness"),
      `    ${ui.cmd("kado worker check")}`,
      ...adapter.guide.quickstartExtraVerifyLines(ui),
      "",
      ui.dim(
        `More topics: ${GUIDE_TOPICS.filter((t) => t.id !== "quickstart")
          .map((t, idx) => ui.cmd(idx === 0 ? `kado guide ${t.id}` : t.id))
          .join(" | ")}`,
      ),
    ],
  },
  {
    id: "sizes",
    summary: "what tiny, small, medium, large, and huge work sizes mean",
    lines: (ui) => [
      ui.banner("Work sizes"),
      "",
      "Picking a maximum work size allows this computer to run that size and",
      "every smaller size below it (for example, large covers tiny through large).",
      "",
      ui.panel(
        "Size scale",
        MODEL_SIZES.map((size) => ({
          label: size,
          value: MODEL_SIZE_GUIDE[size],
        })),
      ),
      "",
      ui.bold("Recommendations:"),
      `  ${ui.cerulean("-")} Local model (Ollama, LM Studio, vLLM, Unsloth): ${ui.bold(defaultMaxSize(true))}`,
      `  ${ui.cerulean("-")} Paid models (Claude, OpenAI, OpenRouter):       ${ui.bold(defaultMaxSize(false))}`,
      "",
      `Set non-interactively: ${ui.cmd(`kado worker setup --sizes ${defaultSizes(false).join(",")}`)}`,
    ],
  },
  {
    id: "models",
    summary: "local free model servers vs paid API models",
    lines: (ui) => [
      ui.banner("Models (local vs paid)"),
      "",
      "Local models run free work on your own hardware through OpenCode inside",
      "Kado's worker container (reaching your host via host.docker.internal).",
      "",
      ui.panel("Discovery & options", [
        { label: "Auto-detected", value: formatModelServerList() },
        {
          label: "Custom URL",
          value: ui.cmd(
            "kado worker setup --local-model-url http://127.0.0.1:1234/v1",
          ),
        },
        {
          label: "Server API key",
          value: ui.cmd(
            "kado worker setup --local-model-url http://127.0.0.1:1234/v1 --api-key-env MY_KEY",
          ),
        },
        { label: "Paid only", value: ui.cmd("kado worker setup --no-local") },
      ]),
      "",
      `See ${ui.cmd("kado guide credentials")} for paid model keys and Claude subscriptions.`,
    ],
  },
  {
    id: "containers",
    summary: "why Kado uses containers and how worker images are pulled",
    lines: (ui, windows, adapter = legacyHost(windows)) => [
      ui.banner("Containers & worker images"),
      "",
      "Agents never run directly on your host. Kado runs every task inside an",
      "isolated container with separate OS users and a local model proxy so the",
      "agent never sees your API keys or home directory.",
      "",
      ui.panel("Container defaults", [
        {
          label: "Runtime",
          value: adapter.containers.guideRuntimeSummary,
        },
        {
          label: "Worker image",
          value: `${PUBLISHED_WORKER_IMAGE} (or local ${DEFAULT_LOCAL_IMAGE})`,
        },
        {
          label: "Egress image",
          value: `${PUBLISHED_EGRESS_IMAGE} (or local ${EGRESS_IMAGE})`,
        },
      ]),
      "",
      "If the container runtime is stopped during setup or reboot,",
      `${ui.cmd("kado worker start")} waits automatically with backoff and pulls the`,
      "published images once the container runtime answers.",
    ],
  },
  {
    id: "credentials",
    summary: "how model keys and Claude subscriptions reach the worker safely",
    lines: (ui, windows, adapter = legacyHost(windows)) => [
      ui.banner("Model credentials"),
      "",
      "Keys go only to the worker's local model proxy, never into the agent process.",
      "",
      ui.panel("Credential options", [
        { label: "Shell env vars", value: LAPTOP_MODEL_KEYS.join(", ") },
        ...adapter.guide.credentialStorageRows(ui),
        {
          label: "Claude (1 year)",
          value:
            ui.cmd("claude setup-token") +
            ` -> ${adapter.guide.claudeTokenHint}`,
        },
        {
          label: "Claude (current)",
          value:
            ui.cmd("--claude-login") + ` ${adapter.guide.claudeLoginScope}`,
        },
      ]),
    ],
  },
];

export const GUIDE_TOPIC_IDS: ReadonlyArray<string> = GUIDE_TOPICS.map(
  (t) => t.id,
);

export const findGuideTopic = (name: string): GuideTopic | undefined => {
  const key = name.trim().toLowerCase();
  return GUIDE_TOPICS.find((t) => t.id === key);
};

export const renderGuide = (
  topicName?: string,
  ui: CliUi = cliUi(),
  platform?: HostSelection,
): string => {
  if (!topicName) {
    return [
      ui.banner("Built-in CLI guides"),
      "",
      ui.panel(
        "Topics",
        GUIDE_TOPICS.map((t) => ({
          label: ui.cmd(`kado guide ${t.id}`),
          value: t.summary,
        })),
      ),
      "",
      ui.dim(
        `Run ${ui.cmd("kado guide <topic>")} to read one, or ${ui.cmd("kado <command> --help")} for flags.`,
      ),
    ].join("\n");
  }

  const found = findGuideTopic(topicName);

  if (!found) {
    throw new Error(
      `unknown guide topic "${topicName}"; topics are ${GUIDE_TOPICS.map((t) => t.id).join(", ")}`,
    );
  }

  return found.lines(ui, undefined, resolveHostAdapter(platform)).join("\n");
};
