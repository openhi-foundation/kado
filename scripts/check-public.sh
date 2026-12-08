#!/bin/sh
# Fail when a public path contains a banned term.
#   scripts/check-public.sh
# Public means everything except the paths in public-paths. The terms are in scripts/banned-terms, a hosted-only
# file: a copy without it has nothing to check and passes. Run by `build:all`.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
TERMS="scripts/banned-terms"
PATHS="public-paths"
[ -f "$TERMS" ] || { echo "check-public: no $TERMS here; nothing to check"; exit 0; }
[ -f "$PATHS" ] || { echo "check-public: REFUSING: $TERMS exists but $PATHS does not" >&2; exit 2; }

patterns="$(mktemp)"
trap 'rm -f "$patterns"' EXIT
grep -Ev '^[[:space:]]*(#|$)' "$TERMS" > "$patterns"

# Every hosted-only path is excluded from the search.
set -- "."
while IFS= read -r line; do
  case "$line" in ''|'#'*) continue ;; esac
  set -- "$@" ":(exclude)$line"
done < "$PATHS"

if git grep -n -I -i -P --untracked --exclude-standard -f "$patterns" -- "$@" ":(exclude)bun.lock"; then
  echo "check-public: FAILED: the lines above hold a banned term. Reword them with made-up names (Acme, example-org," >&2
  echo "alice, bob), or, if the file is ours alone, add it to public-paths." >&2
  exit 1
fi
echo "check-public: ok"
