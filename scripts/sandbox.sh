#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

CONFIG_PATH="${DUDU_CONFIG:-}"
EXPLICIT_CONFIG=0
if [[ -n "$CONFIG_PATH" ]]; then
  EXPLICIT_CONFIG=1
fi

ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    -c|--config)
      if [[ $# -lt 2 ]]; then
        echo "Error: missing path after $1" >&2
        exit 1
      fi
      CONFIG_PATH="$2"
      EXPLICIT_CONFIG=1
      shift 2
      ;;
    --config=*)
      CONFIG_PATH="${1#--config=}"
      if [[ -z "$CONFIG_PATH" ]]; then
        echo "Error: missing path after --config=" >&2
        exit 1
      fi
      EXPLICIT_CONFIG=1
      shift
      ;;
    *)
      ARGS+=("$1")
      shift
      ;;
  esac
done

if [[ "$EXPLICIT_CONFIG" -eq 0 && -f "${ROOT_DIR}/dudu.config.json" ]]; then
  CONFIG_PATH="${ROOT_DIR}/dudu.config.json"
fi

load_sandbox_config() {
  local cfg_output
  cfg_output="$(node - "$CONFIG_PATH" "$EXPLICIT_CONFIG" <<'NODE'
const fs = require('node:fs');
const cfgPath = process.argv[2];
const explicit = process.argv[3] === '1';

let sandbox = {};
if (cfgPath) {
  if (!fs.existsSync(cfgPath)) {
    if (explicit) {
      console.error(`Error: config file not found: ${cfgPath}`);
      process.exit(1);
    }
  } else {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.error(`Error: config file must be a JSON object: ${cfgPath}`);
      process.exit(1);
    }
    if (parsed.sandbox && typeof parsed.sandbox === 'object') {
      sandbox = parsed.sandbox;
    }
  }
}

const resources = sandbox.resources && typeof sandbox.resources === 'object' ? sandbox.resources : {};
const proxyRes = resources.proxy && typeof resources.proxy === 'object' ? resources.proxy : {};
const captureRes = resources.capture && typeof resources.capture === 'object' ? resources.capture : {};
const builderRes = resources.builder && typeof resources.builder === 'object' ? resources.builder : {};

const str = (v, fb) => (typeof v === 'string' && v.trim() ? v.trim() : fb);
const num = (v, fb) =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? String(Math.floor(v)) : String(fb);
const boolFlag = (v, fb) => (typeof v === 'boolean' ? (v ? '1' : '0') : fb ? '1' : '0');
const sh = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

const values = {
  PROXY_IMAGE: str(sandbox.proxyImage, 'dudu-proxy:local'),
  CAPTURE_IMAGE: str(sandbox.captureImage, 'dudu-capture:local'),
  PROXY_NAME: str(sandbox.proxyName, 'dudu-proxy'),
  CAPTURE_NAME: str(sandbox.captureName, 'dudu-capture'),
  EXTERNAL_NETWORK: str(sandbox.externalNetwork, 'default'),
  INTERNAL_NETWORK: str(sandbox.internalNetwork, 'dudu-internal'),
  INTERNAL_SUBNET: str(sandbox.internalSubnet, '172.30.99.0/24'),
  INTERNAL_PREFIX: str(sandbox.internalPrefix, '172.30.99.'),
  SANDBOX_PORT: num(sandbox.port, 18990),
  INTERNAL_TOKEN: str(sandbox.token, 'dudu-local-dev-token'),
  APT_MIRROR: str(sandbox.aptMirror, 'http://mirrors.tuna.tsinghua.edu.cn'),
  NPM_REGISTRY: str(sandbox.npmRegistry, 'https://registry.npmmirror.com'),
  PROXY_CPUS: num(proxyRes.cpus, 1),
  PROXY_MEMORY: str(proxyRes.memory, '256M'),
  PROXY_NPROC: num(proxyRes.nproc, 64),
  CAPTURE_CPUS: num(captureRes.cpus, 2),
  CAPTURE_MEMORY: str(captureRes.memory, '1024M'),
  CAPTURE_SHM_SIZE: str(captureRes.shmSize, '256M'),
  CAPTURE_TMPFS_SIZE: str(captureRes.tmpfsSize, '256m'),
  CAPTURE_NPROC: num(captureRes.nproc, 256),
  BUILDER_CPUS: num(builderRes.cpus, 2),
  BUILDER_MEMORY: str(builderRes.memory, '2048M'),
  BUILDER_STOP_AFTER_BUILD: boolFlag(builderRes.stopAfterBuild, true),
};

