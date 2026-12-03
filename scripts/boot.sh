#!/usr/bin/env bash
# Boot orchestrator for dudu: apiserver -> capture sandbox -> core service.
# Used by the launchd agent (see scripts/launchd.sh) and safe to run by hand.
#
# Ordering matters: the core service calls POST /reset on the sandbox during startup
# recovery, so the sandbox must be healthy before `serve` starts.
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="${ROOT_DIR}/logs"
LOG_FILE="${LOG_DIR}/boot.log"
mkdir -p "$LOG_DIR"

# launchd gives a minimal PATH; node is nvm-managed on this host, so the agent passes
# DUDU_NODE_BIN_DIR through EnvironmentVariables (see scripts/launchd.sh install).
# When unset (manual run), keep the caller's PATH and just append the system dirs.
if [[ -n "${DUDU_NODE_BIN_DIR:-}" ]]; then
  export PATH="${DUDU_NODE_BIN_DIR}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
else
  export PATH="${PATH}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
fi

SANDBOX_ATTEMPTS="${DUDU_SANDBOX_ATTEMPTS:-3}"
SANDBOX_RETRY_SLEEP="${DUDU_SANDBOX_RETRY_SLEEP:-15}"

log() {
  local line
  line="$(printf '[boot %s] %s' "$(date '+%Y-%m-%d %H:%M:%S')" "$*")"
  printf '%s\n' "$line"
  printf '%s\n' "$line" >> "$LOG_FILE"
}

die() {
  log "FATAL: $*"
  exit 1
}

apiserver_ready() {
  container list --quiet >/dev/null 2>&1
}

ensure_apiserver() {
  command -v container >/dev/null 2>&1 || die "container CLI not found in PATH"
  if apiserver_ready; then
    log "container apiserver already reachable"
    return 0
  fi
  log "starting container apiserver (kernel install enabled)..."
  local i
  for i in $(seq 1 10); do
    container system start --enable-kernel-install >/dev/null 2>&1 || true
    if apiserver_ready; then
      log "container apiserver ready (attempt $i)"
      return 0
    fi
    sleep 3
  done
  die "container apiserver did not become reachable"
}

ensure_sandbox() {
  local attempt
  for attempt in $(seq 1 "$SANDBOX_ATTEMPTS"); do
    log "bringing up capture sandbox (attempt ${attempt}/${SANDBOX_ATTEMPTS}, --no-build)..."
    if "$ROOT_DIR/scripts/sandbox.sh" up --no-build; then
      log "capture sandbox ready"
      return 0
    fi
    if [[ "$attempt" -lt "$SANDBOX_ATTEMPTS" ]]; then
      log "sandbox bring-up failed; retrying in ${SANDBOX_RETRY_SLEEP}s"
      sleep "$SANDBOX_RETRY_SLEEP"
    fi
  done
  # Fail fast so launchd restarts the whole chain instead of serving without a sandbox.
  die "capture sandbox failed after ${SANDBOX_ATTEMPTS} attempts"
}

command -v node >/dev/null 2>&1 || die "node not found in PATH (set DUDU_NODE_BIN_DIR)"
log "node=$(command -v node) ($(node -v))"

# ---------------------------------------------------------------------------
# Preflight: launchd jobs must be authorized for macOS "protected" locations.
# `~/Library/Mobile Documents` (iCloud Drive) is TCC-gated: without Full Disk
# Access the readdir below either fails with EPERM or *blocks forever* inside
# the FileProvider, which would otherwise hang the service silently.
# ---------------------------------------------------------------------------
read_config_roots() {
  local cfg="${DUDU_CONFIG:-${ROOT_DIR}/dudu.config.json}"
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const cfgPath = path.resolve(process.argv[1]);
    let dataRoot = path.join(process.cwd(), "data");
    let stateRoot = "";
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const base = path.dirname(cfgPath);
      if (typeof cfg.dataRoot === "string" && cfg.dataRoot.trim()) dataRoot = path.resolve(base, cfg.dataRoot);
      stateRoot = cfg.stateRoot ? path.resolve(base, cfg.stateRoot) : path.join(dataRoot, ".dudu");
    } catch {
      stateRoot = path.join(dataRoot, ".dudu");
    }
    process.stdout.write(`${dataRoot}\n${stateRoot}\n`);
  ' "$cfg"
}

probe_dir() {
  local dir="$1"
  local timeout_s="${2:-10}"
  PROBE_STATE="ok"
  [[ -n "$dir" ]] || return 0

  node -e 'require("node:fs").readdirSync(process.argv[1])' "$dir" >/dev/null 2>&1 &
  local pid=$!
  local ticks=0
  local max_ticks=$((timeout_s * 2))
  while kill -0 "$pid" 2>/dev/null; do
    if [[ "$ticks" -ge "$max_ticks" ]]; then
      kill -9 "$pid" 2>/dev/null
      wait "$pid" 2>/dev/null
      PROBE_STATE="hung for ${timeout_s}s"
      return 1
    fi
    sleep 0.5
    ticks=$((ticks + 1))
  done
  wait "$pid" 2>/dev/null
  local rc=$?
  if [[ "$rc" -ne 0 ]]; then
    PROBE_STATE="permission denied"
    return 1
  fi
  return 0
}

probe_roots() {
  local roots data_root state_root
  roots="$(read_config_roots)"
  data_root="$(printf '%s' "$roots" | sed -n '1p')"
  state_root="$(printf '%s' "$roots" | sed -n '2p')"

  local dir
  for dir in "$data_root" "$state_root"; do
    if ! probe_dir "$dir" 10; then
      log "preflight FAILED: cannot read ${dir} (${PROBE_STATE})"
      log "  macOS gates iCloud Drive (~/Library/Mobile Documents) behind TCC. Grant Full Disk Access to"
      log "  ${DUDU_AGENT_BINARY:-this agent executable} (System Settings -> Privacy & Security -> Full Disk Access),"
      log "  then this job self-heals on the next retry (or run: ./scripts/launchd.sh restart)."
      log "  Manual runs from Terminal work because your terminal already has that permission."
      exit 1
    fi
    log "preflight ok: ${dir} readable"
  done
}

probe_roots

ensure_apiserver
ensure_sandbox

# Best-effort tailnet exposure (tailnet-only HTTPS proxy in front of 127.0.0.1).
# Never fatal: a missing/stopped Tailscale must not keep the service down, and the
# listener stays loopback-only regardless.
ensure_tailnet() {
  if [[ "${DUDU_TAILNET_SERVE:-1}" == "0" ]]; then
    log "tailnet proxy disabled (DUDU_TAILNET_SERVE=0)"
    return 0
  fi
  if [[ ! -x "${ROOT_DIR}/scripts/tailnet.sh" ]]; then
    return 0
  fi
  if "${ROOT_DIR}/scripts/tailnet.sh" up; then
    log "tailnet proxy applied"
  else
    log "warning: tailnet proxy failed; service stays loopback-only"
  fi
}

ensure_tailnet

[[ -f "${ROOT_DIR}/dist/cli.js" ]] || die "dist/cli.js missing; run npm run build first"

log "starting dudu core service: node dist/cli.js serve"
cd "$ROOT_DIR" || die "cannot cd to $ROOT_DIR"
# exec so launchd supervises node directly (signals, KeepAlive, exit status).
exec node dist/cli.js serve
