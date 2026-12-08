/** The owner `kado connect github` uses: --owner, else the one that owns the App. */
export const connectOwner = (
  requested: string | undefined,
  appOwner: string | undefined,
): string => {
  const owner = requested ?? appOwner;
  if (!owner) {
    throw new Error("--owner required: the App has no owner to default to");
  }
  return owner;
};

/** The owner `kado github check` expects: --owner, else the first allowed owner. */
export const checkOwner = (
  requested: string | undefined,
  allowedOwners: ReadonlyArray<string> | undefined,
): string => {
  const owner = requested ?? allowedOwners?.[0];
  if (!owner) {
    throw new Error(
      "--owner required: GitHub settings have no allowed owner to default to",
    );
  }
  return owner;
};
