import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DuduDb } from './db.js';
import { resolveInsideRoot } from './security.js';

export interface DataLayout {
  root: string;
  articlesDir: string;
  snapshotsDir: string;
  /** Directory holding mutable service state (SQLite). May live outside `root`. */
  internalDir: string;
  /** Staging area. MUST stay on the same volume as `articlesDir` so publishes stay atomic renames. */
  tmpDir: string;
  dbPath: string;
}

/**
 * @param dataRoot   user-visible archive root (`articles/` + `snapshots/`).
 * @param stateRoot  optional separate location for the SQLite DB (e.g. local disk while
 *                   `dataRoot` lives on a network/sync folder that must not hold live WAL files).
 *                   Defaults to `<dataRoot>/.dudu`.
 */
export function getDataLayout(dataRoot: string, stateRoot?: string): DataLayout {
  const root = path.resolve(dataRoot);
  const internalDir = path.resolve(stateRoot ?? path.join(root, '.dudu'));
  return {
    root,
    articlesDir: path.join(root, 'articles'),
    snapshotsDir: path.join(root, 'snapshots'),
    internalDir,
    // Staging lives under dataRoot on purpose: `fs.rename` into `articles/` must never cross devices.
    tmpDir: path.join(root, '.dudu', 'tmp'),
    dbPath: path.join(internalDir, 'dudu.sqlite'),
  };
}

export async function ensureDataLayout(dataRoot: string, stateRoot?: string): Promise<DataLayout> {
  const layout = getDataLayout(dataRoot, stateRoot);
  await fs.mkdir(layout.articlesDir, { recursive: true });
  await fs.mkdir(layout.snapshotsDir, { recursive: true });
  await fs.mkdir(layout.tmpDir, { recursive: true });
  await fs.mkdir(layout.internalDir, { recursive: true });
  return layout;
}

export async function clearTmpDir(layout: DataLayout): Promise<void> {
  const entries = await fs.readdir(layout.tmpDir).catch(() => []);
  await Promise.all(
    entries.map((entry) =>
      fs.rm(resolveInsideRoot(layout.tmpDir, entry), { recursive: true, force: true }).catch(() => {})
    )
  );
}

export function sha256Hex(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function formatDatePrefix(epochMs: number, timezone: string): string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = fmt.formatToParts(new Date(epochMs));
  const y = parts.find((p) => p.type === 'year')?.value || '1970';
  const m = parts.find((p) => p.type === 'month')?.value || '01';
  const d = parts.find((p) => p.type === 'day')?.value || '01';
  return `${y}-${m}-${d}`;
}

export function sanitizeTitleForFilename(rawTitle: string): string {
  let cleaned = rawTitle
    .normalize('NFC')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[/\\:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();

  if (!cleaned) return 'untitled';

  const maxChars = 60;
  const maxBytes = 100;
  let result = '';
  let charCount = 0;
  let byteCount = 0;

  for (const ch of cleaned) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (charCount + 1 > maxChars || byteCount + chBytes > maxBytes) {
      break;
    }
    result += ch;
    charCount += 1;
    byteCount += chBytes;
  }

  result = result.trim().replace(/\.+$/g, '').trim();
  return result || 'untitled';
}

export function buildBaseFilename(title: string, submittedAtMs: number, timezone: string): string {
  const datePrefix = formatDatePrefix(submittedAtMs, timezone);
  const safeTitle = sanitizeTitleForFilename(title);
  return `${datePrefix} ${safeTitle}`;
}

async function fileExists(absPath: string): Promise<boolean> {
  try {
    await fs.lstat(absPath);
    return true;
  } catch {
    return false;
  }
}

