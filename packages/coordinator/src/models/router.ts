import {
  capTier,
  ModelSize,
  type RoleDefinition,
  sizeRank,
  tierOfSize,
} from "@kado/protocol";
import { z } from "zod";
import { BedrockChatModel, type ChatModel } from "../assistant/model";
import { CoordinatorError } from "../errors";
import { ModelProviderRegistry } from "../regulated";
import {
  AnthropicChatModel,
  OpenAIChatModel,
  type ModelKeys,
} from "./providers";

export interface ResolveChatModelInput {
  readonly provider: string;
  readonly model: string;
  readonly keys: ModelKeys;
  readonly baseUrl?: string;
  readonly maxTokens?: number;
  readonly registry?: ModelProviderRegistry;
  /** Must be chosen explicitly so protected-data policy is never defaulted silently. */
  readonly protectedData: boolean;
  /** Reject text-only built-in providers when the caller invokes tool-calling turns. */
  readonly requireTools?: boolean;
}

/**
 * Resolve a model provider name through Kado's built-ins or the installation's
 * `ModelProviderRegistry`. Unknown names and protected-data mismatches fail
 * closed; this never falls back to another provider.
 */
export const resolveChatModel = (input: ResolveChatModelInput): ChatModel => {
  switch (input.provider) {
    case "bedrock":
      return new BedrockChatModel(input.model, undefined, input.maxTokens);
    case "anthropic":
      if (input.requireTools) {
        throw new CoordinatorError(
          "unavailable",
          `the built-in ${input.provider} provider is text-only and can't serve tool-calling turns; use bedrock or register a tool-capable provider via installModelProviders()`,
        );
      }
      if (!input.keys.anthropic) {
        throw new Error("no Anthropic API key is stored");
      }
      return new AnthropicChatModel(
        input.model,
        input.keys.anthropic,
        input.baseUrl,
      );
    case "openai":
      if (input.requireTools) {
        throw new CoordinatorError(
          "unavailable",
          `the built-in ${input.provider} provider is text-only and can't serve tool-calling turns; use bedrock or register a tool-capable provider via installModelProviders()`,
        );
      }
      return new OpenAIChatModel(input.model, input.keys.openai, input.baseUrl);
    default:
      if (!input.registry) {
        throw new CoordinatorError(
          "unavailable",
          `the ${input.provider} model provider isn't configured here`,
        );
      }
      return input.registry.create(input.provider, input.model, input.keys, {
        baseUrl: input.baseUrl,
        protectedData: input.protectedData,
      });
  }
};

/** The router model's answer: each field is checked where it's used. */
const RouterReply = z.object({
  intent: z.unknown().optional(),
  tier: z.unknown().optional(),
  reaction: z.string().nullish(),
  needed: z.unknown().optional(),
  answers: z.unknown().optional(),
  machine: z.unknown().optional(),
  role: z.string().nullish(),
});

export interface Route {
  /**
   * A request for work in a repository, a conversation, or (for a thread
   * reply that doesn't mention Kado) people talking among themselves.
   */
  readonly intent: "work" | "talk" | "answer" | "none";
  readonly tier: ModelSize;
  /** A model asked for by name, for runtimes that have it. */
  readonly model?: string;
  /** A Slack emoji to react to the message with, when one fits. */
  readonly reaction?: string;
  /**
   * Whether answering needs a machine with a checkout. Without one, Kado
   * answers in the coordinator with its own tools, and hands the turn to a
   * machine only if it turns out to need one. A request for work never
   * does: this turn opens its ticket and starts it, and the change itself
   * runs on a machine of its own.
   */
  readonly machine: boolean;
  /**
   * The role the request is for, from the organization's roles when the
   * router was given them: one of their names.
   */
  readonly role?: string;
}

/** Added when the router has roles to pick from. */
const ROLES = (
  roles: ReadonlyArray<Pick<RoleDefinition, "name" | "description">>,
) =>
  [
    'Also add "role": the name of the role below that fits the request best, by what it asks for and how big it is.',
    ...(roles.some((r) => r.name === "jr-engineer") &&
    roles.some((r) => r.name === "sr-engineer")
      ? [
          "Prefer jr-engineer for well-scoped small chores, doc or fixture cleanups, string or argument replacements and single-concern edits, even when they are a ticket: a Sr Engineer takes over if the Jr Engineer's run fails. Choose sr-engineer for tickets that are not small chores: multi-file architecture, security-sensitive, risky or tricky changes, or deep investigations. The tier label alone does not decide the role. When unsure between the two for a small, clear edit, choose jr-engineer.",
        ]
      : []),
    ...roles.map(
      (r) => `- ${r.name}: ${r.description.replace(/\s+/g, " ").trim()}`,
    ),
  ].join("\n");

const SYSTEM = [
  "You route messages sent to Kado, a coworker that does coding work on GitHub repositories and helps run project boards.",
  'Reply with JSON only: {"intent": "work" | "talk", "tier": "small" | "medium" | "large", "machine": true | false, "reaction": "<emoji name>" | ""}.',
  '"work" is a request to change code, fix, build or write something in a repository, or to work on an issue. "talk" is everything else: questions, setting things up, issues, boards, sprints, greetings.',
  'tier is how much thinking it needs: "small" for greetings, quick questions and lookups; "medium" for most work and setup; "large" for big, risky or tricky changes and deep investigations.',
  "machine is whether answering needs a computer with a checkout of the code: true for reading or changing code beyond a file or two, running anything (tests, builds, scripts), looking through a repository's files, or debugging a failure from its logs. false when Kado's own tools are enough: creating, updating, commenting on or moving issues and cards, the status of work, questions about boards, people and PRs, proposals, settings, secrets, and remembering things. When unsure, false.",
  'reaction is a Slack emoji name a friendly coworker might react with, such as "eyes", "thinking_face", "wave", "tada", "+1", "mag" or "hammer_and_wrench", or "" when none fits. Leave it empty about half the time; never react to bad news with a cheerful one.',
].join("\n");

