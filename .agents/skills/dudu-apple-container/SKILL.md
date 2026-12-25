---
name: dudu-apple-container
description: Build, launch, verify, and debug dudu's Apple container capture sandbox (dudu-proxy + dudu-capture + dudu-internal). Use whenever changing sandbox networking, Dockerfiles, scripts/sandbox.sh, SSRF proxy logic, or troubleshooting Chromium/isolation on macOS 26+ Apple Silicon.
---

# dudu Apple `container` Sandbox Guide

`dudu` runs its untrusted browser capture sandbox using **Apple `container`** (hardware-virtualized Linux microVMs on Apple Silicon, macOS 26+). Docker / Docker Compose is no longer used, while `sandbox/*/Dockerfile` remain the OCI image build specs consumed by `container build`.

## 1. Host Prerequisites (macOS 26+ / Apple Silicon)

```bash
brew install container
# Starts apiserver & downloads the recommended Kata Linux kernel non-interactively
container system start --enable-kernel-install
```

Verify readiness (note: `container system status` can return false negatives in non-login launchd domains on 1.7.1; `container list` hits `container-apiserver` directly):
```bash
container --version
container list --all
```

## 2. Sandbox Topology & Invariants

```text
Host (dudu core on 127.0.0.1:8787)
  │  HTTP + X-Dudu-Token -> 127.0.0.1:18990
  ▼
dudu-proxy (MicroVM, default 1 CPU / 256M, read-only, --cap-drop ALL, UID 1000)
  ├── NIC 1: default       (extAddr:18990 <- host -p 127.0.0.1:18990:18990; internet egress)
  └── NIC 2: dudu-internal (intAddr:3128  <- forward proxy, no MITM, SSRF CIDR + DoH pinning)
        │  172.30.99.0/24 (--internal host-only vmnet)
        ▼
dudu-capture (MicroVM, default 2 CPUs / 1024M, --init, --read-only, --no-dns, NO host mounts)
  ├── Boot (~5ms): /app/entrypoint.sh drops IPv4/IPv6 default routes & prohibits host gateway
  ├── Privilege drop: exec setpriv -> UID/GID 1000, CapEff/Prm/Inh/Bnd/Amb=0, NoNewPrivs=1
  └── NIC 1: dudu-internal (capAddr:8999  <- Chromium sandboxDisabled=false + Playwright/CDP + SingleFile)
```

### Pinned Resource Controls (`sandbox.resources` in `dudu.config.json`)
- `proxy`: `cpus` (`1`), `memory` (`"256M"`, Apple `container` minimum is 200 MiB), `nproc` (`64`).
- `capture`: `cpus` (`2`), `memory` (`"1024M"`), `shmSize` (`"256M"`), `tmpfsSize` (`"256m"`), `nproc` (`256`).
- `builder`: `cpus` (`2`), `memory` (`"2048M"`), `stopAfterBuild` (`true`) — `scripts/sandbox.sh` starts BuildKit with these bounds and automatically runs `container builder stop` after `build` (and on `down`) so the BuildKit VM uses 0 MB at runtime.