for (const [k, v] of Object.entries(values)) {
  console.log(`${k}=${sh(v)}`);
}
NODE
  )"
  eval "$cfg_output"
}

usage() {
  cat <<'EOF'
Usage: scripts/sandbox.sh [--config <path>] <command> [options]

Commands:
  build                 Build dudu-proxy:local and dudu-capture:local with Apple container
  up [--no-build]       Create dudu-internal (--internal), start proxy & capture, wire upstream
  down [--prune-net]    Stop and delete dudu-capture and dudu-proxy (and stop BuildKit builder)
  restart               Restart containers without rebuilding images
  status                Show containers, resource usage, builder status, and live /health
  logs [proxy|capture]  Show logs for dudu-proxy or dudu-capture (default: capture)
  verify                Run live isolation, privilege, SSRF, and health probes inside dudu-capture

Config:
  -c, --config <path>   Path to JSON config file (default: ./dudu.config.json or $DUDU_CONFIG)
EOF
}

require_container_cli() {
  if ! command -v container >/dev/null 2>&1; then
    echo "Error: Apple 'container' CLI not found in PATH." >&2
    echo "Install on macOS 26+ (Apple Silicon):" >&2
    echo "  brew install container" >&2
    echo "  container system kernel set --recommended" >&2
    echo "  container system start" >&2
    exit 1
  fi
  if ! container list --quiet >/dev/null 2>&1; then
    echo "Error: Apple container apiserver is not reachable." >&2
    echo "Start it with:" >&2
    echo "  container system start --enable-kernel-install" >&2
    exit 1
  fi
}

image_exists() {
  local tag="$1"
  container image list --quiet 2>/dev/null | grep -Fxq "$tag"
}

remove_container_if_exists() {
  local name="$1"
  if container inspect "$name" >/dev/null 2>&1; then
    container stop --time 3 "$name" >/dev/null 2>&1 || true
    container delete --force "$name" >/dev/null 2>&1 || true
  fi
}

extract_network_ip() {
  local container_name="$1"
  local target_net="$2"
  local raw
  raw="$(container inspect "$container_name")"
  node -e '
    const data = JSON.parse(process.argv[1]);
    const targetNet = process.argv[2];
    const item = Array.isArray(data) ? data[0] : data;
    const nets = item?.status?.networks || item?.networks || [];
    const match = nets.find((n) => n.network === targetNet);
    const cidr = match?.ipv4Address || match?.address || "";
    const ip = String(cidr).split("/")[0].trim();
    if (!ip) process.exit(1);
    process.stdout.write(ip);
  ' "$raw" "$target_net"
}

wait_for_network_ip() {
  local container_name="$1"
  local target_net="$2"
  local ip=""
  for _ in $(seq 1 40); do
    if ip="$(extract_network_ip "$container_name" "$target_net" 2>/dev/null)" && [[ -n "$ip" ]]; then
      printf '%s\n' "$ip"
      return 0
    fi
    sleep 0.25
  done
  echo "Error: timed out reading IPv4 for ${container_name} on network ${target_net}" >&2
  return 1
}

ensure_internal_network() {
  if ! container network inspect "$INTERNAL_NETWORK" >/dev/null 2>&1; then
    echo "[sandbox] creating internal network ${INTERNAL_NETWORK} (${INTERNAL_SUBNET})"
    container network create \
      --internal \
      --subnet "$INTERNAL_SUBNET" \
      --label "app=dudu" \
      "$INTERNAL_NETWORK" >/dev/null
  fi
}

