/** The initializer the first infrastructure versions shipped; never a secret. */
export const PLACEHOLDER_SECRET = "replace-me";

/**
 * Refuse to start while any `KADO_SECRET_*` value is the placeholder, so a
 * deployment nobody filled in can't run with a guessable token.
 */
export const rejectPlaceholderSecrets = (
  env: Record<string, string | undefined> = process.env,
): void => {
  const bad = Object.entries(env)
    .filter(
      ([name, value]) =>
        name.startsWith("KADO_SECRET_") && value?.trim() === PLACEHOLDER_SECRET,
    )
    .map(([name]) => name);
  if (bad.length) {
    throw new Error(
      `refusing to start: ${bad.join(", ")} still ${JSON.stringify(PLACEHOLDER_SECRET)}; set a real secret version`,
    );
  }
};
