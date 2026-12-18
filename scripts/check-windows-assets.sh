#!/bin/sh
# Check the Windows installers against the verified executable hash and
# print the WinGet manifests for both release publishers.
set -eu
[ $# -eq 3 ] || { echo "usage: scripts/check-windows-assets.sh <dir> <exe> <sha256>" >&2; exit 2; }
DIR="$1"
EXE="$2"
SHA="$3"
manifests="winget/OpenHI.Kado.yaml winget/OpenHI.Kado.installer.yaml winget/OpenHI.Kado.locale.en-US.yaml"
for asset in install.ps1 $manifests; do
  [ -s "$DIR/$asset" ] || { echo "REFUSING: $asset is missing" >&2; exit 3; }
done
for asset in install.sh install.ps1 winget/OpenHI.Kado.installer.yaml; do
  grep -Fq "$SHA" "$DIR/$asset" || { echo "REFUSING: $asset does not pin $EXE" >&2; exit 3; }
done
printf '%s\n' "$manifests"
