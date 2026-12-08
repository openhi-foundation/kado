#!/bin/sh
# Write install.sh for ONE release: its version and, for each platform it was built for, the file name and SHA-256.
# A platform not built is left empty; the installer then says it was not published there.
#   render.sh <version> <SHA256SUMS file> > install.sh
# KADO_DIST_BASE, when set, becomes the installer's default download address (else https://dist.openhi.org).
# The SHA256SUMS file is what scripts/release-cli.sh writes: "<sha256>  kado-<version>-<platform>.gz" per line.
set -eu
[ $# -eq 2 ] || { echo "usage: render.sh <version> <SHA256SUMS>" >&2; exit 2; }
VERSION="$1"
SUMS="$2"
printf '%s' "$VERSION" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+' || { echo "REFUSING: version $VERSION is not X.Y.Z" >&2; exit 2; }
[ -f "$SUMS" ] || { echo "REFUSING: no $SUMS" >&2; exit 2; }

field() {   # <platform>: sets FILE and SHA for it, empty when it was not built
  FILE="" SHA=""
  line="$(grep -E "  kado-$VERSION-$1\.gz\$" "$SUMS" || true)"
  [ -n "$line" ] || return 0
  SHA="$(printf '%s' "$line" | cut -d' ' -f1)"
  FILE="kado-$VERSION-$1.gz"
  printf '%s' "$SHA" | grep -Eqx '[0-9a-f]{64}' || { echo "REFUSING: sha256 $SHA for $1" >&2; exit 2; }
}
field darwin-arm64; DA_FILE="$FILE" DA_SHA="$SHA"
field darwin-x64; DX_FILE="$FILE" DX_SHA="$SHA"
field linux-x64; LX_FILE="$FILE" LX_SHA="$SHA"
field linux-arm64; LA_FILE="$FILE" LA_SHA="$SHA"
[ -n "$DA_SHA$DX_SHA$LX_SHA$LA_SHA" ] || { echo "REFUSING: $SUMS names no kado-$VERSION binary" >&2; exit 2; }
# The installer refuses to run with an unrendered field; an empty platform must be empty, not "@...@".
DIST_BASE="$(printf '%s' "${KADO_DIST_BASE:-https://dist.openhi.org}" | sed -e 's/[\/&|]/\\&/g')"
sed -e "s/@VERSION@/$VERSION/" -e "s|@DIST_BASE@|$DIST_BASE|" \
    -e "s/@DARWIN_ARM64_FILE@/$DA_FILE/" -e "s/@DARWIN_ARM64_SHA256@/$DA_SHA/" \
    -e "s/@DARWIN_X64_FILE@/$DX_FILE/" -e "s/@DARWIN_X64_SHA256@/$DX_SHA/" \
    -e "s/@LINUX_X64_FILE@/$LX_FILE/" -e "s/@LINUX_X64_SHA256@/$LX_SHA/" \
    -e "s/@LINUX_ARM64_FILE@/$LA_FILE/" -e "s/@LINUX_ARM64_SHA256@/$LA_SHA/" \
    "$(dirname "$0")/install.sh"
