import {
  MIN_SUPPORTED_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  type AuthConfig,
} from "@kado/protocol";

/** What an installation's builder says about it, beyond what its parts show. */
export interface InstallationInfo {
  readonly name?: string;
  /** Kado Cloud: its operators run it, so `kado` refuses operator commands. */
  readonly hosted?: boolean;
  /** Features of the installation's own, such as `gfl-workflows`. */
  readonly features?: ReadonlyArray<string>;
  /** Where `kado` is published, for the install line. */
  readonly distBase?: string;
}

export const DEFAULT_DIST_BASE = "https://dist.openhi.org";

/** The install one-liner for an installation reached at `url`. */
export const installLine = (url: string): string =>
  `curl -fsSL ${url.replace(/\/+$/, "")}/install.sh | sh`;

/** The public description of an installation, from what it has set up. */
export const authConfig = (args: {
  readonly url: string;
  readonly info?: InstallationInfo;
  readonly signIn: boolean;
  readonly chat: boolean;
  readonly builtInMemory?: ReadonlyArray<string>;
  readonly contextnest: boolean;
}): AuthConfig => {
  const features = new Set(args.info?.features ?? []);
  if (args.chat) features.add("chat");
  if (args.builtInMemory?.includes("contextnest")) {
    features.add("builtin-contextnest");
  }
  if (args.contextnest) features.add("contextnest");
  return {
    name: args.info?.name ?? (args.info?.hosted ? "Kado Cloud" : "Kado"),
    signIn: args.signIn
      ? {
          method: "github",
          deviceStart: "/v1/auth/device",
          deviceToken: "/v1/auth/device/token",
        }
      : { method: "none" },
    apiVersion: {
      min: MIN_SUPPORTED_PROTOCOL_VERSION,
      max: PROTOCOL_VERSION,
    },
    features: [...features].sort(),
    hosted: args.info?.hosted ?? false,
    install: installLine(args.url),
  };
};

/**
 * The script behind that one-liner: Kado's installer, then a sign-in to this
 * installation, so nobody types its URL. `url` and `distBase` are quoted for
 * the shell, so a hostile Host header can't inject commands.
 */
export const installScript = (url: string, distBase: string): string => {
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  return `#!/bin/sh
# Installs kado and signs in to ${url.replace(/[^\w.:/-]/g, "")}
set -eu
KADO_HOST=${quote(url)}
KADO_DIST_BASE="\${KADO_DIST_BASE:-${distBase.replace(/[^\w.:/-]/g, "")}}"
export KADO_DIST_BASE
curl -fsSL "$KADO_DIST_BASE/kado/install.sh" | sh
KADO_BIN="\${KADO_BIN:-$HOME/.local/bin}"
"$KADO_BIN/kado" login --url "$KADO_HOST"
`;
};
