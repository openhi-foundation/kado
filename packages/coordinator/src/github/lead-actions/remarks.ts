export interface Issue {
  readonly title?: string;
  readonly body?: string | null;
}

export interface Remark {
  readonly body?: string | null;
  readonly user?: { login?: string; type?: string } | null;
  readonly state?: string;
  readonly path?: string;
  readonly created_at?: string;
  readonly submitted_at?: string;
}

const remarkAuthor = ({ user }: Remark) =>
  `${user?.login ?? "someone"}${user?.type === "Bot" ? " (automated reviewer)" : " (person)"}`;

/** A remark as the Lead reads it: who said it, person or bot, and what. */
export const remarkLine = (
  remark: Remark,
  kind: string,
): string | undefined => {
  const body = remark.body?.trim();

  if (!body && !remark.state) {
    return undefined;
  }

  return `[${kind}] ${remarkAuthor(remark)}${remarkContext(remark)}: ${(body ?? "").slice(0, 1500)}`;
};

const remarkContext = (remark: Remark) => {
  const state = remark.state ? ` ${remark.state.toLowerCase()}` : "";
  const path = remark.path ? ` on ${remark.path}` : "";

  return state + path;
};

export const reviewThreads = (
  reviews: Remark[],
  inline: Remark[],
  comments: Remark[],
) => {
  const remarks = [
    ...reviews.map((r) => ({
      at: r.submitted_at ?? "",
      line: remarkLine(r, "review"),
    })),
    ...inline.map((r) => ({
      at: r.created_at ?? "",
      line: remarkLine(r, "line comment"),
    })),
    ...comments.map((r) => ({
      at: r.created_at ?? "",
      line: remarkLine(r, "comment"),
    })),
  ]
    .filter((r) => r.line)
    .toSorted((a, b) => a.at.localeCompare(b.at))
    .map((r) => r.line);

  return remarks.join("\n\n");
};
