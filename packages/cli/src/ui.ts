import { resolveHostAdapter } from "./platform/registry";
import type { HostOptions, HostSelection } from "./platform/types";
import { CLI_VERSION } from "./version";

export type ColorMode = "none" | "ansi16" | "truecolor";

const TRUECOLOR_TERM_PROGRAMS = new Set([
  "ghostty",
  "iTerm.app",
  "WezTerm",
  "vscode",
  "WarpTerminal",
]);

/**
 * Resolves terminal color capability while honoring NO_COLOR, FORCE_COLOR,
 * TERM=dumb, and TTY state. Never emits ANSI escapes on non-TTY pipes unless
 * FORCE_COLOR is explicitly enabled.
 */
export const detectColorMode = (
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = Boolean(process.stdout.isTTY),
): ColorMode => {
  if ("NO_COLOR" in env && env.NO_COLOR !== "") return "none";
  if (env.FORCE_COLOR === "0") return "none";
  if (!isTTY && !env.FORCE_COLOR) return "none";
  if (env.TERM === "dumb" && !env.FORCE_COLOR) return "none";
  const ct = (env.COLORTERM ?? "").toLowerCase();
  if (
    ct.includes("truecolor") ||
    ct.includes("24bit") ||
    Boolean(env.WT_SESSION) ||
    Boolean(env.KITTY_WINDOW_ID) ||
    (env.TERM_PROGRAM !== undefined &&
      TRUECOLOR_TERM_PROGRAMS.has(env.TERM_PROGRAM))
  ) {
    return "truecolor";
  }
  return "ansi16";
};

/**
 * Detects whether the active terminal reliably renders UTF-8 box-drawing and
 * CJK glyphs. Falls back to clean ASCII on legacy consoles, C/POSIX locales,
 * TERM=dumb, or when KADO_ASCII is set.
 */
export const detectUnicodeSupport = (
  env: NodeJS.ProcessEnv = process.env,
  platform?: HostSelection,
): boolean =>
  resolveHostAdapter(platform ?? { env }).runtime.detectUnicodeSupport(env);

const wrap = (mode: ColorMode, trueCode: string, ansi16Code: string) => {
  if (mode === "none") return (text: string) => text;
  const code = mode === "truecolor" ? trueCode : ansi16Code;
  return (text: string) => `\u001b[${code}m${text}\u001b[0m`;
};

const ESC = "\u001b";
const RESET = "\u001b[0m";

/** Visible terminal display width (handles ANSI CSI escapes and CJK/wide characters). */
const visibleLength = (text: string): number => {
  const bunWidth = (
    globalThis as { Bun?: { stringWidth?: (s: string) => number } }
  ).Bun?.stringWidth;
  if (typeof bunWidth === "function") {
    return bunWidth(text);
  }
  let width = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === ESC && text[i + 1] === "[") {
      i += 2;
      while (i < text.length && text[i] !== "m") i++;
      if (i < text.length) i++;
      continue;
    }
    width++;
    i++;
  }
  return width;
};

/**
 * Word-wraps text to maxWidth visible columns while keeping ANSI SGR escape
 * sequences intact across line breaks and never splitting unbreakable tokens
 * (such as URLs).
 */
const wrapStyledText = (
  text: string,
  maxWidth: number,
): ReadonlyArray<string> => {
  if (visibleLength(text) <= maxWidth || maxWidth <= 0) return [text];
  const words = text.split(" ");
  if (words.length <= 1) return [text];

  const lines: string[] = [];
  let activeSgr = "";
  let current = "";
  let currentWidth = 0;

  const trackSgr = (token: string): void => {
    let i = 0;
    while (i < token.length) {
      if (token[i] === ESC && token[i + 1] === "[") {
        const start = i;
        i += 2;
        while (i < token.length && token[i] !== "m") i++;
        if (i < token.length) i++;
        const seq = token.slice(start, i);
        activeSgr = seq === RESET || seq === "\u001b[m" ? "" : seq;
      } else {
        i++;
      }
    }
  };

  for (const word of words) {
    const wordWidth = visibleLength(word);
    if (currentWidth === 0) {
      current = activeSgr ? `${activeSgr}${word}` : word;
      currentWidth = wordWidth;
    } else if (currentWidth + 1 + wordWidth <= maxWidth) {
      current += ` ${word}`;
      currentWidth += 1 + wordWidth;
    } else {
      lines.push(activeSgr ? `${current}${RESET}` : current);
      current = activeSgr ? `${activeSgr}${word}` : word;
      currentWidth = wordWidth;
    }
    trackSgr(word);
  }
  if (currentWidth > 0) {
    lines.push(current);
  }
  return lines.length > 0 ? lines : [text];
};

export type BadgeKind = "ok" | "warn" | "fail" | "missing" | "info";

export interface KeyValueRow {
  readonly label: string;
  readonly value: string;
}

export interface ChoiceOptions {
  readonly detail?: string;
  readonly selected?: boolean;
}

