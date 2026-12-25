# AGENTS.md — dudu

This repository implements **dudu**, a single-user, self-hosted webpage-to-single-file-HTML archival and reading pipeline for macOS (Apple Silicon / Mac mini).

**Product & external contract source of truth**: [ARCHITECTURE.md](./ARCHITECTURE.md).
Never implement anything listed in `ARCHITECTURE.md` §1 ("明确不做"), and never break the core invariants in §2.2.

---

## Architectural & Engineering Decisions

### 1. Host Core Runtime: Node.js 24 + TypeScript
- **Choice**: Native macOS Node.js 24 (`>=24.0.0`) + TypeScript (`src/` -> `dist/`), using Node 24's built-in `node:sqlite` (`DatabaseSync`, WAL mode) instead of native SQLite addons.
- **Why**: Unifies language/tooling with Playwright, `@mozilla/readability`, `single-file-cli`, and `jsdom`, while eliminating native SQLite compilation fragility.
- **Configuration**: Unified JSON config file (`dudu.config.json`, gitignored; template in [dudu.config.example.json](./dudu.config.example.json)) shared by [src/config.ts](./src/config.ts), [src/cli.ts](./src/cli.ts), and [scripts/sandbox.sh](./scripts/sandbox.sh). Override path with `-c` / `--config <path>` or `DUDU_CONFIG`. Relative `dataRoot` / `stateRoot` resolve relative to the config file directory. **Optional `stateRoot`** relocates the SQLite DB (`<stateRoot>/dudu.sqlite`) away from `dataRoot` — use it when `dataRoot` lives on iCloud/network storage so live WAL files never get synced (staging `tmp/` stays inside `dataRoot` because publish-time `rename` must not cross devices).
- **macOS `sharp` install quirk**: On macOS machines with Homebrew `vips` installed globally, `sharp@0.34.x` postinstall tries to compile from source and may fail. Use prebuilt ARM64 binaries:
  ```bash
  SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm install
  # or: npm install --ignore-scripts
  ```

### 2. Container Runtime: Apple `container` (Native macOS MicroVM — Verified on 1.7.1)
- **Choice**: Switched from Docker Compose (`compose.yaml` removed) to **Apple `container` CLI** (`apple/container` 1.7.1+, macOS 26+ on Apple Silicon), managed via [scripts/sandbox.sh](./scripts/sandbox.sh).
- **Why**: Hardware-virtualized microVM per container (`Virtualization.framework`), zero third-party Docker VM daemon required, native `arm64` Linux execution.
- **Dockerfiles are still required**: `sandbox/proxy/Dockerfile` and `sandbox/capture/Dockerfile` are standard OCI build specs consumed directly by `container build` (BuildKit).
- **Pinned Resources (`sandbox.resources` in `dudu.config.json`)**:
  - `proxy`: default `1` CPU, `256M` RAM (Apple `container` enforces a 200 MiB VM minimum), `nproc=64`.
  - `capture`: default `2` CPUs, `1024M` RAM, `shmSize=256M`, `tmpfsSize=256m`, `nproc=256`.
  - `builder`: default `2` CPUs, `2048M` RAM, `stopAfterBuild=true` — `scripts/sandbox.sh` automatically runs `container builder stop` after `build` and on `down` so the persistent BuildKit VM occupies 0 MB at runtime.
- **Topology (Dual-Homed Control Bridge + Route-Locked Isolated Capture VM)**:
  - `dudu-internal`: host-only isolated `vmnet` network created via `container network create --internal --subnet 172.30.99.0/24 dudu-internal`.
  - `dudu-proxy`: attached to `--network default --network dudu-internal` (**`default` MUST be listed first** so `-p 127.0.0.1:18990:18990` publishes on its external interface), `--read-only`, `--cap-drop ALL`, `--user 1000:1000`.
    - Forward proxy (`:3128`) binds **only** to the `dudu-internal` IPv4 interface (`172.30.99.*`).
    - Control bridge (`:18990`) binds **only** to the `default` interface and requires constant-time `X-Dudu-Token` auth.
  - `dudu-capture`: attached **exclusively** to `--network dudu-internal --no-dns`, with `--init`, `--read-only`, `--tmpfs /tmp:rw,nosuid,nodev,size=${CAPTURE_TMPFS_SIZE}`, `--shm-size ${CAPTURE_SHM_SIZE}`, and **never mounts `<data_root>`**.
