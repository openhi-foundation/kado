import { createInterface } from "node:readline";
import { renderGuide } from "./guide";
import { cliUi, type CliUi } from "./ui";

const say = (line: string) => console.log(line);

/**
 * Thrown when interactive input is aborted via Ctrl-C (`SIGINT`) or closed
 * (`EOF` / Ctrl-D / non-TTY empty stdin) so setup cancels instead of accepting
 * default answers.
 */
export class PromptCancelledError extends Error {
  public constructor(
    message: string,
    public readonly exitCode: number = 130,
  ) {
    super(message);
    this.name = "PromptCancelledError";
  }
}

export interface PromptSession {
  ask(question: string, fallback?: string): Promise<string>;
  close(): void;
}

export interface PromptIo {
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly isTTY?: boolean;
  readonly ui?: CliUi;
}

/**
 * Interactive prompt session built on `readline.setPrompt()` + `rl.prompt()`
 * so Backspace never erases the question, Ctrl-C/EOF cancels cleanly, and
 * stray Enter presses typed during long async steps (e.g. image pulls) are
 * discarded in TTY mode rather than answering later prompts.
 */
export const createPromptSession = (io: PromptIo = {}): PromptSession => {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const isTTY =
    io.isTTY ??
    (Boolean((input as { isTTY?: boolean }).isTTY) &&
      Boolean((output as { isTTY?: boolean }).isTTY));
  const rl = createInterface({ input, output, terminal: isTTY });

  interface Waiter {
    resolve: (line: string) => void;
    reject: (error: Error) => void;
  }

  const queued: Array<string> = [];
  const waiters: Array<Waiter> = [];
  let closed = false;
  let cancelError: PromptCancelledError | undefined;

  const rejectAll = (error: PromptCancelledError) => {
    if (!cancelError) cancelError = error;
    while (waiters.length) {
      waiters.shift()?.reject(error);
    }
  };

  rl.on("line", (line) => {
    const next = waiters.shift();
    if (next) {
      rl.setPrompt("");
      next.resolve(line);
      return;
    }
    // Discard buffered keypresses typed while no prompt is open in TTY mode
    // (for example, Enter pressed during a slow container image pull).
    if (!isTTY) {
      queued.push(line);
    }
  });

  rl.on("SIGINT", () => {
    if (isTTY) output.write("\n");
    closed = true;
    rejectAll(new PromptCancelledError("cancelled", 130));
    rl.close();
  });

  rl.on("close", () => {
    closed = true;
    rejectAll(
      new PromptCancelledError(
        isTTY
          ? "cancelled"
          : "input closed; pass --yes to accept defaults non-interactively",
        isTTY ? 130 : 1,
      ),
    );
  });

  const nextLine = (): Promise<string> => {
    if (queued.length > 0) return Promise.resolve(queued.shift()!);
    if (cancelError) return Promise.reject(cancelError);
    if (closed) {
      return Promise.reject(
        new PromptCancelledError(
          isTTY
            ? "cancelled"
            : "input closed; pass --yes to accept defaults non-interactively",
          isTTY ? 130 : 1,
        ),
      );
    }
    return new Promise<string>((resolve, reject) => {
      waiters.push({ resolve, reject });
    });
  };

  return {
    ask: async (question: string, fallback = ""): Promise<string> => {
      const ui = io.ui ?? cliUi();
      const promptText = ui.prompt(question, fallback);
      if (queued.length > 0) {
        output.write(promptText);
        const answer = queued.shift()!;
        return answer.trim() || fallback;
      }
      if (cancelError || closed) {
        throw (
          cancelError ??
          new PromptCancelledError(
            isTTY
              ? "cancelled"
              : "input closed; pass --yes to accept defaults non-interactively",
            isTTY ? 130 : 1,
          )
        );
      }
      rl.setPrompt(promptText);
      rl.prompt();
      const answer = await nextLine();
      return answer.trim() || fallback;
    },
    close: () => rl.close(),
  };
};

let activePrompts: PromptSession | undefined;

export const ask = async (question: string, fallback = ""): Promise<string> => {
  if (activePrompts) return activePrompts.ask(question, fallback);
  const session = createPromptSession();
  try {
    return await session.ask(question, fallback);
  } finally {
    session.close();
  }
};

export const withPromptSession = async <T>(
  run: () => Promise<T>,
  io?: PromptIo,
): Promise<T> => {
  const session = createPromptSession(io);
  activePrompts = session;
  try {
    return await run();
  } finally {
    activePrompts = undefined;
    session.close();
  }
};

/** Yes or no, with a default. */
export const confirm = async (
  question: string,
  fallback: boolean,
): Promise<boolean> => {
  const answer = (
    await ask(`${question} (y/n)`, fallback ? "y" : "n")
  ).toLowerCase();
  return answer === "y" || answer === "yes";
};

/** Pick one of `items` by number; the first is the default. Typing `?` prints `helpTopic`. */
export const choose = async <T>(
  question: string,
  items: ReadonlyArray<T>,
  label: (item: T) => string,
  helpTopic?: string,
): Promise<T> => {
  const ui = cliUi();
  const showOptions = () => {
    items.forEach((item, i) =>
      say(ui.choice(`${i + 1}.`, label(item), { selected: i === 0 })),
    );
  };
  showOptions();
  for (;;) {
    const raw = await ask(
      helpTopic ? `${question} (? for help)` : question,
      "1",
    );
    if (helpTopic && raw === "?") {
      say("");
      say(renderGuide(helpTopic, ui));
      say("");
      showOptions();
      continue;
    }
    const answer = Number(raw);
    if (Number.isInteger(answer) && answer >= 1 && answer <= items.length) {
      return items[answer - 1];
    }
    say(
      `  ${ui.ochre(`pick a number from 1 to ${items.length}${helpTopic ? " (or ? for help)" : ""}`)}`,
    );
  }
};
