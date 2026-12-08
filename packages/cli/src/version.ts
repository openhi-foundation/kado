import { WORKER_VERSION } from "@kado/worker";

/**
 * Set by the release build (`bun build --compile --define`); a checkout
 * run with bun or node has none and reports the worker's version.
 */
declare const KADO_BUILD_VERSION: string | undefined;

export const CLI_VERSION: string =
  typeof KADO_BUILD_VERSION === "string" ? KADO_BUILD_VERSION : WORKER_VERSION;

/**
 * Whether this is the compiled `kado` binary: its script lives in bun's
 * embedded file system, so the binary itself is the whole command.
 */
export const isCompiledBinary = (
  argv: ReadonlyArray<string> = process.argv,
): boolean => {
  const script = argv[1] ?? "";
  return script.startsWith("/$bunfs/") || /^[A-Z]:\\~BUN\\/.test(script);
};

/** How to run this same CLI again, for agents (`kado-notes`) and services. */
export const selfCommand = (
  argv: ReadonlyArray<string> = process.argv,
  execPath: string = process.execPath,
): Array<string> => (isCompiledBinary(argv) ? [execPath] : [execPath, argv[1]]);
