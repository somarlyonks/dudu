#!/usr/bin/env bash
# Manage the dudu launchd LaunchAgent (auto-start after login/reboot).
#
#   ./scripts/launchd.sh install     # render plist, load agent, start service
#   ./scripts/launchd.sh uninstall   # unload agent, remove plist
#   ./scripts/launchd.sh restart     # kickstart (re-runs boot.sh: apiserver -> sandbox -> serve)
#   ./scripts/launchd.sh status      # agent state + service /status + sandbox health
#   ./scripts/launchd.sh logs        # tail boot.log + launchd logs
#
# The agent runs .bin/dudu-boot scripts/boot.sh, which starts container-apiserver,
# brings up the capture sandbox (--no-build) and finally execs `node dist/cli.js serve`.
# The helper is a tiny resident supervisor (native/dudu-boot.c) and is the only
# binary that needs Full Disk Access.
#
# macOS TCC: if `dataRoot` lives in iCloud Drive (~/Library/Mobile Documents),
# launchd jobs are denied access until Full Disk Access is granted to the
# responsible process. Grant it to .bin/dudu-boot ONLY, never to /bin/bash —
# bash is the responsible process for many other launchd jobs, so granting it
# would hand full disk access to all of them. Manual Terminal runs always work.
# The helper is signed with the self-signed identity from scripts/sign-helper.sh,
# whose designated requirement survives rebuilds (an ad-hoc cdhash does not).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="ci.dudu.service"
PLIST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
DOMAIN="gui/$(id -u)"
HELPER_SRC="${ROOT_DIR}/native/dudu-boot.c"
HELPER_BIN="${ROOT_DIR}/.bin/dudu-boot"

usage() {
  sed -n '/^# Manage the dudu/,/^set -euo/p' "${BASH_SOURCE[0]}" | grep '^#' | sed 's/^# \{0,1\}//'
}

# Build the tiny supervisor launchd runs. TCC attributes file access to the job's
# *responsible* process, so granting Full Disk Access to this helper (and not to
# /bin/bash) confines the grant to dudu's own job tree.
build_helper() {
  if [[ -x "$HELPER_BIN" && "$HELPER_BIN" -nt "$HELPER_SRC" ]]; then
    return 0
  fi
  command -v cc >/dev/null 2>&1 || {
    echo "Error: no C compiler (cc) available to build ${HELPER_BIN}" >&2
    exit 1
  }
  mkdir -p "${HELPER_BIN%/*}"
  cc -O2 -Wall -Wextra -o "$HELPER_BIN" "$HELPER_SRC"
  # Sign with the stable self-signed identity (scripts/sign-helper.sh) so that a
  # rebuild does not invalidate the Full Disk Access grant: a self-signed DR is
  # `identifier + certificate`, while an ad-hoc DR is the cdhash itself.
  "${ROOT_DIR}/scripts/sign-helper.sh" sign >/dev/null
  echo "Built helper: ${HELPER_BIN} ($("${ROOT_DIR}/scripts/sign-helper.sh" show | sed -n 's/^  DR: *//p'))"
}

node_bin_dir() {
  local node_bin
  node_bin="$(command -v node || true)"
  [[ -n "$node_bin" ]] || {
    echo "Error: node not found in PATH" >&2
    exit 1
  }
  dirname "$node_bin"
}

render_plist() {
  local node_dir="$1"
  local container_bin
  container_bin="$(command -v container || true)"
  [[ -n "$container_bin" ]] || {
    echo "Error: container CLI not found in PATH" >&2
    exit 1
  }
  local container_dir
  container_dir="$(dirname "$container_bin")"

  cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${HELPER_BIN}</string>
    <string>${ROOT_DIR}/scripts/boot.sh</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${ROOT_DIR}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${node_dir}:${container_dir}:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>DUDU_NODE_BIN_DIR</key>
    <string>${node_dir}</string>
    <key>DUDU_AGENT_BINARY</key>
    <string>${HELPER_BIN}</string>
    <key>HOME</key>
    <string>${HOME}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>StandardOutPath</key>
  <string>${ROOT_DIR}/logs/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>${ROOT_DIR}/logs/launchd.err.log</string>
</dict>
</plist>
PLIST_EOF

  plutil -lint "$PLIST" >/dev/null
}

cmd_install() {
  local node_dir
  node_dir="$(node_bin_dir)"
  mkdir -p "${ROOT_DIR}/logs"
  build_helper
  render_plist "$node_dir"

  # Stop any hand-started server so the agent can own port 8787.
  pkill -f "dist/cli.js serve" 2>/dev/null || true

  launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
  # bootout is asynchronous: an immediate bootstrap can fail with EIO while the old
  # job is still tearing down, so retry briefly.
  local attempt ok=0
  for attempt in 1 2 3 4 5; do
    if launchctl bootstrap "$DOMAIN" "$PLIST" 2>/dev/null; then
      ok=1
      break
    fi
    sleep 2
  done
  if [[ "$ok" -ne 1 ]]; then
    launchctl bootstrap "$DOMAIN" "$PLIST" || {
      echo "Error: launchctl bootstrap failed for ${PLIST}" >&2
      exit 1
    }
  fi
  launchctl enable "${DOMAIN}/${LABEL}"
  echo "Installed ${LABEL} -> ${PLIST}"
  echo "Agent runs: ${HELPER_BIN} ${ROOT_DIR}/scripts/boot.sh (node: ${node_dir}/node)"
  echo
  echo "Full Disk Access (only needed when dataRoot is on iCloud Drive):"
  echo "  System Settings -> Privacy & Security -> Full Disk Access -> + -> ${HELPER_BIN}"
  echo "  Remove /bin/bash from that list if it was added earlier."
}

cmd_uninstall() {
  launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
  rm -f "$PLIST"
  pkill -f "dist/cli.js serve" 2>/dev/null || true
  echo "Uninstalled ${LABEL}"
}

cmd_restart() {
  launchctl kickstart -k "${DOMAIN}/${LABEL}"
  echo "Kicked ${LABEL} (apiserver -> sandbox -> serve)"
}

cmd_status() {
  echo "== launchd =="
  launchctl print "${DOMAIN}/${LABEL}" 2>/dev/null | grep -E '^\s*(state|pid|last exit code|program) = ' || echo "agent not loaded"
  echo
  echo "== service =="
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const cfgPath = path.resolve(process.env.DUDU_CONFIG || "dudu.config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const host = cfg.server?.host || "127.0.0.1";
    const port = cfg.server?.port || 8787;
    console.log(`http://${host}:${port} ${cfg.server?.apiToken || ""}`);
  ' 2>/dev/null | { read -r url token && curl -s -H "Authorization: Bearer ${token}" "${url}/status"; echo; } || echo "core service unreachable"
  echo
  echo "== sandbox =="
  "$ROOT_DIR/scripts/sandbox.sh" status 2>/dev/null | tail -3 || echo "sandbox status unavailable"
}

cmd_logs() {
  tail -n 40 -F "${ROOT_DIR}/logs/boot.log" "${ROOT_DIR}/logs/launchd.err.log" 2>/dev/null
}

cmd="${1:-}"
case "$cmd" in
  install) cmd_install ;;
  uninstall) cmd_uninstall ;;
  restart) cmd_restart ;;
  status) cmd_status ;;
  logs) cmd_logs ;;
  *) usage; exit 1 ;;
esac
