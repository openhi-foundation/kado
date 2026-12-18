#!/bin/sh
# Starts Squid, then once a minute fetches the rules and users files the
# coordinator writes and reloads Squid when they changed. A bad file is
# never loaded: Squid checks the new config first and the old one stays.
#
# In the cloud the files come from S3 (KADO_EGRESS_BUCKET, KADO_EGRESS_PREFIX),
# signed with the task role's credentials. On a laptop the worker writes them
# into a mounted folder (KADO_EGRESS_DIR) and nothing is fetched.
set -eu
dir=/var/lib/kado-egress
src=${KADO_EGRESS_DIR:-}
region=${AWS_REGION:-us-east-1}

say() { printf '%s kado-egress: %s\n' "$(date -u +%FT%TZ)" "$1" >&2; }

# Until the first rules arrive: refuse everything when enforcing, allow and
# log everything when only logging.
if [ ! -s "$dir/rules.conf" ]; then
  if [ "${KADO_EGRESS_ENFORCE:-1}" != 0 ]; then
    echo "http_access deny all" > "$dir/rules.conf"
  else
    echo "http_access allow all" > "$dir/rules.conf"
  fi
fi
touch "$dir/users"

fetch_s3() {
  key=$1
  out=$2
  creds=$(curl -fsS --max-time 5 "http://169.254.170.2${AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}") || return 1
  ak=$(printf '%s' "$creds" | jq -r .AccessKeyId)
  sk=$(printf '%s' "$creds" | jq -r .SecretAccessKey)
  token=$(printf '%s' "$creds" | jq -r .Token)
  printf 'user = "%s:%s"\nheader = "x-amz-security-token: %s"\n' "$ak" "$sk" "$token" |
    curl -fsS --max-time 20 \
      --aws-sigv4 "aws:amz:${region}:s3" \
      -K - \
      -o "$out" \
      "https://${KADO_EGRESS_BUCKET}.s3.${region}.amazonaws.com/${KADO_EGRESS_PREFIX}${key}"
}

fetch() {
  name=$1
  if [ -n "$src" ]; then
    [ -f "$src/$name" ] && cp "$src/$name" "$dir/$name.new"
  elif [ -n "${KADO_EGRESS_BUCKET:-}" ]; then
    fetch_s3 "$name" "$dir/$name.new"
  else
    return 1
  fi
}

# Fetch both files. Returns 0 when new ones were loaded into place, 1 when
# nothing changed or a fetch failed, 2 when the new ones don't parse.
refresh() {
  changed=0
  for name in rules.conf users; do
    rm -f "$dir/$name.new"
    if ! fetch "$name" 2>/dev/null; then
      rm -f "$dir/$name.new"
      continue
    fi
    # An empty rules file is never loaded.
    if [ "$name" = rules.conf ] && [ ! -s "$dir/$name.new" ]; then
      rm -f "$dir/$name.new"
      continue
    fi
    if cmp -s "$dir/$name.new" "$dir/$name"; then
      rm -f "$dir/$name.new"
    else
      changed=1
    fi
  done
  [ "$changed" = 1 ] || return 1
  for name in rules.conf users; do
    cp "$dir/$name" "$dir/$name.old"
    if [ -f "$dir/$name.new" ]; then mv "$dir/$name.new" "$dir/$name"; fi
  done
  if squid -k parse -f /etc/squid/squid.conf >/dev/null 2>&1; then
    say "loaded new rules"
    return 0
  fi
  say "new rules don't parse; keeping the old ones"
  for name in rules.conf users; do
    mv "$dir/$name.old" "$dir/$name"
  done
  return 2
}

refresh || true
squid -N -f /etc/squid/squid.conf &
pid=$!
trap 'kill -TERM "$pid" 2>/dev/null' TERM INT

while kill -0 "$pid" 2>/dev/null; do
  sleep "${KADO_EGRESS_REFRESH_SECONDS:-60}" &
  wait $! || true
  if refresh && [ -f /run/kado-egress/squid.pid ]; then
    squid -k reconfigure -f /etc/squid/squid.conf 2>/dev/null || true
  fi
done
wait "$pid"
