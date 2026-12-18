#!/bin/sh
# Kado's installer (docs/install.md):   curl -fsSL https://dist.openhi.org/kado/install.sh | sh
#
# It installs the `kado` command, one self-contained binary with no Node needed, into ~/.openhi/kado/<version>,
# points ~/.openhi/kado/current at it, and puts a small `kado` launcher in ~/.local/bin. Then `kado login` signs
# in with GitHub and `kado worker setup` makes this computer a Kado worker.
#
# TRUST. This script, and the SHA-256 of each binary written into it, are trusted because the host it was
# downloaded from (dist.openhi.org) served them (as rustup's installer is). Every binary is checked against its SHA-256 before anything uses it.
# `kado update` reads the same published file to find a newer version, so there is one record of what is current.
#
# render.sh writes one published version, its file names and SHA-256s, and the dist base (KADO_DIST_BASE when
# rendering) into the @...@ fields below.
#
# Options (environment): KADO_ROOT (default ~/.openhi/kado), KADO_BIN (default ~/.local/bin), KADO_DIST_BASE (where the
# release is published, or a mirror of it: https, or file:// for a local copy), KADO_INSTALL_WAIT (seconds to wait for
# another installer, default 120).
set -eu

KADO_VERSION="@VERSION@"
# one binary per platform; a platform the release was not built for is empty here
KADO_DARWIN_ARM64_FILE="@DARWIN_ARM64_FILE@"
KADO_DARWIN_ARM64_SHA256="@DARWIN_ARM64_SHA256@"
KADO_DARWIN_X64_FILE="@DARWIN_X64_FILE@"
KADO_DARWIN_X64_SHA256="@DARWIN_X64_SHA256@"
KADO_LINUX_X64_FILE="@LINUX_X64_FILE@"
KADO_LINUX_X64_SHA256="@LINUX_X64_SHA256@"
KADO_LINUX_ARM64_FILE="@LINUX_ARM64_FILE@"
KADO_LINUX_ARM64_SHA256="@LINUX_ARM64_SHA256@"
# Windows uses install.ps1. These fields also feed the native updater.
KADO_WINDOWS_X64_FILE="@WINDOWS_X64_FILE@"
KADO_WINDOWS_X64_SHA256="@WINDOWS_X64_SHA256@"
KADO_DIST_BASE="${KADO_DIST_BASE:-@DIST_BASE@}"
KADO_ROOT="${KADO_ROOT:-$HOME/.openhi/kado}"
KADO_BIN="${KADO_BIN:-$HOME/.local/bin}"
MARK="# kado launcher"

say() { printf 'kado install: %s\n' "$*"; }
die() { printf 'kado install: %s\n' "$*" >&2; exit 1; }

case "$KADO_VERSION$KADO_DARWIN_ARM64_SHA256$KADO_LINUX_X64_SHA256" in
  *@*) die "this copy of the installer was never published with a release: use the install.sh from a release" ;;
esac
os="$(uname -s)"
arch="$(uname -m)"
case "$os $arch" in
  "Darwin arm64") platform=darwin-arm64; file="$KADO_DARWIN_ARM64_FILE"; sha="$KADO_DARWIN_ARM64_SHA256" ;;
  "Darwin x86_64") platform=darwin-x64; file="$KADO_DARWIN_X64_FILE"; sha="$KADO_DARWIN_X64_SHA256" ;;
  "Linux x86_64"|"Linux amd64") platform=linux-x64; file="$KADO_LINUX_X64_FILE"; sha="$KADO_LINUX_X64_SHA256" ;;
  "Linux aarch64"|"Linux arm64") platform=linux-arm64; file="$KADO_LINUX_ARM64_FILE"; sha="$KADO_LINUX_ARM64_SHA256" ;;
  *) die "kado is not available for $os $arch: it runs on macOS (Apple silicon or Intel) and Linux (x86_64 or arm64)" ;;
esac
[ -n "$sha" ] && [ -n "$file" ] || die "kado $KADO_VERSION was not published for $platform"
for tool in curl gzip mkdir mv; do
  command -v "$tool" >/dev/null 2>&1 || die "this installer needs $tool"
done
if command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
elif command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | cut -d' ' -f1; }
else
  die "this installer needs shasum or sha256sum"
fi
case "$KADO_DIST_BASE" in
  https://*) proto="=https" ;;
  file://*) proto="=file" ;;
  *) die "KADO_DIST_BASE must be an https:// address (or file:// for a local copy)" ;;
esac

dest="$KADO_ROOT/$KADO_VERSION"
mkdir -p "$KADO_ROOT" "$KADO_BIN"

