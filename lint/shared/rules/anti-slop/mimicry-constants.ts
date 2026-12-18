const TEST_FILE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:\/__tests__\/)/;
const LINT_FILE_RE = /(?:^|\/)lint\//;
const UI_SRC_RE = /(?:^|\/)ui\/src\//;
const MASTRA_SRC_RE = /(?:^|\/)server\/src\/mastra\//;
const UI_MASTRA_COMMANDS_RE = /(?:^|\/)ui\/src\/(?:.*\/)?mastra-commands\.ts$/;
const CORE_SRC_RE = /(?:^|\/)core\/src\//;
const SERVER_SRC_RE = /(?:^|\/)server\/src\//;
const UI_VENDOR_COMPONENTS_RE =
  /(?:^|\/)(?:ui\/src|apps\/[^/]+\/src|src)\/components\/(?:ui|reui|blocks)\//;

export const UI_WRAPPER_NAMES = new Set([
  "mastraCommands",
  "runMastraWorkflow",
  "runTool",
  "apiGet",
  "apiPost",
  "requestJson",
]);

const regexCache = new Map<string, RegExp>();

export function compileOptionalPattern(pattern: string | undefined, fallback: RegExp): RegExp {
  if (!pattern) {
    return fallback;
  }

  const cached = regexCache.get(pattern);
  if (cached) {
    return cached;
  }

  const compiled = new RegExp(pattern);
  regexCache.set(pattern, compiled);
  return compiled;
}

export function normalizePath(filename: string | undefined): string {
  return (filename ?? "").replaceAll("\\", "/");
}

export function isNonTestProdFile(filename: string | undefined): boolean {
  const path = normalizePath(filename);
  if (!path) {
    return true;
  }
  return !TEST_FILE_RE.test(path) && !LINT_FILE_RE.test(path);
}

export function isUiVendorComponentPath(filename: string | undefined): boolean {
  return UI_VENDOR_COMPONENTS_RE.test(normalizePath(filename));
}

export function isUiSrcNonTestFile(filename: string | undefined): boolean {
  const path = normalizePath(filename);
  return UI_SRC_RE.test(path) && isNonTestProdFile(path);
}

export function isUiMastraCommandsFile(filename: string | undefined): boolean {
  return UI_MASTRA_COMMANDS_RE.test(normalizePath(filename));
}

export function isMastraSrcNonTestFile(filename: string | undefined): boolean {
  const path = normalizePath(filename);
  return MASTRA_SRC_RE.test(path) && isNonTestProdFile(path);
}

export function isStrictRuntimeSrcNonTestFile(
  filename: string | undefined,
  pattern: string | undefined,
): boolean {
  const path = normalizePath(filename);
  return compileOptionalPattern(pattern, /(?!)/).test(path) && !TEST_FILE_RE.test(path);
}

export function isCoreSrcNonTestFile(filename: string | undefined): boolean {
  const path = normalizePath(filename);
  return CORE_SRC_RE.test(path) && isNonTestProdFile(path);
}

export function isServerSrcNonTestFile(filename: string | undefined): boolean {
  const path = normalizePath(filename);
  return SERVER_SRC_RE.test(path) && isNonTestProdFile(path);
}

export function isMastraOrUiNonTestFile(filename: string | undefined): boolean {
  const path = normalizePath(filename);
  return (MASTRA_SRC_RE.test(path) || UI_SRC_RE.test(path)) && isNonTestProdFile(path);
}
