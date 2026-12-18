#!/bin/sh
# Run the rendered install.sh against the files scripts/release-cli.sh staged, before anything is published:
#   scripts/smoke-cli.sh <version>
# Installs into a scratch folder for this machine's platform (install.sh picks it from uname) through
# KADO_DIST_BASE=file://..., and checks the installed `kado --version` prints the version. On macOS it also checks
# the installed binary's code signature.
set -eu
[ $# -eq 1 ] || { echo "usage: scripts/smoke-cli.sh <version>" >&2; exit 2; }
VERSION="$1"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/dist/cli/$VERSION"
[ -f "$OUT/install.sh" ] || { echo "REFUSING: build it first: scripts/release-cli.sh $VERSION" >&2; exit 3; }
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/base/kado/releases/$VERSION"
cp "$OUT"/*.gz "$OUT/SHA256SUMS" "$TMP/base/kado/releases/$VERSION/"
KADO_DIST_BASE="file://$TMP/base" KADO_ROOT="$TMP/root" KADO_BIN="$TMP/bin" sh "$OUT/install.sh"
bin="$TMP/root/$VERSION/bin/kado"
if [ "$(uname -s)" = "Darwin" ]; then
  codesign --verify -v "$bin"
fi
ran="$("$bin" --version)"
[ "$ran" = "$VERSION" ] || { echo "SMOKE FAILED: the installed kado says \"$ran\", not $VERSION" >&2; exit 1; }
echo "smoke ok: kado $ran installed and runs on $(uname -s) $(uname -m)"
