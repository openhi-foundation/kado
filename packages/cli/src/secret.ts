import { SecretField, SecretName } from "@kado/protocol";

/**
 * Values for `kado secret set`, never from the command line, where they'd
 * land in shell history: one line each from stdin, in the order the fields
 * were named, or typed at a prompt that doesn't echo.
 */
export const secretValues = async (args: {
  readonly name: string;
  readonly fields: ReadonlyArray<string>;
  /** Everything piped in, or undefined at a terminal. */
  readonly piped?: string;
  readonly prompt: (question: string) => Promise<string>;
}): Promise<Record<string, string>> => {
  if (!SecretName.safeParse(args.name).success) {
    throw new Error(
      `${args.name} isn't a secret name: lowercase letters, digits and dashes, up to 40`,
    );
  }
  if (!args.fields.length) {
    throw new Error("name each field with --field, such as --field username");
  }
  const fields = [...new Set(args.fields)];
  for (const field of fields) {
    if (!SecretField.safeParse(field).success) {
      throw new Error(
        `${field} isn't a field name: lowercase letters, digits and underscores`,
      );
    }
  }
  const lines = args.piped?.split(/\r?\n/);
  const values: Record<string, string> = {};
  for (const [index, field] of fields.entries()) {
    const value =
      lines !== undefined ? lines[index] : await args.prompt(`${field}: `);
    if (!value) {
      throw new Error(
        lines !== undefined
          ? `pipe one line per field, in order: ${fields.join(", ")}`
          : `${field} needs a value`,
      );
    }
    values[field] = value;
  }
  return values;
};

/** Ask for a value without showing what's typed. */
export const hiddenPrompt = (question: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const finish = (error?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") return finish();
        if (char === "\u0003") return finish(new Error("canceled"));
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else value += char;
      }
    };
    stdin.on("data", onData);
  });
