#!/usr/bin/env bash
# Expose the dudu HTTP API to your tailnet via `tailscale serve` (tailnet-only, never public).
#
# The service keeps listening on 127.0.0.1 only; tailscaled terminates TLS with a
# MagicDNS certificate and proxies to it. That matches ARCHITECTURE §7 (bind loopback
# or a trusted VPN interface only, never the public internet, never `tailscale funnel`).
#
#   ./scripts/tailnet.sh up       # enable https://<host>.<tailnet>.ts.net -> 127.0.0.1:8787 (idempotent)
#   ./scripts/tailnet.sh status   # serve config + reachability probe through the tailnet URL
#   ./scripts/tailnet.sh off      # disable the proxy (service stays local-only)
#   ./scripts/tailnet.sh url      # print the tailnet base URL (for scripts/build-shortcut.mjs)
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG_PATH="${DUDU_CONFIG:-${ROOT_DIR}/dudu.config.json}"

log() { printf '[tailnet] %s\n' "$*"; }
die() {
  printf '[tailnet] ERROR: %s\n' "$*" >&2
  exit 1
}

# The macOS app ships the CLI inside the bundle, which is usually not on PATH.
find_tailscale() {
  if [[ -n "${DUDU_TAILSCALE_BIN:-}" && -x "${DUDU_TAILSCALE_BIN}" ]]; then
    printf '%s\n' "${DUDU_TAILSCALE_BIN}"
    return 0
  fi
  if command -v tailscale >/dev/null 2>&1; then
    command -v tailscale
    return 0
  fi
  local app_bin="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
  if [[ -x "$app_bin" ]]; then
    printf '%s\n' "$app_bin"
    return 0
  fi
  return 1
}

read_server_target() {
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    let host = "127.0.0.1";
    let port = 8787;
    let token = "";
    try {
      const cfgPath = path.resolve(process.argv[1]);
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      host = cfg.server?.host || host;
      port = cfg.server?.port || port;
      token = cfg.server?.apiToken || "";
    } catch {}
    process.stdout.write(`${host}\n${port}\n${token}\n`);
  ' "$CONFIG_PATH"
}

tailnet_name() {
  "$TS" status --json 2>/dev/null | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const j = JSON.parse(s);
        const name = String(j.Self?.DNSName || "").replace(/\.$/, "");
        if (name) process.stdout.write(name);
      } catch {}
    });
  '
}

cmd_up() {
  local roots host port token
  roots="$(read_server_target)"
  host="$(printf '%s' "$roots" | sed -n 1p)"
  port="$(printf '%s' "$roots" | sed -n 2p)"

  # Tailscale may still be starting after a reboot (its system extension comes up
  # independently of our LaunchAgent), so wait briefly instead of failing the
  # boot chain's best-effort exposure step.
  local wait_s="${DUDU_TAILNET_WAIT:-30}" waited=0
  while [[ "$waited" -lt "$wait_s" ]]; do
    if "$TS" status --json 2>/dev/null | node -e '
      let s = "";
      process.stdin.on("data", (d) => (s += d)).on("end", () => {
        try { process.exit(JSON.parse(s).BackendState === "Running" ? 0 : 1); } catch { process.exit(1); }
      });
    '; then
      break
    fi
    sleep 2
    waited=$((waited + 2))
  done

  # `tailscale serve` proxies from the tailnet to a local address; a non-loopback
  # server.host still works because we always target loopback here.
  local target="http://127.0.0.1:${port}"
  log "proxying https://<host>.<tailnet>.ts.net -> ${target} (server.host=${host})"
  "$TS" serve --bg --https=443 "$target" >/dev/null || die "tailscale serve failed"

  local url
  url="$(cmd_url)"
  [[ -n "$url" ]] || die "could not determine the tailnet DNS name (is MagicDNS/HTTPS enabled?)"
  log "ready: ${url}"
  log "shortcut: npm run shortcut -- --url ${url} --open"
}

cmd_url() {
  local name
  name="$(tailnet_name)"
  [[ -n "$name" ]] || return 0
  printf 'https://%s' "$name"
}

cmd_status() {
  "$TS" serve status 2>&1 | head -20

  local cfg url port token
  cfg="$(read_server_target)"
  port="$(printf '%s\n' "$cfg" | sed -n 2p)"
  token="$(printf '%s\n' "$cfg" | sed -n 3p)"
  url="$(cmd_url)"
  [[ -n "$url" ]] || {
    printf '\nlocal probe: '
    curl -fsS -m 5 -o /dev/null "http://127.0.0.1:${port}/status" && printf 'ok\n' || printf 'FAILED\n'
    return 0
  }
  printf '\nreachability: '
  if [[ -n "$token" ]]; then
    curl -fsS -m 10 -H "Authorization: Bearer ${token}" "${url}/status" || printf 'FAILED'
  else
    curl -fsS -m 10 -o /dev/null -w '%{http_code}' "${url}/status" || printf 'FAILED'
  fi
  printf '  (via %s)\n' "$url"
}

cmd_off() {
  "$TS" serve --https=443 off >/dev/null 2>&1 || die "tailscale serve off failed"
  log "tailnet proxy disabled; dudu is loopback-only again"
}

TS="$(find_tailscale)" || die "Tailscale CLI not found (set DUDU_TAILSCALE_BIN)"

case "${1:-up}" in
  up) cmd_up ;;
  status) cmd_status ;;
  off) cmd_off ;;
  url) cmd_url; echo ;;
  *)
    echo "usage: $(basename "$0") [up|status|off|url]" >&2
    exit 1
    ;;
esac