- **Why NOT `--publish-socket` + `--network none`**: `apple/container` Issue #2575 documents guest VM hangs on 64 KiB bidirectional messages over `--publish-socket`. Multi-MB HTML snapshots travel over TCP via the dual-homed `dudu-proxy` control bridge.
- **Why dynamic `POST /_control/upstream` IP registration**: Custom `apple/container` networks do not resolve bare container hostnames without configuring `container system dns` (requiring root `/etc/resolver`). `scripts/sandbox.sh up` starts `dudu-proxy`, inspects its `dudu-internal` IP (`PROXY_INT_IP` from `status.networks[]`), starts `dudu-capture` with `PROXY_URL=http://${PROXY_INT_IP}:3128`, inspects `dudu-capture`'s internal IP (`CAP_INT_IP`), and registers it via authenticated `POST /_control/upstream` (strictly restricted to IPv4 literals inside `172.30.99.` and rejecting `intAddr`).
- **Empirically verified `apple/container` 1.7.1 quirks & permanent workarounds**:
  - **Issue #2062 & #1320 (CONFIRMED LIVE on 1.7.1)**: Even on `--internal`, `apple/container` 1.7.1 installs a default route (`0.0.0.0/0 -> 172.30.99.1`) allowing direct TCP egress to `1.1.1.1:443` and host `vmnet` gateway reachability.
    - **Fix ([sandbox/capture/entrypoint.sh](./sandbox/capture/entrypoint.sh))**: `dudu-capture` boots with only 4 bootstrap caps (`NET_ADMIN`, `SETUID`, `SETGID`, `SETPCAP`), runs `ip -4/-6 route del default` + `ip -4 route replace prohibit <gw>/32` (fail-closed if default route remains), then immediately `exec setpriv --reuid=1000 --regid=1000 --clear-groups --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs -- node /app/server.mjs`.
    - **Verified live**: `1.1.1.1:443` -> `ENETUNREACH`, host gateway `172.30.99.1` -> `EACCES`, DNS -> `EAI_AGAIN`, all 9 live node/chromium processes run as UID `1000` with zero caps (`CapEff/CapPrm/CapBnd=0`) and `NoNewPrivs=1` (also compensating for lack of `--security-opt no-new-privileges`), while Chromium still runs with `sandboxDisabled: false`!
  - **Minimum VM memory**: `apple/container` rejects `< 200 MiB` (`dudu-proxy` defaults to `256M`, live usage ~129 MiB; `dudu-capture` defaults to `1024M`, live usage ~660 MiB during captures).
  - **`container inspect` 1.7.1 schema**: Active network attachments live under `status.networks[].ipv4Address` (with fallback to `networks[].address`).
  - **`container system status` false negative**: In non-login `launchd` domains, `container system status` can exit 1 even when `container-apiserver` is healthy; `scripts/sandbox.sh` probes `container list --quiet` instead.
  - **Issue #2401**: `--pids-limit` is not yet implemented; we use `--ulimit nproc=${CAPTURE_NPROC}:${CAPTURE_NPROC}` (`${PROXY_NPROC}` for proxy).
  - **BuildKit VM overlayfs read-only hiccup**: If `container build` fails with `metadata_v2.db: read-only file system`, recreate the builder VM: `container builder stop && container builder delete && container builder start --cpus 2 --memory 2048M`.

### 3. No-MITM Forward Proxy & Fake-IP TUN SSRF Defense
- **Choice**: [sandbox/proxy/server.mjs](./sandbox/proxy/server.mjs) implements plain HTTP + HTTPS `CONNECT` tunneling with **no TLS termination / no MITM** (preserving native Chromium TLS/HTTP2 fingerprints and avoiding custom CA injection).
- **SSRF Blocklist**: Blocks all §7 ranges before dialing (`0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4`, `240.0.0.0/4`, plus IPv6 `::/128`, `::1`, `::ffff:0:0/96`, NAT64 `64:ff9b::/96`, `fc00::/7`, `fe80::/10`, `fec0::/10`, `ff00::/8`, `2001:db8::/32`) and pins the validated IP directly in `net.connect` / `http.request` (anti-DNS-Rebinding).
- **Host Fake-IP TUN Compatibility**: When macOS runs a TUN Fake-IP proxy, container DNS returns `198.18.0.0/15` or `fc00::/7` even for domains resolving to `127.0.0.1` (like `localtest.me`). The proxy detects Fake-IP responses and resolves real A/AAAA records via DoH (`223.5.5.5` first for CN domains such as `qq.com`/`weixin.qq.com` so mainland CDN edges are returned; `1.1.1.1` first for international), coalesces concurrent in-flight DoH queries, caches by TTL (5–120s), validates all resolved IPs against the SSRF list, and connects directly to the validated public IP.