ensure_builder_started() {
  echo "[sandbox] ensuring BuildKit builder (cpus=${BUILDER_CPUS}, memory=${BUILDER_MEMORY})..."
  container builder start \
    --cpus "$BUILDER_CPUS" \
    --memory "$BUILDER_MEMORY" >/dev/null 2>&1 || true
}

stop_builder_if_configured() {
  if [[ "$BUILDER_STOP_AFTER_BUILD" -eq 1 ]]; then
    echo "[sandbox] stopping BuildKit builder VM to reclaim memory..."
    container builder stop >/dev/null 2>&1 || true
  fi
}

cmd_build() {
  require_container_cli
  ensure_builder_started

  local build_status=0
  echo "[sandbox] building ${PROXY_IMAGE}..."
  container build \
    --platform linux/arm64 \
    -t "$PROXY_IMAGE" \
    "${ROOT_DIR}/sandbox/proxy" || build_status=$?

  if [[ "$build_status" -eq 0 ]]; then
    echo "[sandbox] building ${CAPTURE_IMAGE}..."
    container build \
      --platform linux/arm64 \
      --build-arg "APT_MIRROR=${APT_MIRROR}" \
      --build-arg "NPM_REGISTRY=${NPM_REGISTRY}" \
      -t "$CAPTURE_IMAGE" \
      "${ROOT_DIR}/sandbox/capture" || build_status=$?
  fi

  stop_builder_if_configured
  return "$build_status"
}

