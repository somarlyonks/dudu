#!/bin/sh
set -eu

if [ "$(id -u)" -eq 0 ]; then
  # Drop default routes & prohibit host gateway (apple/container #2062/#1320)
  gw_ip="$(ip -4 route show default 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="via") {print $(i+1); exit}}')"
  ip -4 route del default 2>/dev/null || true
  ip -6 route del default 2>/dev/null || true
  if [ -n "${gw_ip:-}" ]; then
    ip -4 route replace prohibit "${gw_ip}/32" 2>/dev/null || true
  fi

  if ip -4 route show default 2>/dev/null | grep -q .; then
    echo "[capture-init] FATAL: failed to remove default IPv4 route" >&2
    exit 1
  fi

  exec setpriv \
    --reuid=1000 \
    --regid=1000 \
    --clear-groups \
    --inh-caps=-all \
    --ambient-caps=-all \
    --bounding-set=-all \
    --no-new-privs \
    -- node /app/server.mjs
fi

exec setpriv --no-new-privs -- node /app/server.mjs