### 4. Headless Capture & SingleFile Freezing
- **Choice**: [sandbox/capture/Dockerfile](./sandbox/capture/Dockerfile) uses `node:24-bookworm-slim` + Debian `chromium` + `fonts-wqy-zenhei` + `iproute2` + `playwright-core` + `single-file-cli` (no Playwright browser binary download; configurable `sandbox.aptMirror` / `sandbox.npmRegistry` in `dudu.config.json`).
- **Key Implementation Details** ([sandbox/capture/server.mjs](./sandbox/capture/server.mjs)):
  - Passes `--proxy-bypass-list=<-loopback>` so loopback URLs (`http://127.0.0.1/...`) still route through `dudu-proxy` and get SSRF-blocked rather than bypassing the proxy.
  - Creates a fresh isolated `BrowserContext` per job and destroys it on completion; enforces a wall-clock hard timeout with `/proc`-based SIGKILL + browser relaunch on timeout/crash (`browser.process()` does not exist in Playwright).
  - Splits duplicate `Content-Type` headers (e.g. `mp.weixin.qq.com`) via `.split(/[\r\n,]/)[0]`.
  - Injects `Referer: https://mp.weixin.qq.com/` for `qpic.cn`/`qlogo.cn` images and performs smooth lazy-load scrolling.
  - Injects `single-file-bundle.js` via CDP `Runtime.evaluate` (bypasses strict page CSP / `unsafe-eval`) with `context.request` CORS fallback and explicit options: `blockScripts: true`, `blockAudios: true`, `blockVideos: true`, `removeFrames: true`, `removeNoScriptTags: false`, `groupDuplicateImages: false`.

### 5. Offline Snapshot Hardening, Extraction & Deterministic `crengine` Rendering
- **Stage 2 Snapshot Hardening** ([src/snapshot.ts](./src/snapshot.ts)): Validates snapshot byte budget, detects HTTP 200 challenge/paywall/WeChat block pages, strips existing CSP and `meta refresh`, and prepends strict CSP to `<head>` **without modifying `<body>` or `<noscript>`**.
- **Offline Extraction** ([src/extract/index.ts](./src/extract/index.ts)):
  - Strictly offline JSDOM (no `runScripts`, no external resource fetching) with `createQuietVirtualConsole()` to silence third-party CSSOM parse noise (e.g. WeUI stylesheets).
  - Titles and bylines are normalized generically in [src/extract/normalize.ts](./src/extract/normalize.ts), never per site: `pickQuotedTitleSegment()` unwraps `X 上的 <account>：“<post title>” / X` / `<name> on X: "<title>"` and `stripSiteNameFromTitle()` removes publisher wrappers (`Microservices - Wikipedia`, `Overview | Kubernetes`, `GitHub - org/repo: ...`). Both only fire when the wrapper provably names the site (`og:site_name` / `application-name` / hostname token), and the quoted part must be ≥8 chars and ≥40% of the title, so real subtitles survive. `parseAuthorMetadata()` resolves `meta[name=author]` → `article:author` → `twitter:creator` **before** Readability's DOM-guessed byline and turns profile URLs / `@handles` into `@handle`.
  - Site rules ([src/extract/rules.ts](./src/extract/rules.ts)) are reserved for content problems: WeChat `mp.weixin.qq.com` container extraction + soft-404 detection. Everything else falls back to `@mozilla/readability`.
  - Promotes inlined `data:image/` inside `<noscript>` fallbacks; replaces `<video>/<audio>/<iframe>` with link placeholders **before** Readability runs (otherwise Readability drops them); unwraps 2-column code line-number tables and single-column layout tables; applies strict HTML + inline SVG whitelist sanitization ([src/extract/sanitize.ts](./src/extract/sanitize.ts)); normalizes headings to start at `<h2>`; detects primary language from actual body text.