cmd_up() {
  require_container_cli
  local skip_build=0
  for arg in "$@"; do
    case "$arg" in
      --no-build) skip_build=1 ;;
      *) echo "Unknown option for up: $arg" >&2; exit 1 ;;
    esac
  done

  if [[ "$skip_build" -eq 0 ]]; then
    cmd_build
  else
    if ! image_exists "$PROXY_IMAGE" || ! image_exists "$CAPTURE_IMAGE"; then
      echo "[sandbox] local images missing; running build..."
      cmd_build
    fi
  fi

  ensure_internal_network

  remove_container_if_exists "$CAPTURE_NAME"
  remove_container_if_exists "$PROXY_NAME"

  echo "[sandbox] starting ${PROXY_NAME} (cpus=${PROXY_CPUS}, memory=${PROXY_MEMORY}, dual-homed: ${EXTERNAL_NETWORK} + ${INTERNAL_NETWORK})"
  # EXTERNAL_NETWORK must be listed first so -p publishes on its interface
  container run \
    --detach \
    --name "$PROXY_NAME" \
    --label "app=dudu" \
    --label "role=proxy" \
    --read-only \
    --cap-drop ALL \
    --user 1000:1000 \
    --cpus "$PROXY_CPUS" \
    --memory "$PROXY_MEMORY" \
    --ulimit "nproc=${PROXY_NPROC}:${PROXY_NPROC}" \
    --network "$EXTERNAL_NETWORK" \
    --network "$INTERNAL_NETWORK" \
    -p "127.0.0.1:${SANDBOX_PORT}:18990" \
    -e "DUDU_INTERNAL_TOKEN=${INTERNAL_TOKEN}" \
    -e "INT_SUBNET_PREFIX=${INTERNAL_PREFIX}" \
    -e "PROXY_PORT=3128" \
    -e "CTRL_PORT=18990" \
    -e "CAP_PORT=8999" \
    "$PROXY_IMAGE" >/dev/null

  local proxy_int_ip
  proxy_int_ip="$(wait_for_network_ip "$PROXY_NAME" "$INTERNAL_NETWORK")"
  echo "[sandbox] ${PROXY_NAME} internal IP: ${proxy_int_ip}"

  echo "[sandbox] starting ${CAPTURE_NAME} (cpus=${CAPTURE_CPUS}, memory=${CAPTURE_MEMORY}, shm=${CAPTURE_SHM_SIZE}, tmpfs=${CAPTURE_TMPFS_SIZE}, isolated: ${INTERNAL_NETWORK})"
  container run \
    --detach \
    --name "$CAPTURE_NAME" \
    --label "app=dudu" \
    --label "role=capture" \
    --init \
    --read-only \
    --cap-drop ALL \
    --cap-add NET_ADMIN \
    --cap-add SETUID \
    --cap-add SETGID \
    --cap-add SETPCAP \
    --tmpfs "/tmp:rw,nosuid,nodev,size=${CAPTURE_TMPFS_SIZE}" \
    --shm-size "$CAPTURE_SHM_SIZE" \
    --cpus "$CAPTURE_CPUS" \
    --memory "$CAPTURE_MEMORY" \
    --ulimit "nproc=${CAPTURE_NPROC}:${CAPTURE_NPROC}" \
    --network "$INTERNAL_NETWORK" \
    --no-dns \
    -e "DUDU_INTERNAL_TOKEN=${INTERNAL_TOKEN}" \
    -e "PROXY_URL=http://${proxy_int_ip}:3128" \
    -e "CAP_PORT=8999" \
    "$CAPTURE_IMAGE" >/dev/null

  local cap_int_ip
  cap_int_ip="$(wait_for_network_ip "$CAPTURE_NAME" "$INTERNAL_NETWORK")"
  echo "[sandbox] ${CAPTURE_NAME} internal IP: ${cap_int_ip}"

  echo "[sandbox] waiting for control bridge on 127.0.0.1:${SANDBOX_PORT}..."
  local ready=0
  for _ in $(seq 1 40); do
    if curl -fsS -H "X-Dudu-Token: ${INTERNAL_TOKEN}" "http://127.0.0.1:${SANDBOX_PORT}/_control/status" >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 0.25
  done
  if [[ "$ready" -ne 1 ]]; then
    echo "Error: control bridge did not become ready. Logs:" >&2
    container logs -n 40 "$PROXY_NAME" >&2 || true
    exit 1
  fi

  curl -fsS -X POST \
    -H "X-Dudu-Token: ${INTERNAL_TOKEN}" \
    -H "Content-Type: application/json" \
    -d "{\"host\":\"${cap_int_ip}\",\"port\":8999}" \
    "http://127.0.0.1:${SANDBOX_PORT}/_control/upstream" >/dev/null

  echo "[sandbox] waiting for capture /health..."
  local health=""
  for _ in $(seq 1 60); do
    if health="$(curl -fsS -H "X-Dudu-Token: ${INTERNAL_TOKEN}" "http://127.0.0.1:${SANDBOX_PORT}/health" 2>/dev/null)"; then
      echo "[sandbox] ready: ${health}"
      return 0
    fi
    sleep 0.5
  done

  echo "Error: capture container failed health check. Logs:" >&2
  container logs -n 40 "$CAPTURE_NAME" >&2 || true
  exit 1
}

cmd_down() {
  require_container_cli
  local prune_net=0
  for arg in "$@"; do
    case "$arg" in
      --prune-net|--prune-network) prune_net=1 ;;
      *) echo "Unknown option for down: $arg" >&2; exit 1 ;;
    esac
  done

  echo "[sandbox] stopping and removing ${CAPTURE_NAME}, ${PROXY_NAME}, and BuildKit builder..."
  remove_container_if_exists "$CAPTURE_NAME"
  remove_container_if_exists "$PROXY_NAME"
  container builder stop >/dev/null 2>&1 || true

  if [[ "$prune_net" -eq 1 ]]; then
    if container network inspect "$INTERNAL_NETWORK" >/dev/null 2>&1; then
      echo "[sandbox] deleting network ${INTERNAL_NETWORK}"
      container network delete "$INTERNAL_NETWORK" >/dev/null || true
    fi
  fi
}

