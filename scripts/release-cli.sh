#!/bin/sh
# Build the self-contained `kado` binaries for one release, their SHA-256s, and the install.sh that names them.
#   scripts/release-cli.sh <version> [platform ...]
# Platforms: darwin-arm64 darwin-x64 linux-x64 linux-arm64 windows-x64 (all unless named). Writes dist/cli/<version>/:
#   kado-<version>-<platform>.gz   each binary, gzipped (what install.sh downloads)
#   SHA256SUMS                     "<sha256>  <file>" per binary
#   install.sh                     rendered for this release (packages/cli/release/render.sh)
#   kado-<version>-windows-x64.exe  raw binary for both PowerShell and WinGet
#   install.ps1 and winget/*.yaml   rendered when Windows is included
# It uploads nothing: scripts/publish-cli.sh does, from the release-cli workflow. Run `bun install` first; it
# compiles the workspace packages the CLI imports, then bundles packages/cli/src/main.ts with bun build --compile,
# cross-compiling for each target. The darwin binaries are signed ad hoc (codesign), so build them on macOS.
set -eu
[ $# -ge 1 ] || { echo "usage: scripts/release-cli.sh <version> [platform ...]" >&2; exit 2; }
VERSION="$1"
shift
printf '%s' "$VERSION" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+' || { echo "REFUSING: version $VERSION is not X.Y.Z" >&2; exit 2; }
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/dist/cli/$VERSION"
[ ! -e "$OUT" ] || { echo "REFUSING: $OUT exists; remove it or use another version" >&2; exit 2; }
DEFINES="--define KADO_BUILD_VERSION=\"$VERSION\""
PLATFORMS="${*:-darwin-arm64 darwin-x64 linux-x64 linux-arm64 windows-x64}"
if command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  sha256() { sha256sum "$1" | cut -d' ' -f1; }
fi

# The packages the CLI imports resolve to their compiled lib/.
for p in protocol agents product coordinator worker; do
  (cd "$ROOT/packages/$p" && bun x tsc --build)
done

mkdir -p "$OUT"
: > "$OUT/SHA256SUMS"
for platform in $PLATFORMS; do
  case "$platform" in
    darwin-arm64|darwin-x64|linux-x64|linux-arm64|windows-x64) ;;
    *) echo "REFUSING: unknown platform $platform" >&2; exit 2 ;;
  esac
  bin="$OUT/kado-$VERSION-$platform"
  if [ "$platform" = windows-x64 ]; then bin="$bin.exe"; fi
  echo "== kado $VERSION for $platform"
  (cd "$ROOT/packages/cli" && bun build --compile --minify --sourcemap=none \
    --target="bun-$platform" $DEFINES \
    --outfile "$bin" src/main.ts)
  case "$platform" in
    darwin-*)
      # bun keeps the base binary's linker signature, which stops matching once the app is appended, and macOS kills
      # the binary on start. Sign it ad hoc before it is gzipped and hashed, and fail unless the signature verifies.
      command -v codesign >/dev/null 2>&1 || { echo "REFUSING: signing $platform needs codesign: build it on macOS" >&2; exit 2; }
      codesign --force -s - "$bin"
      codesign --verify -v "$bin"
      ;;
  esac
  if [ "$platform" != windows-x64 ]; then
    gzip -9n "$bin"
    bin="$bin.gz"
  fi
  printf '%s  %s\n' "$(sha256 "$bin")" "${bin##*/}" >> "$OUT/SHA256SUMS"
done
sh "$ROOT/packages/cli/release/render.sh" "$VERSION" "$OUT/SHA256SUMS" "$OUT" > "$OUT/install.sh"
echo "built:"
cat "$OUT/SHA256SUMS"
echo "and $OUT/install.sh"
