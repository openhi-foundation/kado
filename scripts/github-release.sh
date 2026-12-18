#!/bin/sh
# Create the GitHub Release for one version of Kado, with its notes, checksums and a link to the downloads.
#   scripts/github-release.sh <version>
# The binaries are the ones OpenHI publishes on dist.openhi.org (scripts/release-cli.sh builds them and
# scripts/publish-cli.sh uploads them); nobody running Kado needs to build their own. The release carries SHA256SUMS
# and the binaries, installers and WinGet manifests from $KADO_RELEASE_DIR (default dist/cli/<version>), and its notes are that version's
# section of CHANGELOG.md plus the checksums and the dist link.
#   KADO_DIST_BASE     where releases are published (default https://dist.openhi.org)
#   KADO_RELEASE_DIR   the folder holding SHA256SUMS, installers, manifests and binaries
#   GITHUB_REPOSITORY  the repository to release on (set by GitHub Actions)
#   DRY_RUN=1          check everything and write the notes, then stop before anything is published
# Needs GH_TOKEN unless it is a dry run. The tag v<version> must already exist on the repository.
set -eu
[ $# -eq 1 ] || { echo "usage: scripts/github-release.sh <version>" >&2; exit 2; }
VERSION="$1"
printf '%s' "$VERSION" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+' || { echo "REFUSING: version $VERSION is not X.Y.Z" >&2; exit 2; }
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIR="${KADO_RELEASE_DIR:-$ROOT/dist/cli/$VERSION}"
DIST_BASE="${KADO_DIST_BASE:-https://dist.openhi.org}"
DIST_BASE="${DIST_BASE%/}"
case "$DIST_BASE" in
  */kado) BASE="$DIST_BASE" ;;
  *) BASE="$DIST_BASE/kado" ;;
esac
[ -f "$DIR/SHA256SUMS" ] || { echo "REFUSING: $DIR has no SHA256SUMS" >&2; exit 3; }

if command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  sha256() { sha256sum "$1" | cut -d' ' -f1; }
fi
# Every file the checksums name must be here and match.
files=""
while read -r sha file; do
  [ -f "$DIR/$file" ] || { echo "REFUSING: $file is missing from $DIR" >&2; exit 3; }
  [ "$(sha256 "$DIR/$file")" = "$sha" ] || { echo "REFUSING: $file does not match SHA256SUMS" >&2; exit 3; }
  files="$files $DIR/$file"
done < "$DIR/SHA256SUMS"
[ -n "$files" ] || { echo "REFUSING: SHA256SUMS is empty" >&2; exit 3; }
[ ! -f "$DIR/install.sh" ] || files="$files $DIR/install.sh"
windows="kado-$VERSION-windows-x64.exe"
if [ -f "$DIR/$windows" ]; then
  hash="$(sha256 "$DIR/$windows")"
  grep -Fxq "$hash  $windows" "$DIR/SHA256SUMS" || { echo "REFUSING: no checksum for $windows" >&2; exit 3; }
  manifests="$(sh "$ROOT/scripts/check-windows-assets.sh" "$DIR" "$windows" "$hash")"
  for asset in install.ps1 $manifests; do
    files="$files $DIR/$asset"
  done
fi

notes="$(mktemp)"
trap 'rm -f "$notes"' EXIT
# The version's section of CHANGELOG.md, up to the next version heading.
awk -v v="$VERSION" '
  /^## / { if (on) exit; if ($0 ~ "^## \\[" v "\\]") { on = 1; next } }
  on { print }
' "$ROOT/CHANGELOG.md" > "$notes"
grep -q '[^[:space:]]' "$notes" || { echo "REFUSING: CHANGELOG.md has no \"## [$VERSION]\" section with notes" >&2; exit 3; }
{
  printf '\n## Downloads\n\n'
  printf 'The official binaries are published under `%s/releases/%s/` ([SHA256SUMS](%s/releases/%s/SHA256SUMS)) and install with:\n\n' "$BASE" "$VERSION" "$BASE" "$VERSION"
  printf '    curl -fsSL %s/install.sh | sh\n\n' "$BASE"
  if [ -f "$DIR/$windows" ]; then
    printf 'On x64 Windows, run this in Windows PowerShell 5.1 or PowerShell 7 or later:\n\n'
    printf '    Invoke-RestMethod -UseBasicParsing %s/install.ps1 | Invoke-Expression\n\n' "$BASE"
  fi
  printf 'The same files are attached below. SHA-256 checksums:\n\n'
  sed 's/^/    /' "$DIR/SHA256SUMS"
  printf '\nContainer images: `ghcr.io/openhi-foundation/kado-worker:%s` and `ghcr.io/openhi-foundation/kado-egress:%s`.\n' "$VERSION" "$VERSION"
} >> "$notes"

if [ "${DRY_RUN:-0}" = 1 ]; then
  echo "github-release: dry run: would create v$VERSION with:"
  for f in $files "$DIR/SHA256SUMS"; do echo "  $(basename "$f")"; done
  echo "--- notes ---"
  cat "$notes"
  exit 0
fi
[ -n "${GH_TOKEN:-}" ] || { echo "github-release: GH_TOKEN is not set" >&2; exit 2; }
gh release view "v$VERSION" >/dev/null 2>&1 && { echo "REFUSING: release v$VERSION already exists; versions are immutable" >&2; exit 3; }
# shellcheck disable=SC2086
gh release create "v$VERSION" --verify-tag --title "Kado $VERSION" --notes-file "$notes" $files "$DIR/SHA256SUMS"
