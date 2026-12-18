/**
 * Where Kado's binaries are published for everyone, self-hosters included.
 * `KADO_DIST_BASE` overrides it.
 */
export const DEFAULT_DIST_BASE = "https://dist.openhi.org";

export const WINGET_UPGRADE_COMMAND = "winget upgrade --id OpenHI.Kado --exact";

/** The installation `kado login` signs in to unless told otherwise. */
export const DEFAULT_INSTALLATION_URL = "https://api.kado.openhi.org";

/** A hostname (https assumed) or a full URL, as `KADO_HOST` and `--url` take. */
export const installationUrl = (value: string): string => {
  const trimmed = value.trim().replace(/\/+$/, "");
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
};

/** The installation to sign in to: `--url`, else `KADO_HOST`, else the hosted default. */
export const loginUrl = (
  flag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string => {
  const value =
    flag?.trim() || env.KADO_HOST?.trim() || DEFAULT_INSTALLATION_URL;
  return installationUrl(value);
};