- **Deterministic `crengine` Rendering** ([src/render/html.ts](./src/render/html.ts), [src/render/images.ts](./src/render/images.ts)):
  - Never emits timestamps, UUIDs, or hostnames into HTML; identical snapshot + code produces byte-for-byte identical output (verified via `dudu replay`).
  - Strict CSP first in `<head>`, title block (`<h1>`, site, URL, optional author/date) inside `<article>` (so Readest does not strip it), zero forbidden CSS (`flex`, `grid`, `position: absolute`, CSS vars, hardcoded page/text colors).
  - `sharp` transcodes all inline images to PNG/JPEG (GIF first frame, `.rotate()` EXIF fix + EXIF strip, `.flatten({ background: '#ffffff' })` light opaque compositing, progressive quality/width degradation loop, broken single-image graceful fallback).

### 6. Storage, Dedup & Atomic Publish
- **Layout** ([src/storage.ts](./src/storage.ts)): `<data_root>/articles/`, `<data_root>/snapshots/`, `<data_root>/.dudu/tmp/` (staging, same volume as `articles/`), and `<stateRoot>/dudu.sqlite` (`stateRoot` defaults to `<data_root>/.dudu`).
- **Dedup**: On every publish, recursively scans `articles/` (ignoring `.` hidden entries, symlinks, and non-`.html` files), reconciles against SQLite `dedup_cache (rel_path, size, mtime_ms, sha256)`, and returns `duplicate` with lexicographically smallest relative path even if the user manually moved the article into nested subfolders.
- **Safety**: Writes to `.dudu/tmp/<job_id>/` first, allocates collision-safe filenames (NFC, max 60 chars / 100 UTF-8 bytes, hash/job-id suffixes, never overwrites), atomically renames snapshot then article, cleans tmp.

---

## Codebase Map

| Path | Responsibility |
|---|---|
| `ARCHITECTURE.md` | Authoritative product & contract specification |
| `dudu.config.example.json` | Example unified JSON configuration file (copy to `dudu.config.json`) |
| `scripts/sandbox.sh` | Apple `container` build, `up`/`down`/`restart`/`status`/`logs`/`verify` (reads `dudu.config.json`) |
| `scripts/boot.sh`, `scripts/launchd.sh` | Boot orchestrator (apiserver -> sandbox -> `serve`) and `ci.dudu.service` LaunchAgent install/uninstall/restart/status |
| `native/dudu-boot.c`, `scripts/sign-helper.sh` | launchd supervisor binary (holds the narrow Full Disk Access grant, never `exec`s) and its self-signed code-signing identity |
| `scripts/tailnet.sh` | `tailscale serve` lifecycle: tailnet-only HTTPS proxy in front of `127.0.0.1:<port>` (`up`/`status`/`off`/`url`), re-applied by `boot.sh` |
| `sandbox/proxy/server.mjs` | Dual-homed no-MITM SSRF proxy + DoH Fake-IP resolver + authenticated control bridge |
| `sandbox/capture/entrypoint.sh` | Fail-closed route lockdown (drops default routes + prohibits host gateway) & `setpriv` privilege drop |
| `sandbox/capture/server.mjs` | Resident Chromium + Playwright/CDP + SingleFile freezer inside isolated VM |
| `src/config.ts` | Unified JSON config file loader (`dudu.config.json` / `--config` / `DUDU_CONFIG`) |
| `src/server.ts`, `src/worker.ts`, `src/db.ts` | HTTP API (`/status`, `/jobs`), header-only constant-time auth, SQLite WAL FIFO serial queue & startup recovery |
| `src/snapshot.ts` | Stage 2 size check, blocked-page detection, head-only strict CSP injection |
| `src/extract/` | Offline extraction (`index.ts`, `rules.ts`, `sanitize.ts`, `normalize.ts`) |
| `src/render/` | `sharp` image transcoding (`images.ts`) & deterministic `crengine` HTML renderer (`html.ts`) |
| `src/storage.ts` | `<data_root>` layout (+ optional local `stateRoot`), filename sanitization, full-tree dedup cache, atomic publish |
| `src/cli.ts` | `[--config <path>] serve`, `submit [--wait]`, `status`, `list`, `replay` |
| `test/*.test.ts` | 18 unit & integration tests (`node:test` via `tsx --test`) |

---

## Common Commands

