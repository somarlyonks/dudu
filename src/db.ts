import { DatabaseSync } from 'node:sqlite';
import type { ErrorCode, JobRecord, JobStatus } from './types.js';

export interface DedupCacheRow {
  rel_path: string;
  size: number;
  mtime_ms: number;
  sha256: string;
}

export class DuduDb {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        final_url TEXT,
        status TEXT NOT NULL,
        error_code TEXT,
        error_detail TEXT,
        article_path TEXT,
        snapshot_path TEXT,
        content_sha256 TEXT,
        content_chars INTEGER,
        title TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_status_created
        ON jobs (status, created_at ASC);

      CREATE INDEX IF NOT EXISTS idx_jobs_created_desc
        ON jobs (created_at DESC);

      CREATE TABLE IF NOT EXISTS dedup_cache (
        rel_path TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        sha256 TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_dedup_sha256
        ON dedup_cache (sha256);
    `);
  }

  close(): void {
    this.db.close();
  }

  recoverInterruptedJobs(): number {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE jobs
         SET status = 'failed',
             error_code = 'interrupted',
             error_detail = 'Interrupted by service restart',
             updated_at = ?,
             completed_at = ?
         WHERE status IN ('capturing', 'extracting', 'rendering')`
      )
      .run(now, now);
    return Number(res.changes);
  }

  countActiveQueue(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM jobs
         WHERE status IN ('queued', 'capturing', 'extracting', 'rendering')`
      )
      .get() as { cnt: number };
    return Number(row.cnt);
  }

  enqueueJob(id: string, url: string, now = Date.now()): JobRecord {
    this.db
      .prepare(
        `INSERT INTO jobs (id, url, status, created_at, updated_at)
         VALUES (?, ?, 'queued', ?, ?)`
      )
      .run(id, url, now, now);
    return this.getJob(id)!;
  }

  getJob(id: string): JobRecord | null {
    const row = this.db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id);
    return row ? (Object.assign({}, row) as unknown as JobRecord) : null;
  }

  listJobs(limit = 50): JobRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(`SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?`)
      .all(safeLimit);
    return rows.map((r) => Object.assign({}, r) as unknown as JobRecord);
  }

  peekNextQueued(): JobRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1`)
      .get();
    return row ? (Object.assign({}, row) as unknown as JobRecord) : null;
  }

  updateJobStatus(id: string, status: JobStatus, extra: Partial<Pick<JobRecord, 'final_url' | 'title' | 'content_chars'>> = {}): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE jobs
         SET status = ?,
             final_url = COALESCE(?, final_url),
             title = COALESCE(?, title),
             content_chars = COALESCE(?, content_chars),
             updated_at = ?
         WHERE id = ?`
      )
      .run(status, extra.final_url ?? null, extra.title ?? null, extra.content_chars ?? null, now, id);
  }

  markPublished(
    id: string,
    fields: {
      finalUrl: string;
      title: string;
      articlePath: string;
      snapshotPath: string;
      contentSha256: string;
      contentChars: number;
    }
  ): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE jobs
         SET status = 'published',
             final_url = ?,
             title = ?,
             article_path = ?,
             snapshot_path = ?,
             content_sha256 = ?,
             content_chars = ?,
             error_code = NULL,
             error_detail = NULL,
             updated_at = ?,
             completed_at = ?
         WHERE id = ?`
      )
      .run(
        fields.finalUrl,
        fields.title,
        fields.articlePath,
        fields.snapshotPath,
        fields.contentSha256,
        fields.contentChars,
        now,
        now,
        id
      );
  }

  markDuplicate(
    id: string,
    fields: {
      finalUrl: string;
      title: string;
      existingArticlePath: string;
      contentSha256: string;
      contentChars: number;
    }
  ): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE jobs
         SET status = 'duplicate',
             final_url = ?,
             title = ?,
             article_path = ?,
             snapshot_path = NULL,
             content_sha256 = ?,
             content_chars = ?,
             error_code = NULL,
             error_detail = NULL,
             updated_at = ?,
             completed_at = ?
         WHERE id = ?`
      )
      .run(
        fields.finalUrl,
        fields.title,
        fields.existingArticlePath,
        fields.contentSha256,
        fields.contentChars,
        now,
        now,
        id
      );
  }

  markFailed(id: string, errorCode: ErrorCode, errorDetail: string, finalUrl?: string | null): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE jobs
         SET status = 'failed',
             error_code = ?,
             error_detail = ?,
             final_url = COALESCE(?, final_url),
             updated_at = ?,
             completed_at = ?
         WHERE id = ?`
      )
      .run(errorCode, errorDetail, finalUrl ?? null, now, now, id);
  }

  getAllDedupCache(): Map<string, DedupCacheRow> {
    const rows = this.db.prepare(`SELECT rel_path, size, mtime_ms, sha256 FROM dedup_cache`).all();
    const map = new Map<string, DedupCacheRow>();
    for (const r of rows) {
      const row = Object.assign({}, r) as unknown as DedupCacheRow;
      map.set(row.rel_path, row);
    }
    return map;
  }

  upsertDedupCache(row: DedupCacheRow): void {
    this.db
      .prepare(
        `INSERT INTO dedup_cache (rel_path, size, mtime_ms, sha256)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(rel_path) DO UPDATE SET
           size = excluded.size,
           mtime_ms = excluded.mtime_ms,
           sha256 = excluded.sha256`
      )
      .run(row.rel_path, row.size, row.mtime_ms, row.sha256);
  }

  deleteDedupCachePaths(paths: string[]): void {
    if (paths.length === 0) return;
    const stmt = this.db.prepare(`DELETE FROM dedup_cache WHERE rel_path = ?`);
    for (const p of paths) {
      stmt.run(p);
    }
  }
}
