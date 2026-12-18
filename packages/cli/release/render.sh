#!/bin/sh
# Write install.sh for ONE release: its version and, for each platform it was built for, the file name and SHA-256.
# A platform not built is left empty; the installer then says it was not published there.
#   render.sh <version> <SHA256SUMS file> [windows-output-dir] > install.sh
# KADO_DIST_BASE, when set, becomes the installer's default download address (else https://dist.openhi.org).
# The SHA256SUMS file is what scripts/release-cli.sh writes: "<sha256>  <filename>" per line.
set -eu
[ $# -eq 2 ] || [ $# -eq 3 ] || { echo "usage: render.sh <version> <SHA256SUMS> [windows-output-dir]" >&2; exit 2; }
VERSION="$1"
SUMS="$2"
printf '%s' "$VERSION" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+' || { echo "REFUSING: version $VERSION is not X.Y.Z" >&2; exit 2; }
[ -f "$SUMS" ] || { echo "REFUSING: no $SUMS" >&2; exit 2; }

field() {   # <platform> [extension]: sets FILE and SHA for it, empty when it was not built
  FILE="" SHA=""
  name="kado-$VERSION-$1.${2:-gz}"
  line="$(awk -v file="$name" '$2 == file {print}' "$SUMS")"
  [ -n "$line" ] || return 0
  SHA="$(printf '%s' "$line" | cut -d' ' -f1)"
  FILE="$name"
  [ "${#SHA}" = 64 ] || { echo "REFUSING: invalid or duplicate checksum for $1" >&2; exit 2; }
  printf '%s' "$SHA" | grep -Eqx '[0-9a-f]{64}' || { echo "REFUSING: sha256 $SHA for $1" >&2; exit 2; }
}
field darwin-arm64; DA_FILE="$FILE" DA_SHA="$SHA"
field darwin-x64; DX_FILE="$FILE" DX_SHA="$SHA"
field linux-x64; LX_FILE="$FILE" LX_SHA="$SHA"
field linux-arm64; LA_FILE="$FILE" LA_SHA="$SHA"
field windows-x64 exe; WX_FILE="$FILE" WX_SHA="$SHA"
[ -n "$DA_SHA$DX_SHA$LX_SHA$LA_SHA$WX_SHA" ] || { echo "REFUSING: $SUMS names no kado-$VERSION binary" >&2; exit 2; }
# The installer refuses to run with an unrendered field; an empty platform must be empty, not "@...@".
BASE="${KADO_DIST_BASE:-https://dist.openhi.org}"
case "$BASE" in
  *[!a-zA-Z0-9._:/%~-]*) echo "REFUSING: unsafe installer base URL" >&2; exit 2 ;;
esac
DIST_BASE="${BASE%/}"
if [ -n "$WX_SHA" ] && [ -n "${3:-}" ]; then
  sed -e "s/@VERSION@/$VERSION/" -e "s|@DIST_BASE@|$DIST_BASE|" \
      -e "s/@WINDOWS_X64_FILE@/$WX_FILE/" -e "s/@WINDOWS_X64_SHA256@/$WX_SHA/" \
      "$(dirname "$0")/install.ps1" > "$3/install.ps1"
  # The WinGet community repository needs a public HTTPS URL even in a local test build.
  mkdir -p "$3/winget"
  for template in "$(dirname "$0")"/winget/*.yaml; do
    sed -e "s/@VERSION@/$VERSION/g" -e "s/@WINDOWS_X64_FILE@/$WX_FILE/" \
        -e "s/@WINDOWS_X64_SHA256@/$WX_SHA/" "$template" > "$3/winget/${template##*/}"
  done
fi
sed -e "s/@VERSION@/$VERSION/" -e "s|@DIST_BASE@|$DIST_BASE|" \
    -e "s/@DARWIN_ARM64_FILE@/$DA_FILE/" -e "s/@DARWIN_ARM64_SHA256@/$DA_SHA/" \
    -e "s/@DARWIN_X64_FILE@/$DX_FILE/" -e "s/@DARWIN_X64_SHA256@/$DX_SHA/" \
    -e "s/@LINUX_X64_FILE@/$LX_FILE/" -e "s/@LINUX_X64_SHA256@/$LX_SHA/" \
    -e "s/@LINUX_ARM64_FILE@/$LA_FILE/" -e "s/@LINUX_ARM64_SHA256@/$LA_SHA/" \
    -e "s/@WINDOWS_X64_FILE@/$WX_FILE/" -e "s/@WINDOWS_X64_SHA256@/$WX_SHA/" \
    "$(dirname "$0")/install.sh"
