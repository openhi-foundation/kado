#!/bin/sh
# Add lines to the Unreleased section of a CHANGELOG.md, one bullet per non-empty line.
#   scripts/changelog-add.sh <changelog-file> <lines-file>
# The sync to the public repository runs it, so each sync PR adds to that repository's own CHANGELOG.md. A file
# without an "## [Unreleased]" heading gets one at the top, under the title.
set -eu
[ $# -eq 2 ] || { echo "usage: scripts/changelog-add.sh <changelog-file> <lines-file>" >&2; exit 2; }
FILE="$1"
LINES="$2"
[ -f "$FILE" ] || { echo "changelog-add: no $FILE" >&2; exit 2; }
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
if ! grep -q '^## \[Unreleased\]' "$FILE"; then
  awk 'NR == 1 && /^# / { print; print ""; print "## [Unreleased]"; next } { print }' "$FILE" > "$tmp"
  grep -q '^## \[Unreleased\]' "$tmp" || { printf '## [Unreleased]\n\n' | cat - "$FILE" > "$tmp"; }
  cp "$tmp" "$FILE"
fi
awk -v lines="$LINES" '
  { print }
  /^## \[Unreleased\]/ && !done {
    print ""
    while ((getline line < lines) > 0) if (line ~ /[^[:space:]]/) print "- " line
    done = 1
  }
' "$FILE" > "$tmp"
cp "$tmp" "$FILE"