export interface CliUi {
  readonly mode: ColorMode;
  readonly unicode: boolean;
  readonly bold: (text: string) => string;
  readonly dim: (text: string) => string;
  /** Structural headers, indices, and commands (KLM Cerulean). */
  readonly cerulean: (text: string) => string;
  /** Warnings and guidance (Charley Harper Ochre). */
  readonly ochre: (text: string) => string;
  /** Inline command highlight. */
  readonly cmd: (text: string) => string;
  /** Compact Kado geometric wordmark + vertical カ｜ド hanko seal + dynamic version. */
  readonly banner: (subtitle: string, version?: string) => string;
  /** Numbered structural section header (e.g. `01 // Account`). */
  readonly section: (index: number, title: string) => string;
  /** Semantic status line (`OK`, `INFO`, `WARN`, `FAIL`, `MISSING`). */
  readonly status: (kind: BadgeKind, label: string, detail?: string) => string;
  /** Theme-matched radio selector row (`●` active / `○` unselected, `*`/`o` in ASCII). */
  readonly choice: (
    key: string,
    label: string,
    options?: ChoiceOptions,
  ) => string;
  /** Styled interactive prompt prefix (`› Question [default] `). */
  readonly prompt: (question: string, fallback?: string) => string;
  /** Sharp 0px square-bordered key-value panel computed from real rows. */
  readonly panel: (title: string, rows: ReadonlyArray<KeyValueRow>) => string;
  /** Highlighted device-code / verification card for `kado login`. */
  readonly codeBox: (code: string, url: string) => string;
}

/**
 * Shared CLI UI renderer aligned with Kado's modernist design system:
 * Vermilion (#DF432B), Cerulean (#3B8CE2), Ochre (#D89B2B), Viridian (#2AA189),
 * sharp 0px structural frames, and graceful plain-text / ASCII fallback.
 */
