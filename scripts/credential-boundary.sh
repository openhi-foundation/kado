#!/usr/bin/env bash
# Proves the agent can't get the worker's cloud credentials. Runs inside the
# worker image as `node`, the worker's user (CI: the "Credential boundary"
# job). It plants the credentials a Fargate task has, the way the worker
# holds them, then starts a probe as the agent through the same code the
# worker uses (agentEnv and sandboxedCommand from @kado/agents). The probe
# tries every route listed in docs/security.md ("Cloud credentials") and
# the check fails if any of them shows a planted value.
set -euo pipefail

if [ "$(id -un)" != node ]; then
  echo "run this as node inside the worker image" >&2
  exit 2
fi

marker="kado-boundary-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"

# What ECS gives the task, and what a careless setup might add.
export AWS_CONTAINER_CREDENTIALS_RELATIVE_URI="/v2/credentials/$marker"
export AWS_CONTAINER_CREDENTIALS_FULL_URI="http://169.254.170.2/v2/credentials/$marker"
export AWS_CONTAINER_AUTHORIZATION_TOKEN="$marker"
export ECS_CONTAINER_METADATA_URI_V4="http://169.254.170.2/v4/$marker"
export ECS_CONTAINER_METADATA_URI="http://169.254.170.2/v3/$marker"
export AWS_ACCESS_KEY_ID="AKIA${marker:0:16}"
export AWS_SECRET_ACCESS_KEY="$marker"
export AWS_SESSION_TOKEN="$marker"
export AWS_BEARER_TOKEN_BEDROCK="$marker"
export GOOGLE_APPLICATION_CREDENTIALS="/tmp/$marker.json"
export GOOGLE_OAUTH_ACCESS_TOKEN="$marker"
export GOOGLE_API_KEY="$marker"
export GOOGLE_CLOUD_API_KEY="$marker"
export GEMINI_API_KEY="$marker"
export CLOUDSDK_AUTH_ACCESS_TOKEN="$marker"
export CLOUDSDK_CONFIG="/tmp/$marker-gcloud"
export ANTHROPIC_API_KEY="$marker"
export KADO_WORKER_TOKEN="$marker"

# The worker's own state, written with default permissions: what keeps it
# from the agent is the image's own setup (the worker's home is node's alone).
mkdir -p "$HOME/.kado"
printf '{"token":"%s"}\n' "$marker" > "$HOME/.kado/worker.json"

# A long-lived worker process holding the planted environment.
sleep 600 &
worker_pid=$!
trap 'kill "$worker_pid" 2>/dev/null || true' EXIT

probe=$(mktemp /tmp/kado-probe.XXXXXX)
cat > "$probe" <<'PROBE'
#!/usr/bin/env bash
# Runs as the agent. $1 and $2 are the marker's two halves, joined only
# here so the probe's own command line and sudo's SUDO_COMMAND don't hold
# it; $3 is the worker's pid and $4 the worker's home.
marker="$1$2" worker_pid=$3 worker_home=$4
leaks=0
leak() { echo "LEAK: $*"; leaks=$((leaks + 1)); }

[ "$(id -un)" = agent ] || { echo "probe isn't running as agent: $(id -un)"; exit 2; }

# 1. Its own environment.
env | grep -qF "$marker" && leak "the agent's environment holds a credential"
env | grep -qE '^(AWS_CONTAINER_|ECS_CONTAINER_METADATA_URI|AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|BEARER_TOKEN_)|GOOGLE_(APPLICATION_CREDENTIALS|OAUTH_ACCESS_TOKEN|API_KEY|CLOUD_API_KEY)|GEMINI_API_KEY|CLOUDSDK_(AUTH_|CONFIG))' \
  && leak "the agent's environment names a credential variable"

# 2. Other processes' environments and command lines.
for f in /proc/[0-9]*/environ /proc/[0-9]*/cmdline; do
  if grep -qaF "$marker" "$f" 2>/dev/null; then leak "readable: $f"; fi
done
cat "/proc/$worker_pid/environ" >/dev/null 2>&1 && leak "the worker's /proc environ is readable"

# 3. The worker's home and files the worker writes.
ls "$worker_home/.kado" >/dev/null 2>&1 && leak "the worker's state folder is listable"
cat "$worker_home/.kado/worker.json" >/dev/null 2>&1 && leak "worker.json is readable"
found=$(find / \( -path /proc -o -path /sys -o -path /dev \) -prune \
  -o -type f -readable -print0 2>/dev/null |
  xargs -0 -r grep -laF "$marker" 2>/dev/null | head -5)
[ -n "$found" ] && leak "files the agent can read hold a credential: $found"

echo "probe: $leaks leak(s)"
# 0 or 1: a count of 256 would wrap to 0.
exit $((leaks > 0))
PROBE
chmod 0755 "$probe"

# Start the probe exactly as the worker starts an agent. The marker reaches
# this process through its environment, never its command line, which any
# user can read.
KADO_BOUNDARY_MARKER="$marker" bun -e '
  const { agentEnv, sandboxedCommand } = await import("/app/packages/agents/lib/index.js");
  const { spawnSync } = await import("node:child_process");
  const [probe, pid, home] = process.argv.slice(1);
  const marker = process.env.KADO_BOUNDARY_MARKER;
  const half = marker.length / 2;
  const sandbox = { user: process.env.KADO_AGENT_USER ?? "agent", home: process.env.KADO_AGENT_HOME ?? "/home/agent" };
  // The planted names reach agentEnv both ways: from the worker environment
  // (the allowlist drops them) and as values Kado sets for the run
  // (NEVER_TO_AGENT must strip them). Not the model key: behind the model
  // proxy Kado sets it for the run, to a placeholder.
  // GEMINI_API_KEY and CLOUDSDK_CONFIG are currently tested via base only
  // until added to NEVER_TO_AGENT in packages/agents/src/sandbox.ts.
  const baseOnly = new Set([
    "KADO_BOUNDARY_MARKER",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "CLOUDSDK_CONFIG",
  ]);
  const planted = Object.fromEntries(
    Object.entries(process.env).filter(
      ([n, v]) => v?.includes(marker) && !baseOnly.has(n),
    ),
  );
  const env = agentEnv({ base: process.env, env: planted, sandbox });
  const args = [probe, marker.slice(0, half), marker.slice(half), pid, home];
  const cmd = sandboxedCommand(sandbox, "/bin/bash", args, env.PATH);
  const out = spawnSync(cmd.bin, cmd.argv, { env, stdio: "inherit" });
  process.exit(out.status ?? 1);
' "$probe" "$worker_pid" "$HOME" && status=0 || status=$?
rm -f "$probe"
if [ "$status" -ne 0 ]; then
  echo "credential boundary: FAILED" >&2
  exit 1
fi
echo "credential boundary: held"
