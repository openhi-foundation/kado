import { z } from "zod";
import { AgentLoopSpec, StoredAgentLoopSpec } from "./agent-loop";
import { BaseCiPolicy, StoredBaseCiPolicy } from "./boards";
import { HookPolicySpec, StoredHookPolicySpec } from "./hooks";
import { ImageSettings, StoredImageSettings } from "./images";

/** "HH:MM" on a 24-hour clock. */
const ClockTime = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "expected HH:MM, such as 09:00");

const Weekday = z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
export type Weekday = z.infer<typeof Weekday>;

/** The memory providers an organization can pick. */
export const MEMORY_PROVIDERS = ["dynamodb", "contextnest"] as const;
export type MemoryProviderName = (typeof MEMORY_PROVIDERS)[number];

/** A ContextNest selector: one line of tags, types, packs and `+`/`-` terms. */
export const MemorySelector = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .regex(/^[^\r\n]+$/, "one line");

/**
 * How a Kado org works, for Kado to fit in: its working hours, when
 * check-ins happen and nudges may go out. People's own hours, such as a
 * teammate in another time zone, are notes Kado keeps about them.
 */
const orgSettingsShape = <S extends boolean>(strict: S) => {
  const shape = {
    /** An IANA time zone, such as America/New_York. */
    timeZone: z
      .string()
      .min(1)
      .refine((zone) => {
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: zone });
          return true;
        } catch {
          return false;
        }
      }, "an IANA time zone, such as America/New_York")
      .default("America/New_York"),
    days: z.array(Weekday).min(1).default(["mon", "tue", "wed", "thu", "fri"]),
    start: ClockTime.default("09:00"),
    end: ClockTime.default("17:00"),
    /** Hours between check-ins on a board, within working hours. */
    checkinEveryHours: z.int().min(1).max(24).default(2),
    /**
     * Dollars the organization's runs may cost in a calendar month (UTC).
     * Left out, the installation's default applies. Set by an operator.
     */
    monthlyCapUsd: z.number().min(0).max(1_000_000).optional(),
    /** The share (0 to 1) of the monthly cap the Lead role may spend; left out, 30%. */
    leadShare: z.number().min(0).max(1).optional(),
    /** Which runs may generate images besides the Designer role, and how much. */
    images: (strict ? ImageSettings : StoredImageSettings).optional(),
    /**
     * Whether Kado also QAs cards people built when they enter Testing, not
     * only the ones it built. Off until an org admin turns it on.
     */
    qaPeopleCards: z.boolean().default(false),
    /**
     * Where the notes agents read come from. `dynamodb` is Kado's own
     * (learned notes, proposals, digests); `contextnest` reads the
     * organization's connected nest, read-only.
     */
    memoryProvider: z.enum(MEMORY_PROVIDERS).default("dynamodb"),
    /**
     * A ContextNest selector for the notes every run in the organization
     * reads, such as `#engineering` or `type:document + status:published`.
     * Left out, published documents.
     */
    memorySelector: MemorySelector.optional(),
    /** Default GFL agent loop applied to repositories in this organization. */
    defaultAgentLoop: (strict ? AgentLoopSpec : StoredAgentLoopSpec).optional(),
    /** Default GFL central hook workflows applied across this organization. */
    defaultHookWorkflows: z
      .array(strict ? HookPolicySpec : StoredHookPolicySpec)
      .max(20)
      .optional(),
    /** Enable the built-in OODA loop by default for unconfigured code runs. */
    enableOodaDefault: z.boolean().optional(),
    /**
     * Opt-in base-branch CI breakage auto-filing policy for this organization's
     * repositories unless overridden by a board or repository setting. Left out, off.
     */
    baseCi: (strict ? BaseCiPolicy : StoredBaseCiPolicy).optional(),
  };
  return (strict ? z.strictObject(shape) : z.object(shape)).refine(
    (s) => s.start < s.end,
    "start must be before end",
  );
};

export const OrgSettings = orgSettingsShape(true);
export type OrgSettings = z.infer<typeof OrgSettings>;

/**
 * OrgSettings as read back from storage: unknown or retired keys are
 * stripped, not rejected, so retiring a knob needs no data migration. Known
 * keys are still validated and defaulted. Writes use the strict OrgSettings.
 */
export const StoredOrgSettings = orgSettingsShape(false);

/**
 * A Kado org's spend this month against its cap, for operators: summed
 * across its GitHub organizations, with each one's share.
 */
export interface OrgSpend {
  /** The Kado org's id; a GitHub login for a Kado org of one. */
  readonly org: string;
  /** What people call it, when it has a name. */
  readonly name?: string;
  /** Each GitHub organization's share, when it has more than one. */
  readonly githubOrgs?: ReadonlyArray<{
    readonly org: string;
    readonly costUsd: number;
    readonly runs: number;
  }>;
  /** "YYYY-MM", in UTC. */
  readonly month: string;
  readonly costUsd: number;
  /**
   * How much of `costUsd` came from checking Kado's own count against the
   * provider's bill, when the bill was more than 5% higher.
   */
  readonly reconciledUsd?: number;
  /** Runs counted, whether or not they reported a cost. */
  readonly runs: number;
  readonly capUsd: number;
  /** Whether the cap is the installation's default rather than set for it. */
  readonly defaultCap: boolean;
  /** Spend as a percent of the cap, rounded; 100 or more holds new work. */
  readonly percent: number;
}

/** How one model's runs did in an organization, for comparing models. */
export interface ModelOutcomes {
  /** The organization's name for the model, or its id when it has none. */
  readonly model: string;
  /** Cards (tasks) with a pull request opened by its runs. */
  readonly cards: number;
  /** Cards whose pull requests all merged. */
  readonly finished: number;
  /** Code runs on those cards, fixes and follow-ups included. */
  readonly runs: number;
  readonly runsPerCard: number;
  readonly prs: number;
  readonly merged: number;
  /** Feedback from people per pull request. */
  readonly humanTouchesPerPr: number;
  /** Pull requests whose required checks passed the first time they finished, of those whose checks have finished. */
  readonly checksFirstTry: { readonly passed: number; readonly of: number };
  /** What the finished cards' runs cost, as the runs reported it. */
  readonly costUsd: number;
  /** That cost per merged pull request; absent when none merged. */
  readonly costPerMergedPrUsd?: number;
}

/** Models side by side for one Kado org. */
export interface ModelReport {
  readonly org: string;
  readonly models: ReadonlyArray<ModelOutcomes>;
}