### Non-Negotiable Rules
1. **Network attachment order on `dudu-proxy`**: Always pass `--network default` BEFORE `--network dudu-internal`. In `apple/container`, `-p` publishes on the **first** attached network's interface.
2. **Minimum VM memory**: Apple `container` enforces a **200 MiB minimum** per VM; keep `sandbox.resources.proxy.memory` at `>= 256M`.
3. **Never use `--publish-socket` for capture traffic**: `apple/container` Issue #2575 wedges guest VMs on 64 KiB bidirectional socket payloads; HTML snapshots can be 10–30 MB.
4. **Keep `/app/entrypoint.sh` route lockdown intact**: Confirmed empirically on `apple/container` 1.7.1 that `--internal` still installs a default gateway (`0.0.0.0/0 -> 172.30.99.1`, Issue #2062) allowing direct TCP to `1.1.1.1:443`. `sandbox/capture/entrypoint.sh` removes IPv4/IPv6 default routes, adds `prohibit <gw>/32` (also mitigating Issue #1320), asserts no default route remains, and permanently drops all caps + UID `1000` + `NoNewPrivs=1` via `setpriv` before starting Node.js/Chromium.
5. **Zero host mounts on `dudu-capture`**: Never mount `<data_root>` or any host path (`-v`/`--mount`) into `dudu-capture`. Only writable paths are `--tmpfs /tmp:rw,nosuid,nodev,size=<tmpfsSize>` and `--shm-size <shmSize>`.
6. **Dynamic upstream wiring**: `scripts/sandbox.sh up` inspects `status.networks[]` (falling back to legacy `networks[]`) from `container inspect` and calls `POST http://127.0.0.1:18990/_control/upstream` with `X-Dudu-Token`. `sandbox/proxy/server.mjs` rejects any upstream IP outside `INT_SUBNET_PREFIX` (`172.30.99.`) or equal to its own `intAddr`.

## 3. Standard Lifecycle Commands

All sandbox settings (token, port, mirrors, VM resources) are read from `dudu.config.json` (override with `-c / --config <path>` or `DUDU_CONFIG`):

```bash
# Build images (auto-stops BuildKit VM after build), start both microVMs, wire upstream, wait for /health
npm run sandbox:up

# Restart without rebuilding images
./scripts/sandbox.sh restart

# Inspect status, live resource usage, builder status, network, and live /health
npm run sandbox:status

# Tail logs
./scripts/sandbox.sh logs capture -f
./scripts/sandbox.sh logs proxy -f

# Stop and remove containers + stop BuildKit builder VM (add --prune-net to delete dudu-internal)
./scripts/sandbox.sh down
```

## 4. Mandatory Isolation Verification (`npm run sandbox:verify`)

Whenever upgrading `apple/container`, changing the Linux kernel, or editing `scripts/sandbox.sh`, `sandbox/capture/entrypoint.sh`, or `sandbox/proxy/server.mjs`, run:

```bash
npm run sandbox:verify
```

This runs five live probes:
1. Control bridge `/health` end-to-end (`dudu-proxy` -> `dudu-capture`).
2. `container inspect dudu-capture`: asserts `readOnly=true` and `0` virtiofs host bind mounts.
3. Live `/proc/<pid>/status` inspection of all running `server.mjs` and `chromium` processes: asserts UID `1000`, `CapEff/CapPrm/CapBnd = 0000000000000000`, and `NoNewPrivs = 1`.
4. Direct egress, DNS, and gateway probe inside `dudu-capture` (as UID `1000`):
   - `1.1.1.1:443` MUST fail (`ENETUNREACH`).
   - `dns.lookup("example.com")` MUST fail (`EAI_AGAIN`).
   - Host gateway `<subnet>.1:8787` MUST fail (`EACCES`).
5. Proxy SSRF probe inside `dudu-capture`: HTTP proxy request to `http://127.0.0.1:8999/health` MUST return `403` with `X-Dudu-Proxy-Error: SSRF_BLOCKED`.

## 5. Troubleshooting Guide

- **`container build` fails with `write /var/lib/buildkit/runc-overlayfs/metadata_v2.db: read-only file system`**:
  - Recycle the BuildKit builder VM:
    ```bash
    container builder stop && container builder delete
    container builder start --cpus 2 --memory 2048M
    ```
- **Build slow or failing on `apt-get` / `npm`**: Configure `sandbox.aptMirror` (must use `http://` before `ca-certificates` is installed in `node:24-bookworm-slim`, e.g. `http://mirrors.tuna.tsinghua.edu.cn`) and `sandbox.npmRegistry` in `dudu.config.json`.
- **Chromium fails to start or crashes on large pages**:
  - Check `/health` for `sandboxDisabled` (should be `false`) and `zombies` (should be `0`).
  - Check live memory with `npm run sandbox:status` (or `container stats --no-stream dudu-proxy dudu-capture`; baseline ~129 MiB proxy, ~660 MiB capture during captures).
  - If `1024M` / `256M` shm is tight on very heavy pages, raise `sandbox.resources.capture.memory` (e.g. `"1536M"`) and `shmSize` in `dudu.config.json` rather than disabling Chromium's sandbox.
- **WeChat (`mp.weixin.qq.com`) slow or timing out under macOS TUN Fake-IP proxy**:
  - `sandbox/proxy/server.mjs` detects `198.18.0.0/15` / `fc00::/7` Fake-IP DNS results and automatically resolves real IPs via DoH (`223.5.5.5` prioritized for CN domains, `1.1.1.1` for international) with in-flight coalescing.
  - Inspect `./scripts/sandbox.sh logs proxy` to verify DoH resolution and confirm no `DNS_FAILED` errors.
- **Unattended Mac mini reboot (`launchd`)**:
  - Ensure `container system start --enable-kernel-install` (or `brew services start container`) runs at boot, then invoke `./scripts/sandbox.sh up --no-build` before starting `node dist/cli.js serve`. Because `dudu` core's startup recovery calls `POST /reset` on the sandbox and marks in-flight jobs `interrupted`, restart ordering is safe.
  - `scripts/launchd.sh install` automates this: `~/Library/LaunchAgents/ci.dudu.service.plist` runs `scripts/boot.sh` in the user's Aqua session (`KeepAlive{SuccessfulExit:false}`, `ThrottleInterval 30`), which does apiserver -> preflight -> `sandbox.sh up --no-build` (3 attempts) -> `exec node dist/cli.js serve`. Logs: `logs/boot.log`, `logs/launchd.{out,err}.log`.
  - **TCC traps launchd jobs on iCloud paths**: if `dataRoot` is inside `~/Library/Mobile Documents`, an agent-spawned `node ... readdirSync()` **hangs forever** (no `EPERM`, no prompt) because iCloud Drive needs Full Disk Access; `/bin/ls` merely returns `Operation not permitted`, and root (`sudo`) is unaffected. `scripts/boot.sh` bounds the preflight to 10s and prints the fix.
  - **Grant FDA narrowly, not to `/bin/bash`**: launchd's `ProgramArguments[0]` is the job's *responsible process* and TCC authority is inherited downward, so granting bash would hand Full Disk Access to every bash-rooted launchd job. Instead the plist runs `native/dudu-boot.c` -> `.bin/dudu-boot` (fork, stay resident, forward signals, mirror exit status — it must **not** `exec`, or the TCC identity reverts to bash). Grant FDA to `.bin/dudu-boot` only, then `./scripts/launchd.sh restart`.
  - **Code signature stability matters for TCC**: ad-hoc signatures produce a `cdhash`-based designated requirement, so every rebuild breaks the FDA entry. `scripts/sign-helper.sh` creates a self-signed code-signing cert (dedicated keychain under `~/Library/Application Support/dudu/signing/`, `openssl pkcs12 -export -legacy` because Security.framework rejects OpenSSL 3 PKCS#12 MACs) and `.bin/dudu-boot`'s DR becomes `identifier "ci.dudu.boot" and certificate leaf = H"..."` — verified identical across rebuilds, and no system trust change is required.
  - Verify the chain without rebooting: `./scripts/launchd.sh restart && ./scripts/launchd.sh status && npm run sandbox:verify`.
  - Rebuilding the helper: `./scripts/launchd.sh install` recompiles and re-signs automatically (`./scripts/sign-helper.sh show` prints the current DR to confirm it did not change).