/** Added when Kado wasn't mentioned: it decides whether to answer at all. */
const OPTIONAL = [
  "This message is a reply in a Slack thread Kado is part of, but it doesn't mention Kado. People may be talking to each other.",
  'Also add "needed": true when it is for Kado: it asks Kado something, answers a question Kado asked, continues what someone was asking Kado, or is plainly addressed to it. Add "needed": false when people are talking among themselves, or it needs no reply (thanks, ok, an emoji, a side remark).',
].join("\n");

/** Added while Kado's work waits on a question in this thread. */
const ANSWERING = (question: string) =>
  [
    `Kado's work in this thread is waiting for an answer to: "${question.replace(/"/g, "'")}"`,
    'Also add "answers": true when the message answers that question, even briefly or by picking an option. Add "answers": false when it is about something else, asks something new, or is people talking among themselves.',
  ].join("\n");

/** Names people use for a model's size, whoever serves it. */
const NAMED_TIERS: Record<string, ModelSize> = {
  haiku: "small",
  mini: "small",
  small: "small",
  sonnet: "medium",
  opus: "large",
  large: "large",
};

/**
 * "with opus" picks a tier; "with gpt-5" or "using model x" names a model
 * outright. Agent names ("with codex") are left for picking the agent.
 */
export const namedModel = (
  text: string,
): { tier?: ModelSize; model?: string } | undefined => {
  const match =
    /\b(?:with|using)\s+(?:the\s+)?(?:model\s+)?([a-z][\w.:-]*)/i.exec(text);
  if (!match) return undefined;
  const name = match[1].toLowerCase();
  if (NAMED_TIERS[name]) return { tier: NAMED_TIERS[name] };
  if (
    /^(gpt|o\d|claude-|gemini|llama|qwen|mistral|deepseek|us\.anthropic)/.test(
      name,
    )
  ) {
    return { model: match[1] };
  }
  return undefined;
};

/**
 * Pick a message's intent and tier with a small model, then apply what the
 * person named and the caps. When the router can't be reached, a message is
 * a conversation at the medium size.
 */
export const route = async (
  model: ChatModel | undefined,
  text: string,
  options: {
    readonly cap?: ModelSize;
    readonly replying?: boolean;
    /** Kado wasn't mentioned: answering is optional. */
    readonly optional?: boolean;
    /** The thread's last few lines, oldest first, for judging a reply. */
    readonly recent?: ReadonlyArray<string>;
    /** What the thread's work is waiting to be told. */
    readonly question?: string;
    /** The organization's roles, built-ins included, to pick one from. */
    readonly roles?: ReadonlyArray<
      Pick<RoleDefinition, "name" | "description"> &
        Partial<Pick<RoleDefinition, "size">>
    >;
  } = {},
): Promise<Route> => {
  // Without a router, a reply to a waiting question is its answer.
  let routed: Route = {
    intent: options.question ? "answer" : "talk",
    tier: "medium",
    machine: false,
  };
  const roles = options.roles;
  if (model) {
    try {
      const recent = options.recent?.length
        ? `The thread so far:\n${options.recent.join("\n")}\n\nThe new message:\n`
        : "";
      const reply = await model.converse({
        system: [
          SYSTEM,
          ...(options.optional ? [OPTIONAL] : []),
          ...(options.question ? [ANSWERING(options.question)] : []),
          ...(roles?.length ? [ROLES(roles)] : []),
        ].join("\n"),
        messages: [
          {
            role: "user",
            content: [
              {
                text: options.replying
                  ? `(A reply in an ongoing conversation with Kado.)\n${recent}${text}`
                  : `${recent}${text}`,
              },
            ],
          },
        ],
        tools: [],
      });
      const raw = reply.message.content
        .flatMap((b) => ("text" in b ? [b.text] : []))
        .join("");
      const json = RouterReply.parse(
        JSON.parse(/\{[\s\S]*\}/.exec(raw)?.[0] ?? "{}"),
      );
      const reaction = (json.reaction ?? "").replace(/:/g, "").trim();
      const intent: Route["intent"] =
        options.question && json.answers === true
          ? "answer"
          : options.optional && json.needed === false
            ? "none"
            : json.intent === "work"
              ? "work"
              : "talk";
      const role = (json.role ?? "").trim().toLowerCase();
      const picked = roles?.find((r) => r.name === role);
      const named = ModelSize.safeParse(json.tier);
      const tier: ModelSize = named.success ? named.data : "medium";
      routed = {
        intent,
        // For work, a role picked for its size sets the tier when that is
        // smaller: a "medium" tier would otherwise ask a Jr Engineer for a
        // medium model and leave its small ones (Ergo) out. A "large" tier
        // is the router's call that the work is risky, so it stays.
        tier:
          intent === "work" &&
          sizeRank(tier) < sizeRank("large") &&
          picked?.size &&
          sizeRank(tier) > sizeRank(picked.size)
            ? tierOfSize(picked.size)
            : tier,
        machine: intent === "talk" && json.machine === true,
        ...(roles?.some((r) => r.name === role) ? { role } : {}),
        ...(/^[a-z0-9_+-]{1,40}$/.test(reaction) ? { reaction } : {}),
      };
    } catch {
      // The router is a convenience; without it, talk at the medium size
      // (and answer, mentioned or not).
    }
  }
  const named = namedModel(text);
  return {
    ...routed,
    tier: capTier(named?.tier ?? routed.tier, options.cap),
    ...(named?.model ? { model: named.model } : {}),
  };
};