export const createCliUi = (
  options?: HostOptions & {
    readonly mode?: ColorMode;
    readonly unicode?: boolean;
    readonly columns?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly isTTY?: boolean;
  },
): CliUi => {
  const mode = options?.mode ?? detectColorMode(options?.env, options?.isTTY);
  const unicode =
    options?.unicode ?? detectUnicodeSupport(options?.env, options);
  const columns =
    options?.columns ??
    (options?.isTTY === false ? undefined : process.stdout.columns);
  const defaultBarWidth = columns ? Math.min(60, Math.max(32, columns)) : 60;

  const bold = wrap(mode, "1", "1");
  const dim = (text: string): string => {
    if (mode === "none") return text;
    // Re-apply dim after any nested reset (e.g. inline ui.cmd()) so trailing
    // text stays dimmed.
    return `\u001b[2m${text.split(RESET).join(`${RESET}\u001b[2m`)}${RESET}`;
  };
  // Kado modernist palette tuned for high contrast in dark & light terminals
  // (bright cerulean from --primitive-cerulean-400 / pale cerulean code ink).
  const vermilion = wrap(mode, "38;2;239;90;66", "31");
  const vermilionBold = wrap(mode, "1;38;2;239;90;66", "1;31");
  const hanko = wrap(mode, "1;48;2;200;62;43;38;2;253;251;247", "1;41;37");
  const cerulean = wrap(mode, "38;2;124;196;255", "96");
  const ceruleanBold = wrap(mode, "1;38;2;124;196;255", "1;96");
  const ochre = wrap(mode, "38;2;240;192;86", "33");
  const ochreBold = wrap(mode, "1;38;2;240;192;86", "1;33");
  const viridian = wrap(mode, "38;2;69;196;168", "32");
  const viridianBold = wrap(mode, "1;38;2;69;196;168", "1;32");
  const danger = wrap(mode, "1;38;2;239;90;66", "1;31");
  const cmd = (text: string) => cerulean(text);

  const ruleChar = unicode ? "─" : "-";
  const pillarChar = unicode ? "▀" : "=";
  const rule = (width = defaultBarWidth) => dim(ruleChar.repeat(width));

  const pillars = (width = defaultBarWidth): string => {
    if (mode === "none") return rule(width);
    const seg = Math.max(4, Math.floor(width / 4));
    const rem = Math.max(0, width - seg * 4);
    return [
      vermilion(pillarChar.repeat(seg)),
      cerulean(pillarChar.repeat(seg)),
      ochre(pillarChar.repeat(seg)),
      viridian(pillarChar.repeat(seg + rem)),
    ].join("");
  };

  const banner = (subtitle: string, version: string = CLI_VERSION): string => {
    if (!unicode) {
      const tag = mode === "none" ? "[KADO]" : hanko(" KADO ");
      const line1 = `${tag}  ${bold("KADO WORK FACTORY")}  ${dim(`v${version}`)}`;
      const line2 = `        ${ceruleanBold(subtitle)}`;
      const line3 = `        ${dim("OpenHI Foundation - MIT")}`;
      return [
        pillars(defaultBarWidth),
        line1,
        line2,
        line3,
        rule(defaultBarWidth),
      ].join("\n");
    }
    const stamp = (glyph: string) =>
      mode === "none" ? `[${glyph}]` : hanko(` ${glyph} `);
    const line1 = `${vermilionBold("█▄▀  ▄▀▄  █▀▄  █▀█")}  ${stamp("カ")}  ${bold("KADO WORK FACTORY")}  ${dim(`v${version}`)}`;
    const line2 = `${vermilionBold("█▀▄  █▀█  █ █  █ █")}  ${stamp("｜")}  ${ceruleanBold(subtitle)}`;
    const line3 = `${vermilion("█ █  █ █  █▄▀  █▄█")}  ${stamp("ド")}  ${dim("OpenHI Foundation · MIT")}`;
    return [
      pillars(defaultBarWidth),
      line1,
      line2,
      line3,
      rule(defaultBarWidth),
    ].join("\n");
  };

  const section = (index: number, title: string): string => {
    const num = String(index).padStart(2, "0");
    return `${ceruleanBold(`${num} //`)} ${bold(title)}`;
  };

  const status = (kind: BadgeKind, label: string, detail?: string): string => {
    const tagMap: Record<BadgeKind, string> = {
      ok: viridianBold("OK     "),
      info: ceruleanBold("INFO   "),
      warn: ochreBold("WARN   "),
      fail: danger("FAIL   "),
      missing: danger("MISSING"),
    };
    const tag = tagMap[kind];
    if (!detail) return `${tag} ${label}`;
    return `${tag} ${bold(label)}: ${detail}`;
  };

  const choice = (key: string, label: string, opts?: ChoiceOptions): string => {
    const selected = Boolean(opts?.selected);
    const dot = selected
      ? vermilionBold(unicode ? "●" : "*")
      : dim(unicode ? "○" : "o");
    const styledKey = selected ? ceruleanBold(key) : cerulean(key);
    const styledLabel = selected ? bold(label) : label;
    const suffix = opts?.detail ? ` ${dim(opts.detail)}` : "";
    return `  ${dot} ${styledKey} ${styledLabel}${suffix}`;
  };

  const prompt = (question: string, fallback = ""): string => {
    const marker = ceruleanBold(unicode ? "›" : ">");
    const suffix = fallback ? ` ${dim(`[${fallback}]`)} ` : " ";
    return `${marker} ${bold(question)}${suffix}`;
  };

  const panel = (title: string, rows: ReadonlyArray<KeyValueRow>): string => {
    const box = unicode
      ? { tl: "┌─", h: "─", tr: "┐", v: "│", bl: "└", br: "┘" }
      : { tl: "+-", h: "-", tr: "+", v: "|", bl: "+", br: "+" };
    const maxLabel = rows.reduce(
      (max, r) => Math.max(max, visibleLength(r.label)),
      0,
    );
    const maxInner = columns ? Math.max(36, columns - 4) : undefined;
    const maxValueWidth =
      maxInner !== undefined && maxLabel + 2 + 16 <= maxInner
        ? maxInner - maxLabel - 2
        : undefined;
    const bodyLines: string[] = [];
    for (const r of rows) {
      const valueLines =
        maxValueWidth !== undefined
          ? wrapStyledText(r.value, maxValueWidth)
          : [r.value];
      for (const [idx, vLine] of valueLines.entries()) {
        const prefix =
          idx === 0 ? dim(r.label.padEnd(maxLabel)) : " ".repeat(maxLabel);
        bodyLines.push(`${prefix}  ${vLine}`);
      }
    }
    const minWidth = maxInner !== undefined ? Math.min(44, maxInner) : 44;
    const contentWidth = Math.max(
      visibleLength(title) + 2,
      ...bodyLines.map(visibleLength),
      minWidth,
    );
    const topFill = Math.max(1, contentWidth - visibleLength(title) - 1);
    const top = `${dim(box.tl)} ${bold(title)} ${dim(`${box.h.repeat(topFill)}${box.tr}`)}`;
    const bottom = dim(`${box.bl}${box.h.repeat(contentWidth + 2)}${box.br}`);
    const middle = bodyLines.map((line) => {
      const pad = Math.max(0, contentWidth - visibleLength(line));
      return `${dim(box.v)} ${line}${" ".repeat(pad)} ${dim(box.v)}`;
    });
    return [top, ...middle, bottom].join("\n");
  };

  const codeBox = (code: string, url: string): string =>
    panel("GitHub sign-in", [
      { label: "Open", value: cerulean(url) },
      { label: "Code", value: vermilionBold(code) },
      { label: "Status", value: dim("Waiting for browser confirmation...") },
    ]);

  return {
    mode,
    unicode,
    bold,
    dim,
    cerulean,
    ochre,
    cmd,
    banner,
    section,
    status,
    choice,
    prompt,
    panel,
    codeBox,
  };
};

/** Default process-level CLI UI instance. */
export const cliUi = (): CliUi => createCliUi();
