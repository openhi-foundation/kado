import { once } from "node:events";
import { PassThrough } from "node:stream";
import { Command } from "commander";
import { describe, expect, it } from "bun:test";
import { configureKadoHelp } from "../src/help";
import { createPromptSession, PromptCancelledError } from "../src/prompts";
import { createCliUi, detectColorMode, detectUnicodeSupport } from "../src/ui";

describe("CLI terminal UI and help", () => {
  it("honors NO_COLOR, FORCE_COLOR, TERM=dumb, and TTY/truecolor detection across terminals", () => {
    expect(detectColorMode({ NO_COLOR: "1" }, true)).toBe("none");
    expect(detectColorMode({ FORCE_COLOR: "0" }, true)).toBe("none");
    expect(detectColorMode({}, false)).toBe("none");
    expect(detectColorMode({ TERM: "dumb" }, true)).toBe("none");
    expect(detectColorMode({ TERM_PROGRAM: "ghostty" }, true)).toBe(
      "truecolor",
    );
    expect(detectColorMode({ TERM_PROGRAM: "vscode" }, true)).toBe("truecolor");
    expect(detectColorMode({ TERM_PROGRAM: "WarpTerminal" }, true)).toBe(
      "truecolor",
    );
    expect(detectColorMode({ WT_SESSION: "wt-123" }, true)).toBe("truecolor");
    expect(detectColorMode({ KITTY_WINDOW_ID: "1" }, true)).toBe("truecolor");
    expect(detectColorMode({ COLORTERM: "truecolor" }, true)).toBe("truecolor");
    expect(detectColorMode({ FORCE_COLOR: "1" }, false)).toBe("ansi16");
    expect(
      detectColorMode({ FORCE_COLOR: "1", COLORTERM: "24bit" }, false),
    ).toBe("truecolor");
  });

  it("detects UTF-8 vs ASCII consoles cleanly across macOS, Linux, and Windows", () => {
    expect(
      detectUnicodeSupport({ KADO_ASCII: "1", LANG: "en_US.UTF-8" }, "darwin"),
    ).toBe(false);
    expect(
      detectUnicodeSupport({ TERM: "dumb", LANG: "en_US.UTF-8" }, "linux"),
    ).toBe(false);
    expect(detectUnicodeSupport({ LANG: "C" }, "linux")).toBe(false);
    expect(detectUnicodeSupport({ LC_ALL: "en_US.UTF-8" }, "linux")).toBe(true);
    expect(detectUnicodeSupport({}, "darwin")).toBe(true);
    expect(detectUnicodeSupport({}, "win32")).toBe(false);
    expect(detectUnicodeSupport({ WT_SESSION: "wt-123" }, "win32")).toBe(true);
    expect(detectUnicodeSupport({ TERM_PROGRAM: "vscode" }, "win32")).toBe(
      true,
    );
  });

  it("renders clean ASCII fallback banners and panels when unicode is disabled", () => {
    const ascii = createCliUi({ mode: "none", unicode: false });
    const banner = ascii.banner("Worker setup", "1.2.3");
    expect(banner).toContain("[KADO]");
    expect(banner).toContain("KADO WORK FACTORY");
    expect(banner).toContain("v1.2.3");
    expect(banner).not.toContain("カ");
    expect(banner).not.toContain("█");
    expect(banner).not.toContain("─");

    const panel = ascii.panel("Topics", [
      { label: "kado guide sizes", value: "what work sizes mean" },
    ]);
    const lines = panel.split("\n");
    expect(lines[0].startsWith("+- Topics")).toBe(true);
    expect(lines.at(-1)?.startsWith("+")).toBe(true);
    expect(new Set(lines.map((l) => l.length)).size).toBe(1);
  });

  it("wraps long panel descriptions cleanly to fit narrow 80-column terminals", () => {
    const narrow = createCliUi({ mode: "none", unicode: true, columns: 80 });
    const panel = narrow.panel("Topics", [
      {
        label: "kado guide credentials",
        value:
          "how model keys and Claude subscriptions reach the worker safely without exposing raw secrets",
      },
    ]);
    const lines = panel.split("\n");
    expect(lines.length).toBeGreaterThan(3);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(80);
    }
    expect(new Set(lines.map((l) => l.length)).size).toBe(1);
  });

  it("renders theme-matched radio selectors and prompt cursors in Unicode and ASCII modes", () => {
    const unicodeUi = createCliUi({ mode: "truecolor", unicode: true });
    const selectedRow = unicodeUi.choice("1.", "acme", {
      detail: "(default)",
      selected: true,
    });
    const otherRow = unicodeUi.choice("2.", "example-org");
    expect(selectedRow).toContain("●");
    expect(selectedRow).toContain("38;2;239;90;66");
    expect(otherRow).toContain("○");
    expect(unicodeUi.prompt("Go ahead?", "y")).toContain("›");

    const asciiUi = createCliUi({ mode: "none", unicode: false });
    expect(asciiUi.choice("1.", "acme", { selected: true })).toBe(
      "  * 1. acme",
    );
    expect(asciiUi.choice("2.", "example-org")).toBe("  o 2. example-org");
    expect(asciiUi.prompt("Go ahead?", "y")).toBe("> Go ahead? [y] ");
  });

  it("renders the full vertical カ｜ド hanko stamp and 4-pillar bar without fake version values", () => {
    const plain = createCliUi({ mode: "none", unicode: true });
    const banner = plain.banner("Worker setup", "1.2.3");
    expect(banner).not.toContain("\u001b[");
    expect(banner).toContain("v1.2.3");
    expect(banner).toContain("[カ]");
    expect(banner).toContain("[｜]");
    expect(banner).toContain("[ド]");
    expect(banner).toContain("KADO WORK FACTORY");
    expect(banner).toContain("Worker setup");

    const color = createCliUi({ mode: "truecolor", unicode: true });
    const coloredBanner = color.banner("Worker setup", "1.2.3");
    expect(coloredBanner).toContain("\u001b[");
    expect(coloredBanner).toContain("48;2;200;62;43");
    expect(coloredBanner).toContain("38;2;124;196;255");
    expect(coloredBanner).toContain("38;2;240;192;86");
    expect(coloredBanner).toContain("38;2;69;196;168");
    expect(coloredBanner).toContain("カ");
    expect(coloredBanner).toContain("｜");
    expect(coloredBanner).toContain("ド");
  });

  it("aligns sharp square panel rows consistently with and without ANSI color", () => {
    const plain = createCliUi({ mode: "none", unicode: true });
    const plainPanel = plain.panel("Worker configuration", [
      { label: "Machine", value: "東京-mac" },
      { label: "Work size", value: "up to large (tiny, small, medium, large)" },
    ]);
    const plainLines = plainPanel.split("\n");
    expect(plainLines[0].startsWith("┌─ Worker configuration")).toBe(true);
    expect(plainLines.at(-1)?.startsWith("└")).toBe(true);
    const widths = new Set(plainLines.map((l) => Bun.stringWidth(l)));
    expect(widths.size).toBe(1);

    const colored = createCliUi({ mode: "truecolor", unicode: true });
    // Nested cmd inside dim keeps trailing text dimmed.
    const nested = colored.dim(`Run ${colored.cmd("kado guide")} anytime.`);
    expect(nested).toContain("\u001b[0m\u001b[2m anytime.\u001b[0m");

    // Uniform uppercase 7-char status badges.
    expect(plain.status("ok", "ready")).toBe("OK      ready");
    expect(plain.status("info", "pulling")).toBe("INFO    pulling");
    expect(plain.status("warn", "keys")).toBe("WARN    keys");
    expect(plain.status("fail", "auth")).toBe("FAIL    auth");
    expect(plain.status("missing", "docker")).toBe("MISSING docker");

    const box = colored.codeBox("ABCD-EFGH", "https://api.kado.openhi.org");
    expect(box).toContain("GitHub sign-in");
    expect(box).toContain("ABCD-EFGH");
    expect(box).toContain("https://api.kado.openhi.org");
  });

  it("cancels prompts on EOF/SIGINT, discards stray TTY Enter presses, and preserves prompt on Backspace", async () => {
    const eofIn = new PassThrough();
    const eofOut = new PassThrough();
    const eofSession = createPromptSession({
      input: eofIn,
      output: eofOut,
      isTTY: false,
      ui: createCliUi({ mode: "none", unicode: false }),
    });
    eofIn.end();
    await expect(eofSession.ask("Go ahead?", "y")).rejects.toBeInstanceOf(
      PromptCancelledError,
    );
    eofSession.close();

    // TTY mode discards stray Enters pressed before a prompt opens, and preserves prompt on Backspace.
    const ttyIn = new PassThrough();
    const ttyOut = new PassThrough();
    let written = "";
    ttyOut.on("data", (chunk: Buffer) => {
      written += chunk.toString();
    });
    const ttySession = createPromptSession({
      input: ttyIn,
      output: ttyOut,
      isTTY: true,
      ui: createCliUi({ mode: "none", unicode: false }),
    });
    const strayInput = once(ttyIn, "data");
    ttyIn.write("\n\n\n");
    await strayInput;
    const answerPromise = ttySession.ask("Go ahead?", "y");
    ttyIn.write("n\n");
    expect(await answerPromise).toBe("n");
    expect(written).toContain("> Go ahead? [y] ");

    // Ctrl-C (\x03) cancels cleanly with exitCode 130.
    const sigPromise = ttySession.ask("Next?", "y");
    ttyIn.write("\x03");
    await expect(sigPromise).rejects.toMatchObject({
      name: "PromptCancelledError",
      exitCode: 130,
    });
    ttySession.close();
  });

  it("groups top-level commands (including help) in numeric order using native summaries", () => {
    const program = new Command().name("kado");
    // Register in reverse order to verify deterministic 01 -> 02 -> 03 ordering.
    program.command("init").description("init installation");
    program.command("worker").description("worker commands");
    program
      .command("login")
      .summary("Sign in with GitHub")
      .description("verbose login description");
    program.command("pool").description("operator pool commands");
    configureKadoHelp(
      program,
      (name) => name !== "pool",
      createCliUi({ mode: "none" }),
    );
    const helpText = program.helpInformation();
    const g1 = helpText.indexOf("01 // Getting started & daily use:");
    const g2 = helpText.indexOf("02 // Local worker:");
    const g3 = helpText.indexOf("03 // Self-hosting & deployment:");
    expect(g1).toBeGreaterThan(-1);
    expect(g2).toBeGreaterThan(g1);
    expect(g3).toBeGreaterThan(g2);
    expect(helpText).not.toContain("04 // Organization & operator:");
    expect(helpText).not.toContain("\nCommands:\n");
    expect(helpText).toContain("Sign in with GitHub");
    expect(helpText).toContain("help [command]");
    expect(helpText).not.toContain("pool");
  });
});