export async function findDuplicateAndSyncCache(
  layout: DataLayout,
  db: DuduDb,
  targetSha256: string
): Promise<string | null> {
  const cache = db.getAllDedupCache();
  const seenPaths = new Set<string>();
  const matchedPaths: string[] = [];

  const walk = async (relDir: string): Promise<void> => {
    const absDir = relDir ? resolveInsideRoot(layout.articlesDir, relDir) : layout.articlesDir;
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) continue;

      const relPosix = relDir ? `${relDir}/${entry.name}` : entry.name;
      const absPath = resolveInsideRoot(layout.articlesDir, relPosix);

      const st = await fs.lstat(absPath).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;

      if (st.isDirectory()) {
        await walk(relPosix);
        continue;
      }

      if (!st.isFile()) continue;
      if (!entry.name.toLowerCase().endsWith('.html')) continue;

      seenPaths.add(relPosix);
      const mtimeMs = Math.trunc(st.mtimeMs);
      const cached = cache.get(relPosix);

      let hash: string;
      if (cached && cached.size === st.size && cached.mtime_ms === mtimeMs) {
        hash = cached.sha256;
      } else {
        const content = await fs.readFile(absPath);
        hash = sha256Hex(content);
        db.upsertDedupCache({
          rel_path: relPosix,
          size: st.size,
          mtime_ms: mtimeMs,
          sha256: hash,
        });
      }

      if (hash === targetSha256) {
        matchedPaths.push(relPosix);
      }
    }
  };

  await walk('');

  const stalePaths: string[] = [];
  for (const cachedPath of cache.keys()) {
    if (!seenPaths.has(cachedPath)) {
      stalePaths.push(cachedPath);
    }
  }
  db.deleteDedupCachePaths(stalePaths);

  if (matchedPaths.length === 0) return null;
  matchedPaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return matchedPaths[0];
}

export interface PublishResult {
  status: 'published' | 'duplicate';
  articlePath: string;
  snapshotPath: string | null;
  contentSha256: string;
}

export async function stageAndPublish(params: {
  layout: DataLayout;
  db: DuduDb;
  jobId: string;
  title: string;
  submittedAtMs: number;
  timezone: string;
  snapshotHtml: string;
  articleHtml: string;
}): Promise<PublishResult> {
  const { layout, db, jobId, title, submittedAtMs, timezone, snapshotHtml, articleHtml } = params;

  const jobTmpDir = resolveInsideRoot(layout.tmpDir, jobId);
  await fs.mkdir(jobTmpDir, { recursive: true });

  const tmpSnapshotPath = path.join(jobTmpDir, 'snapshot.html');
  const tmpArticlePath = path.join(jobTmpDir, 'article.html');

  try {
    const articleBuf = Buffer.from(articleHtml, 'utf8');
    const contentSha256 = sha256Hex(articleBuf);

    await fs.writeFile(tmpSnapshotPath, snapshotHtml, 'utf8');
    await fs.writeFile(tmpArticlePath, articleBuf);

    const existingRelPath = await findDuplicateAndSyncCache(layout, db, contentSha256);
    if (existingRelPath) {
      return {
        status: 'duplicate',
        articlePath: existingRelPath,
        snapshotPath: null,
        contentSha256,
      };
    }

    const baseName = buildBaseFilename(title, submittedAtMs, timezone);
    const shortHash = contentSha256.slice(0, 8);
    const shortJob = jobId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'dup';

    let publishedBase = baseName;
    let articleFilename = `${publishedBase}.html`;
    let articleDest = resolveInsideRoot(layout.articlesDir, articleFilename);
    if (await fileExists(articleDest)) {
      publishedBase = `${baseName}-${shortHash}`;
      articleFilename = `${publishedBase}.html`;
      articleDest = resolveInsideRoot(layout.articlesDir, articleFilename);
      let counter = 2;
      while (await fileExists(articleDest)) {
        publishedBase = `${baseName}-${shortHash}-${counter}`;
        articleFilename = `${publishedBase}.html`;
        articleDest = resolveInsideRoot(layout.articlesDir, articleFilename);
        counter++;
      }
    }

    let snapshotFilename = `${publishedBase}.snapshot.html`;
    let snapshotDest = resolveInsideRoot(layout.snapshotsDir, snapshotFilename);
    if (await fileExists(snapshotDest)) {
      snapshotFilename = `${publishedBase}-${shortJob}.snapshot.html`;
      snapshotDest = resolveInsideRoot(layout.snapshotsDir, snapshotFilename);
      let counter = 2;
      while (await fileExists(snapshotDest)) {
        snapshotFilename = `${publishedBase}-${shortJob}-${counter}.snapshot.html`;
        snapshotDest = resolveInsideRoot(layout.snapshotsDir, snapshotFilename);
        counter++;
      }
    }

    await fs.rename(tmpSnapshotPath, snapshotDest);
    await fs.rename(tmpArticlePath, articleDest);

    const st = await fs.lstat(articleDest);
    db.upsertDedupCache({
      rel_path: articleFilename,
      size: st.size,
      mtime_ms: Math.trunc(st.mtimeMs),
      sha256: contentSha256,
    });

    return {
      status: 'published',
      articlePath: articleFilename,
      snapshotPath: snapshotFilename,
      contentSha256,
    };
  } finally {
    await fs.rm(jobTmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
