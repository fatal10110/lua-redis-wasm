#!/usr/bin/env bash
# Run one Lua script on real Redis and Valkey servers and print each raw RESP reply.
#
#   real-redis.sh 'return redis.sha1hex()'        # EVAL <script> 0
#   real-redis.sh -f script.lua                   # script from a file
#   real-redis.sh -c load 'return +'              # SCRIPT LOAD instead of EVAL
#   SERVERS="redis:7.4 valkey/valkey:8.0" real-redis.sh '...'
#
# Needs Docker. Each server is a throwaway container without network or volumes.
# The raw reply goes through `cat -v`, so NUL (^@) and stray CR (^M) bytes are visible.
set -euo pipefail

SERVERS="${SERVERS:-redis:6.2 redis:7.0 redis:7.2 redis:7.4 redis:8.0 valkey/valkey:8.0 valkey/valkey:9.0}"

mode=eval
if [ "${1:-}" = "-c" ]; then mode="${2:?-c needs eval or load}"; shift 2; fi
if [ "${1:-}" = "-f" ]; then file="${2:?-f needs a path}"; else file=""; : "${1:?usage: real-redis.sh [-c eval|load] <script> | -f <file>}"; fi
case "$mode" in eval | load) ;; *) echo "unknown command: $mode" >&2; exit 2 ;; esac

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
if [ -n "$file" ]; then cp "$file" "$tmp/script"; else printf '%s' "$1" >"$tmp/script"; fi

# The request is written as RESP, so the script bytes reach the server unchanged.
len="$(wc -c <"$tmp/script" | tr -d ' ')"
{
  if [ "$mode" = eval ]; then printf '*3\r\n$4\r\nEVAL\r\n$%s\r\n' "$len"; else printf '*3\r\n$6\r\nSCRIPT\r\n$4\r\nLOAD\r\n$%s\r\n' "$len"; fi
  cat "$tmp/script"
  if [ "$mode" = eval ]; then printf '\r\n$1\r\n0\r\n'; else printf '\r\n'; fi
  printf '*1\r\n$4\r\nQUIT\r\n'
} >"$tmp/request"

run() {
  docker run --rm -i --network none --entrypoint bash "$1" -c '
    bin=$(command -v valkey-server || command -v redis-server)
    "$bin" --save "" --port 6379 --daemonize yes >/dev/null
    for _ in $(seq 50); do (exec 3<>/dev/tcp/127.0.0.1/6379) 2>/dev/null && break; sleep 0.1; done
    exec 3<>/dev/tcp/127.0.0.1/6379
    cat >&3
    timeout 20 cat <&3' <"$tmp/request"
}

status=0
i=0
for server in $SERVERS; do
  i=$((i + 1))
  (run "$server" >"$tmp/out.$i" 2>"$tmp/err.$i" || echo "$?" >"$tmp/fail.$i") &
done
wait
i=0
for server in $SERVERS; do
  i=$((i + 1))
  echo "== $server"
  # The last line is QUIT's +OK.
  if [ -s "$tmp/out.$i" ]; then sed -e '$d' -e 's/\r$//' "$tmp/out.$i" | cat -v; else status=1; echo "FAILED (exit $(cat "$tmp/fail.$i" 2>/dev/null || echo 0))"; tail -3 "$tmp/err.$i"; fi
done
exit $status
