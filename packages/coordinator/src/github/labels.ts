/** The role a label such as "role:designer" names, with the organization's prefix. */
export const roleFromLabels = (
  labels: ReadonlyArray<string>,
  prefix: string,
): string | undefined => {
  const p = prefix.toLowerCase();
  const found = labels.find((l) => l.toLowerCase().startsWith(p));
  const name = found?.slice(prefix.length).trim().toLowerCase();
  return name || undefined;
};