# ONE INSTALLER AT A TIME, and `kado update` takes the same lock: an atomic mkdir, its holder's pid inside. A lock is
# only ever removed by whoever made it. One left by an installer that stopped (its pid no longer runs, or it never
# wrote one) is a refusal that says what to remove, never taken over silently.
lock="$KADO_ROOT/.install.lock"
stage=""
cleanup() {
  [ -z "$stage" ] || rm -rf "$stage"
  if [ "$(cat "$lock/pid" 2>/dev/null)" = "$$" ]; then
    rm -f "$lock/pid"
    rmdir "$lock" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 1' INT TERM
waited=0
wait_for="${KADO_INSTALL_WAIT:-120}"
until mkdir "$lock" 2>/dev/null; do
  holder="$(cat "$lock/pid" 2>/dev/null || true)"
  if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
    die "an earlier kado installer stopped while holding its lock (pid $holder no longer runs). Check that no kado \
installer or kado update is running, then remove $lock and run this again"
  fi
  [ "$waited" -lt $((wait_for * 5)) ] || die "another kado installer has held $lock for over $wait_for s. If none is \
running, remove that folder and run this again"
  waited=$((waited + 1))
  sleep 0.2
done
printf '%s\n' "$$" > "$lock/pid"

# Installed already (by this script or kado update): nothing to download.
if [ ! -x "$dest/bin/kado" ] || [ "$(cat "$dest/KADO.sha256" 2>/dev/null)" != "$sha" ]; then
  [ ! -e "$dest" ] || die "$dest exists but is not this release: move it aside and run this again"
  stage="$(mktemp -d "$KADO_ROOT/.staging.XXXXXX")"
  say "downloading kado $KADO_VERSION for $platform"
  curl -fsSL --proto "$proto" -o "$stage/kado.gz" "$KADO_DIST_BASE/kado/releases/$KADO_VERSION/$file" || \
    die "the download failed: nothing installed"
  got="$(sha256 "$stage/kado.gz")"
  [ "$got" = "$sha" ] || die "the download is $got, not the published $sha: nothing installed"
  mkdir -p "$stage/tree/bin"
  gzip -dc "$stage/kado.gz" > "$stage/tree/bin/kado" || die "the download would not unpack: nothing installed"
  chmod 755 "$stage/tree/bin/kado"
  # The SHA-256 above pins these bytes, so running it is running what was published.
  ran="$("$stage/tree/bin/kado" --version 2>/dev/null || true)"
  [ "$ran" = "$KADO_VERSION" ] || die "the downloaded kado says it is \"$ran\", not $KADO_VERSION: nothing installed"
  printf '%s\n' "$sha" > "$stage/tree/KADO.sha256"
  mv "$stage/tree" "$dest"                          # a version is moved in whole, never over another
fi

# `current` -> this version, switched atomically: a new link under this run's own name, renamed over the old one.
# Older versions stay, so going back is pointing `current` at one again.
ln -s "$KADO_VERSION" "$KADO_ROOT/.current.$$"
case "$os" in
  Darwin) mv -fh "$KADO_ROOT/.current.$$" "$KADO_ROOT/current" ;;
  *) mv -fT "$KADO_ROOT/.current.$$" "$KADO_ROOT/current" ;;
esac

launcher="$KADO_BIN/kado"
if [ -e "$launcher" ] && ! grep -q "^$MARK" "$launcher" 2>/dev/null; then
  die "$launcher exists and is not kado's launcher: move it aside and run this again"
fi
tmp="$KADO_BIN/.kado.$$"
printf '#!/bin/sh\n%s\nexec "%s/current/bin/kado" "$@"\n' "$MARK" "$KADO_ROOT" > "$tmp"
chmod 755 "$tmp"
mv -f "$tmp" "$launcher"
say "installed kado $KADO_VERSION in $dest"
case ":$PATH:" in
  *":$KADO_BIN:"*) ;;
  *) case "${SHELL:-}" in
       */fish)
         say "add $KADO_BIN to your PATH (fish):"
         say "  fish_add_path \"$KADO_BIN\""
         ;;
       */pwsh|*/powershell)
         say "add $KADO_BIN to your PATH (PowerShell):"
         say "  \$env:PATH = \"$KADO_BIN:\$env:PATH\"   # for this shell now"
         say "  Add-Content \$PROFILE '\$env:PATH = \"$KADO_BIN:\$env:PATH\"'"
         ;;
       *)
         case "${SHELL:-}" in
           */zsh) shell_label=" (zsh)"; rc="~/.zprofile" ;;
           */bash) shell_label=" (bash)"; rc="~/.bashrc" ;;
           *) shell_label=""; rc="~/.profile" ;;
         esac
         say "add $KADO_BIN to your PATH$shell_label:"
         say "  echo 'export PATH=\"$KADO_BIN:\$PATH\"' >> $rc"
         say "  export PATH=\"$KADO_BIN:\$PATH\"   # for this shell now"
         ;;
     esac ;;
esac
say "next:"
say "  sign in:          kado login"
say "  chat with Kado:   kado chat"
say "  set up a worker:  kado worker setup"
say "  built-in help:    kado guide"
say "  update later:     kado update"
