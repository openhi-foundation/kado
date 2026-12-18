/** Kado's own mention, and any other, out of the request text. */
export const withoutMentions = (text: string) =>
  text
    .replaceAll(/<@[A-Z0-9]+(\|[^>]*)?>/g, "")
    .replaceAll(/\s+/g, " ")
    .trim();

/**
 * Kado's own mention out of a message, keeping other people's as
 * `<@U123>` so the conversation can tell who was named. A mention that
 * opens the message only addresses Kado and goes; one inside a sentence
 * ("what is @Kado?") is part of what was said, so it reads "Kado".
 */
export const withoutKado = (text: string, botUserId: string) =>
  text
    .replaceAll(
      /<@([A-Z0-9]+)(\|[^>]*)?>([,:]?)/g,
      (
        ...[, id, , punct, at]: [
          string,
          string,
          string | undefined,
          string,
          number,
          string,
        ]
      ) => {
        if (id !== botUserId) {
          return `<@${id}>${punct}`;
        }

        // Only whitespace and other mentions before it: it addresses Kado.
        const before = text
          .slice(0, at)
          .replaceAll(/<@[A-Z0-9]+(\|[^>]*)?>/g, "");

        return before.trim() ? `Kado${punct}` : "";
      },
    )
    .replaceAll(/\s+/g, " ")
    .trim();

/**
 * Repositories a request names, in order: GitHub links first, then bare
 * `owner/repo`. Slack wraps links as `<url|label>`.
 */
export const namedRepositories = (text: string) => {
  const found: Array<{ owner: string; repo: string; linked: boolean }> = [];

  for (const m of text.matchAll(
    /github\.com\/([A-Za-z0-9][\w-]*)\/([\w.-]+)/g,
  )) {
    found.push({ owner: m[1], repo: clean(m[2]), linked: true });
  }

  for (const m of text.matchAll(
    /(?:^|[\s(`'"|])([A-Za-z0-9][\w-]*)\/([A-Za-z0-9][\w.-]*)(?=$|[\s)`'",;:!?>#]|\.(?:\s|$))/g,
  )) {
    found.push({ owner: m[1], repo: clean(m[2]), linked: false });
  }

  return found;
};

/** The issue a request names: a GitHub link, `owner/repo#12`, or `#12`. */
export const namedIssue = (
  text: string,
  owner: string,
  repo: string,
): number | undefined => {
  const same = (o: string, r: string) =>
    o.toLowerCase() === owner.toLowerCase() &&
    r.toLowerCase() === repo.toLowerCase();

  const linked = Array.from(
    text.matchAll(/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/g),
  ).find(([, o, r]) => same(o, r));

  const match =
    linked ??
    Array.from(text.matchAll(/([\w.-]+)\/([\w.-]+)#(\d+)\b/g)).find(
      ([, o, r]) => same(o, r),
    );

  if (match) {
    return Number(match[3]);
  }

  const bare = /(?:^|\s)#(\d+)\b/.exec(text);

  return bare ? Number(bare[1]) : undefined;
};

const clean = (repo: string) =>
  repo.replace(/\.git$/, "").replace(/[.,;:]+$/, "");