```bash
# Typecheck, build, and run all unit/integration tests
npm run typecheck && npm run build && npm test

# Create local config file (gitignored)
cp dudu.config.example.json dudu.config.json

# Apple container sandbox lifecycle
npm run sandbox:up       # builds if needed, stops builder VM after build, starts proxy + capture
npm run sandbox:verify   # 5-step probe: health, read-only, UID/caps/NoNewPrivs, egress/gateway/DNS, SSRF
npm run sandbox:status   # containers, live container stats, builder status, and /health
npm run sandbox:down     # stops/deletes proxy + capture and stops builder VM

# Core service & CLI
node dist/cli.js serve
node dist/cli.js submit "https://martinfowler.com/articles/microservices.html" --wait
node dist/cli.js replay ./data/snapshots/<file>.snapshot.html --out /tmp/replayed.html
```

---

## Verification Status (`ARCHITECTURE.md` §9)

- **Verified live on Apple `container` 1.7.1 (macOS 27.2 / Apple Silicon)**:
  - `npm run sandbox:up && npm run sandbox:verify`: all 5 hardening & isolation checks pass (`readOnly=true`, 0 host mounts, UID `1000` + zero caps + `NoNewPrivs=1`, `1.1.1.1:443` `ENETUNREACH`, host gateway `172.30.99.1` `EACCES`, DNS `EAI_AGAIN`, proxy `403 SSRF_BLOCKED`, Chromium `sandboxDisabled: false`, 0 zombies).
  - Live E2E: Martin Fowler (`microservices.html`, 28694 chars) + WeChat (`微服务在微信的架构实践`, 5874 chars) + SSRF loopback block (`invalid-url` in 207ms) + offline `dudu replay` byte-for-byte match (`cmp -s` = 0).
  - Tailnet deployment: `npm run tailnet:up` proxies `https://<host>.<tailnet>.ts.net` -> `127.0.0.1:8787` via `tailscale serve` (tailnet-only, MagicDNS cert; `funnel` deliberately unused so the API never hits the internet). `POST /jobs` through that HTTPS URL published an article, and the signed Apple Shortcut (`shortcuts run 'Send to dudu'` with a URL on the clipboard) did the same end-to-end.
- **Remaining open items**:
  1. **Mac mini unattended reboot recovery**: `scripts/launchd.sh install` registers the `ci.dudu.service` LaunchAgent running `.bin/dudu-boot scripts/boot.sh` (apiserver -> sandbox `up --no-build` -> `serve`, with keep-alive + bounded retries + dataRoot/stateRoot preflight). Installed and verified via `launchctl kickstart`/`kill -9`; a physical power-cycle is still unverified (needs auto-login, since the agent is a per-user Aqua agent; auto-login is enabled on this host). **TCC caveat**: when `dataRoot` is under `~/Library/Mobile Documents` (iCloud Drive), launchd jobs are denied access and `node`'s `readdirSync` *blocks indefinitely* (no EPERM, no prompt) unless Full Disk Access is granted to the job's responsible process. We therefore run launchd through the tiny supervisor `native/dudu-boot.c` (fork + stay resident + forward signals, **never `exec`**, or the TCC identity would revert to bash) and grant FDA to **`.bin/dudu-boot` only** — not `/bin/bash`, which would hand FDA to every bash-rooted launchd job. `scripts/boot.sh` preflights both roots with a 10s bound and prints that hint.
  2. **Stable code-signing identity for the helper**: `scripts/sign-helper.sh` creates a self-signed 10-year code-signing cert in `~/Library/Application Support/dudu/signing/` (dedicated keychain + 600-perm password file, `-legacy` PKCS#12 because macOS' Security.framework rejects OpenSSL 3 MACs) and signs the helper. Ad-hoc signatures give a `cdhash`-based designated requirement, so every rebuild would invalidate the FDA grant; the self-signed DR is `identifier "ci.dudu.boot" and certificate leaf = H"..."`, verified unchanged across rebuilds. No system trust change is needed (`codesign` accepts an untrusted self-signed identity; TCC only evaluates the stored DR).
  3. **Real e-reader typography validation**: Inspect generated reading HTML on KOReader (`crengine`) and Readest (wide tables, dark mode with transparent PNGs, code blocks, inline SVG formulas, title block retention).

---

## Project Skills

Future agents should read the matching skill in `.agents/skills/` before modifying the corresponding subsystem:
- `.agents/skills/dudu-apple-container/SKILL.md` — Managing, debugging, and verifying the Apple `container` capture sandbox.
- `.agents/skills/dudu-pipeline-dev/SKILL.md` — Evolving extraction rules, rendering, snapshot hardening, and storage while preserving all `ARCHITECTURE.md` invariants.