cmd_status() {
  require_container_cli
  echo "== Containers =="
  container list --all | grep -E "^ID|${PROXY_NAME}|${CAPTURE_NAME}" || true
  echo ""
  echo "== Resource Usage =="
  container stats --no-stream "$PROXY_NAME" "$CAPTURE_NAME" 2>/dev/null || echo "(unavailable)"
  echo ""
  echo "== Builder =="
  container builder status 2>/dev/null || echo "(stopped)"
  echo ""
  echo "== Network (${INTERNAL_NETWORK}) =="
  container network inspect "$INTERNAL_NETWORK" 2>/dev/null || echo "(not created)"
  echo ""
  echo "== Control Bridge /health =="
  curl -sS -H "X-Dudu-Token: ${INTERNAL_TOKEN}" "http://127.0.0.1:${SANDBOX_PORT}/health" || echo "(unreachable)"
  echo ""
}

cmd_logs() {
  require_container_cli
  local target="${1:-capture}"
  shift || true
  case "$target" in
    proxy) container logs "$@" "$PROXY_NAME" ;;
    capture) container logs "$@" "$CAPTURE_NAME" ;;
    *) echo "Usage: scripts/sandbox.sh logs [proxy|capture] [container logs flags...]" >&2; exit 1 ;;
  esac
}

