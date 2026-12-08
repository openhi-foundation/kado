/**
 * The plan a run ended with for a person to approve: everything from its
 * last `Plan for approval:` line to the end, which may run to many
 * paragraphs.
 */
export const planOf = (text: string): string | undefined => {
  const lines = text.trimEnd().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /^\s*#*\s*\**Plan for approval\**\s*:?\**\s*(.*?)\s*$/i.exec(
      lines[i],
    );
    if (!match) continue;
    const plan = [match[1], ...lines.slice(i + 1)].join("\n").trim();
    if (plan) return plan.slice(0, 12_000);
  }
  return undefined;
};

/**
 * The question an agent ended its run with: its last line that starts
 * `Question:` (or `Questions:`), with the list under it when the line itself
 * is empty. A line like "Questions for Alice:" is part of a summary, not a
 * question to wait on.
 */
export const questionOf = (text: string): string | undefined => {
  const plan = planOf(text);
  if (plan) return plan;
  const lines = text.trimEnd().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /^\s*\**Questions?\**\s*:\s*\**\s*(.*?)\s*$/i.exec(lines[i]);
    if (!match) continue;
    const rest: Array<string> = [];
    for (const line of lines.slice(i + 1)) {
      if (!line.trim()) break;
      rest.push(line.trimEnd());
    }
    const question = [match[1], ...rest].filter(Boolean).join("\n").trim();
    if (question) return question.slice(0, 4000);
  }
  return undefined;
};
