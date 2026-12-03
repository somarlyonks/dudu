# dudu

Self-hosted, single-user webpage-to-single-file-HTML archival and reading pipeline for macOS (Apple Silicon).

Given a URL, dudu renders and freezes the page inside an isolated Apple `container` sandbox, then extracts, sanitizes, and atomically publishes on the host:
- **Reading HTML** (`<data_root>/articles/`): self-contained, deterministic HTML tuned for KOReader (`crengine`) and Readest, with full-tree SHA-256 deduplication.
- **Frozen Snapshot** (`<data_root>/snapshots/`): full-page DOM snapshot with strict CSP for offline `replay`.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full design specification.

## Requirements

- macOS 26+ (Apple Silicon)
- [Apple `container`](https://github.com/apple/container) 1.7.1+
- Node.js `>= 24.0.0`

## Quick Start

```bash
# 1. Install and build (use prebuilt sharp on macOS with Homebrew vips)
SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm install
npm run build

# 2. Create local config and edit server.apiToken & sandbox.token
cp dudu.config.example.json dudu.config.json

# 3. Start and verify the capture sandbox
container system start
npm run sandbox:up
npm run sandbox:verify

# 4. Start the core service
node dist/cli.js serve
```

## Usage

### CLI

```bash
node dist/cli.js submit "https://martinfowler.com/articles/microservices.html" --wait
node dist/cli.js status <job_id>
node dist/cli.js list --limit 20
node dist/cli.js replay ./data/snapshots/<file>.snapshot.html --out /tmp/replayed.html
```

Pass `-c / --config <path>` or set `DUDU_CONFIG` to use a custom config file.

### HTTP API

Default base URL: `http://127.0.0.1:8787`. All endpoints require `Authorization: Bearer <apiToken>` or `X-API-Key: <apiToken>`.

| Method | Path | Description |
|---|---|---|
| `GET` | `/status` | Service status, active queue size, and sandbox health |
| `POST` | `/jobs` | Enqueue a URL (`{"url": "https://..."}`), returns `202` |
| `GET` | `/jobs` | List recent jobs (`?limit=N`) |
| `GET` | `/jobs/:id` | Get job status and relative output paths |

One-click clients: [Apple Shortcut](./examples/apple-shortcut.md) · [Browser Bookmarklet](./examples/bookmarklet.md)

### Remote Access (Tailscale)

The service always listens on `127.0.0.1` only. To reach it from your iPhone/iPad/laptop without exposing anything to the public internet, put it behind `tailscale serve` (tailnet-only HTTPS with a MagicDNS certificate, terminated by tailscaled):

```bash
npm run tailnet:up       # https://<host>.<tailnet>.ts.net -> http://127.0.0.1:8787
npm run tailnet:status   # serve config + authenticated probe through the tailnet URL
npm run tailnet:off      # disable the proxy again (service stays loopback-only)
```

`scripts/boot.sh` re-applies this on every start, so reboot recovery restores both the service and its tailnet URL (a missing/stopped Tailscale is non-fatal; set `DUDU_TAILNET_SERVE=0` in the launchd plist to opt out). `tailscale funnel` is intentionally never used — that would publish the API to the internet.

## Configuration

Reads `dudu.config.json` from the current directory by default (gitignored; see [dudu.config.example.json](./dudu.config.example.json) for all fields and defaults).

- Relative `dataRoot` resolves relative to the config file directory.
- `sandbox.resources` pins Apple `container` VM limits (defaults: `proxy` 1 CPU / 256M, `capture` 2 CPUs / 1024M, `builder` 2 CPUs / 2048M with `stopAfterBuild: true`).

## Data Layout

```text
<data_root>/
├── articles/      # Self-contained reading HTML (freely organizable into subfolders)
├── snapshots/     # Frozen full-page snapshots for archival and offline replay
└── .dudu/
    └── tmp/       # Staging; must stay on the same volume as articles/ (atomic rename)
```

SQLite (job queue + dedup cache) lives at `<stateRoot>/dudu.sqlite`, defaulting to `<data_root>/.dudu`. Set `stateRoot` to a local path when `dataRoot` sits on a synced folder (iCloud Drive, network share) so live WAL files are never synced mid-write.

## Scripts

```bash
npm run typecheck && npm run build && npm test

npm run shortcut -- --open  # Build, sign, and import the Apple Shortcut
npm run tailnet:up          # Expose the API to your tailnet via `tailscale serve` (tailnet-only)
npm run tailnet:status      # Show serve config + authenticated probe through the tailnet URL
npm run tailnet:off         # Disable the tailnet proxy (service stays loopback-only)
npm run launchd:install     # Install the boot/login agent (apiserver -> sandbox -> serve)
npm run launchd:status      # Agent state, /status, and sandbox health
npm run launchd:restart     # Re-run the whole boot chain
npm run sandbox:build       # Build sandbox images (auto-stops builder VM)
npm run sandbox:up          # Start proxy and capture microVMs
npm run sandbox:status      # Show container status, live stats, builder state, and health
npm run sandbox:verify      # Run isolation, privilege-drop, and SSRF checks
npm run sandbox:down        # Stop and remove sandbox VMs and builder VM
```

## License

[MIT](./LICENSE)