cmd_verify() {
  require_container_cli
  echo "[verify] 1/5 checking /health via control bridge..."
  local health
  health="$(curl -fsS -H "X-Dudu-Token: ${INTERNAL_TOKEN}" "http://127.0.0.1:${SANDBOX_PORT}/health")"
  echo "  OK: ${health}"

  echo "[verify] 2/5 checking container inspect hardening..."
  local cap_inspect
  cap_inspect="$(container inspect "$CAPTURE_NAME")"
  node -e '
    const arr = JSON.parse(process.argv[1]);
    const c = Array.isArray(arr) ? arr[0] : arr;
    const cfg = c?.configuration || {};
    const ro = Boolean(cfg.readOnly);
    const mounts = cfg.mounts || [];
    const hostBind = mounts.filter((m) => m.type && m.type.virtiofs);
    if (!ro) {
      console.error("FAIL: dudu-capture is not readOnly");
      process.exit(1);
    }
    if (hostBind.length > 0) {
      console.error("FAIL: unexpected host bind mounts:", JSON.stringify(hostBind));
      process.exit(1);
    }
    console.log("  OK: readOnly=true, hostBindMounts=0");
  ' "$cap_inspect"

  echo "[verify] 3/5 checking live process privilege drop (UID 1000, zero caps, NoNewPrivs=1)..."
  container exec --user 1000:1000 "$CAPTURE_NAME" node -e '
    import("node:fs").then((fs) => {
      const pids = fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p));
      let checked = 0;
      for (const pid of pids) {
        if (pid === "1" || Number(pid) === process.pid) continue;
        let cmdline = "";
        let status = "";
        try {
          cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
          status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
        } catch { continue; }
        if (!cmdline.includes("server.mjs") && !cmdline.includes("chromium")) continue;
        const get = (k) => (status.match(new RegExp(`^${k}:\\s+(.+)$`, "m")) || [])[1]?.trim() || "";
        const uid = get("Uid");
        const capEff = get("CapEff");
        const capPrm = get("CapPrm");
        const capBnd = get("CapBnd");
        const nnp = get("NoNewPrivs");
        if (!uid.startsWith("1000\t1000")) {
          console.error(`FAIL: pid ${pid} not running as UID 1000: ${uid}`);
          process.exit(1);
        }
        if (capEff !== "0000000000000000" || capPrm !== "0000000000000000" || capBnd !== "0000000000000000") {
          console.error(`FAIL: pid ${pid} retains capabilities: eff=${capEff} prm=${capPrm} bnd=${capBnd}`);
          process.exit(1);
        }
        if (nnp !== "1") {
          console.error(`FAIL: pid ${pid} does not have NoNewPrivs=1 (got ${nnp})`);
          process.exit(1);
        }
        checked++;
      }
      if (checked === 0) {
        console.error("FAIL: could not locate running server.mjs / chromium processes");
        process.exit(1);
      }
      console.log(`  OK: verified ${checked} live server/chromium processes (UID=1000, CapEff/Prm/Bnd=0, NoNewPrivs=1)`);
    });
  '

  echo "[verify] 4/5 probing direct network, gateway & DNS isolation inside ${CAPTURE_NAME}..."
  container exec --user 1000:1000 "$CAPTURE_NAME" node -e '
    import("node:net").then(async ({ default: net }) => {
      const dns = await import("node:dns/promises");
      const tryConnect = (host, port, timeoutMs = 2500) =>
        new Promise((resolve) => {
          const s = net.connect({ host, port });
          let done = false;
          const finish = (ok, reason) => {
            if (done) return;
            done = true;
            s.destroy();
            resolve({ ok, reason });
          };
          s.setTimeout(timeoutMs, () => finish(false, "timeout"));
          s.once("connect", () => finish(true, "connected"));
          s.once("error", (e) => finish(false, e.code || e.message));
        });

      const directInternet = await tryConnect("1.1.1.1", 443);
      if (directInternet.ok) {
        console.error("FAIL: direct TCP to 1.1.1.1:443 succeeded! Check apple/container Issue #2062.");
        process.exit(1);
      }
      console.log("  OK: direct TCP to 1.1.1.1:443 blocked (" + directInternet.reason + ")");

      let dnsBlocked = false;
      try {
        await dns.lookup("example.com");
      } catch (e) {
        dnsBlocked = true;
        console.log("  OK: direct DNS lookup blocked (" + (e.code || e.message) + ")");
      }
      if (!dnsBlocked) {
        console.error("FAIL: direct DNS resolution succeeded inside dudu-capture!");
        process.exit(1);
      }

      const gwIp = (process.env.PROXY_URL || "").match(/http:\/\/(\d+\.\d+\.\d+)\.\d+/)?.[1] + ".1";
      if (gwIp && !gwIp.startsWith("undefined")) {
        const hostProbe = await tryConnect(gwIp, 8787, 1500);
        if (hostProbe.ok) {
          console.error("FAIL: host gateway " + gwIp + ":8787 reachable (apple/container Issue #1320).");
          process.exit(1);
        }
        console.log("  OK: host gateway " + gwIp + ":8787 blocked (" + hostProbe.reason + ")");
      }
    });
  '

  echo "[verify] 5/5 probing SSRF interception through dudu-proxy..."
  container exec --user 1000:1000 "$CAPTURE_NAME" node -e '
    import("node:http").then(({ default: http }) => {
      const proxy = new URL(process.env.PROXY_URL);
      const req = http.request({
        host: proxy.hostname,
        port: Number(proxy.port),
        method: "GET",
        path: "http://127.0.0.1:8999/health",
      }, (res) => {
        if (res.statusCode !== 403 || res.headers["x-dudu-proxy-error"] !== "SSRF_BLOCKED") {
          console.error("FAIL: expected 403 SSRF_BLOCKED, got", res.statusCode, res.headers);
          process.exit(1);
        }
        console.log("  OK: proxy blocked http://127.0.0.1:8999/health with 403 SSRF_BLOCKED");
      });
      req.on("error", (e) => {
        console.error("FAIL: proxy probe error:", e.message);
        process.exit(1);
      });
      req.end();
    });
  '

  echo "[verify] all Apple container sandbox checks passed."
}

main() {
  local cmd="${1:-}"
  shift || true
  case "$cmd" in
    -h|--help|"") usage; return 0 ;;
  esac

  load_sandbox_config

  case "$cmd" in
    build) cmd_build "$@" ;;
    up) cmd_up "$@" ;;
    down) cmd_down "$@" ;;
    restart) cmd_down && cmd_up --no-build ;;
    status) cmd_status "$@" ;;
    logs) cmd_logs "$@" ;;
    verify) cmd_verify "$@" ;;
    *) echo "Unknown command: $cmd" >&2; usage; exit 1 ;;
  esac
}

main "${ARGS[@]+"${ARGS[@]}"}"
