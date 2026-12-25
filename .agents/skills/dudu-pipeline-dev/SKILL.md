---
name: dudu-pipeline-dev
description: Develop, test, and evolve dudu's core pipeline (HTTP API, SQLite queue, Stage 2 snapshot hardening, offline extraction rules, crengine HTML/image rendering, and storage/dedup) while strictly preserving ARCHITECTURE.md invariants and byte-for-byte replay determinism.
---

# dudu Core Pipeline Development Guide

Before making any feature or bugfix change in `src/`, cross-check `ARCHITECTURE.md` §1 (explicit non-goals) and §2.2 (core invariants).

## 1. Hard Guardrails (Never Violate)

1. **Zero network access in extraction & rendering**: `src/extract/*` and `src/render/*` must take **only** the hardened snapshot HTML string and metadata in memory. Never fetch remote images, CSS, fonts, or scripts outside `sandbox/capture`.
2. **Byte-for-byte deterministic rendering**: `src/render/html.ts` and `src/render/images.ts` must never embed timestamps, random UUIDs, hostnames, or non-deterministic map iteration order. Same snapshot + same code version MUST produce byte-identical HTML (`cmp -s`).
3. **Preserve `<noscript>` in Stage 2 snapshots**: `src/snapshot.ts` only strips existing CSP / `meta refresh` and prepends strict CSP in `<head>`. Never rewrite `<body>` or delete `<noscript>` in snapshots (it serves as lazy-image fallback for offline replay).
4. **Strict `crengine` compatibility in reading HTML**:
   - Strict CSP `<meta>` must be the **first** element inside `<head>`.
   - Title block (`<h1>`, site, URL, optional author/date) must live inside `<article>` (prevents Readest secondary extraction from stripping it).
   - Never emit JS, event handlers, external URLs, `flex`, `grid`, `position: absolute`, fixed pixel widths, CSS variables (`var(--...)`), complex selectors, embedded fonts, absolute body font sizes, or hardcoded page/text colors.
   - All `<img>` must be PNG or JPEG `data:` URIs (EXIF rotated & stripped, transparent backgrounds flattened onto light opaque background `#ffffff`).
5. **Filesystem truth & `articles/` purity**:
   - Never write temp files, snapshots, or metadata files into `articles/`. Stage in `.dudu/tmp/<job_id>/` and atomically `rename`.
   - Never move, overwrite, or delete user files in `articles/`. Dedup scans the entire `articles/` tree (skipping `.` hidden items, symlinks, and non-`.html` files) reconciled with SQLite `dedup_cache`.
6. **Closed 8-value `ErrorCode` enum**: Only use values defined in `src/types.ts` (`invalid-url`, `fetch-failed`, `blocked`, `unsupported-content`, `empty-content`, `content-too-large`, `internal-error`, `interrupted`). Never expose host absolute paths in API responses.

## 2. Adding a Site-Specific Extraction Rule

1. Edit `src/extract/rules.ts` and add a matcher function called from `trySiteRuleExtract(doc, finalUrl)`.
2. Rules must:
   - Return `null` when the expected DOM container is absent so `extractArticleFromSnapshot` falls back cleanly to `@mozilla/readability`.
   - Throw `PipelineError('empty-content', ...)` explicitly for known site-specific soft-404 / deleted-article pages (see WeChat adapter for reference).
   - Parse only explicit absolute dates via `parseExplicitAbsoluteDate` in `src/extract/normalize.ts` (never convert relative strings like `"3天前"`).
   - Leave whitelist HTML/SVG sanitization, heading normalization (`>= h2`), and table/code unwrapping to the shared pipeline in `src/extract/index.ts`.
3. Add a unit test in `test/extract.test.ts` covering both valid extraction and fallback/soft-404 behavior.

## 2b. Title & Byline Normalization (site-agnostic)

Never add a site rule just to clean a title or byline — the shared pipeline in `src/extract/normalize.ts` already covers the common publisher templates:

- `pickQuotedTitleSegment()` — `X 上的 <acct>：“<title>” / X`, `<name> on X: "<title>"`, `Medium: “<title>”`. Fires only when the attribution before the quote names the site and the quoted part is ≥8 chars and ≥40% of the title.
- `stripSiteNameFromTitle()` — trailing/leading site wrappers (`Foo - Wikipedia`, `Overview | Kubernetes`, `GitHub - org/repo: …`), matched against `og:site_name` / `application-name` / hostname labels.
- `parseAuthorMetadata()` — profile-URL / `@handle` metadata becomes `@handle`; explicit meta author wins over Readability's byline.

If a *new* generic pattern shows up, extend these functions (with adversarial unit tests in `test/extract.test.ts`) instead of branching on `host`. Site rules are reserved for content extraction problems (see WeChat) or soft-404 detection.

## 3. Offline Replay Workflow (Fast Iteration Without Network)

Use saved snapshots in `<data_root>/snapshots/` to iterate on extraction rules or `crengine` CSS/image rendering completely offline:

```bash
npm run build
node dist/cli.js replay /path/to/article.snapshot.html --out /tmp/out1.html
node dist/cli.js replay /path/to/article.snapshot.html --out /tmp/out2.html
cmp -s /tmp/out1.html /tmp/out2.html && echo "Deterministic: PASS"
```

When comparing against an already-published article (without changing rendering logic), `cmp -s` against `<data_root>/articles/<name>.html` must exit `0`.

## 4. JSDOM & `sharp` Pitfalls to Remember

- **JSDOM stderr noise**: Always pass `{ virtualConsole: createQuietVirtualConsole() }` (from `src/extract/index.ts`) when parsing untrusted third-party snapshots in JSDOM so malformed CSSOM rules (e.g. WeUI stylesheets) do not spam stderr.
- **Pre-Readability transforms**: Any element that `@mozilla/readability` strips unconditionally (such as `<iframe>`, `<video>`, `<audio>`) MUST be converted into semantic placeholders **before** invoking `new Readability(clonedDoc).parse()`.
- **`sharp` on macOS with Homebrew `vips`**: If `npm install` fails in `sharp`'s install check, run `SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm install` or `npm install --ignore-scripts`.

## 5. Required Verification Before Finishing Changes

```bash
npm run typecheck
npm run build
npm test
```

If touching `sandbox/` or `scripts/sandbox.sh`, also run:
```bash
bash -n scripts/sandbox.sh
node --check sandbox/proxy/server.mjs
node --check sandbox/capture/server.mjs
```
And on a host with Apple `container` running, execute `npm run sandbox:verify` and a live end-to-end `submit --wait` + `replay` byte-comparison check.
