import type { CaptureClient } from './capture-client.js';
import type { DuduConfig } from './config.js';
import type { DuduDb } from './db.js';
import { extractArticleFromSnapshot } from './extract/index.js';
import { renderReadingHtml } from './render/html.js';
import { processAndHardenSnapshot } from './snapshot.js';
import { stageAndPublish, type DataLayout } from './storage.js';
import { PipelineError, type JobRecord } from './types.js';

export interface WorkerLogger {
  info(msg: string): void;
  error(msg: string): void;
}

const defaultLogger: WorkerLogger = {
  info: (msg) => console.log(msg),
  error: (msg) => console.error(msg),
};

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export class SerialWorker {
  private running = false;
  private stopped = false;
  private activePromise: Promise<void> | null = null;
  private lastDomain = '';
  private lastDomainFinishedAt = 0;

  constructor(
    private readonly config: DuduConfig,
    private readonly layout: DataLayout,
    private readonly db: DuduDb,
    private readonly captureClient: CaptureClient,
    private readonly logger: WorkerLogger = defaultLogger
  ) {}

  trigger(): void {
    if (this.stopped || this.running) return;
    this.running = true;
    this.activePromise = this.drainLoop().finally(() => {
      this.running = false;
      this.activePromise = null;
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.activePromise) {
      await this.activePromise;
    }
  }

  async waitUntilIdle(): Promise<void> {
    while (this.activePromise) {
      await this.activePromise;
    }
  }

  private async drainLoop(): Promise<void> {
    while (!this.stopped) {
      const job = this.db.peekNextQueued();
      if (!job) break;
      await this.processJob(job);
    }
  }

  private async politeDelayIfSameDomain(url: string): Promise<void> {
    const host = hostnameOf(url);
    if (!host || this.config.sameDomainDelayMs <= 0) return;
    if (host === this.lastDomain && this.lastDomainFinishedAt > 0) {
      const elapsed = Date.now() - this.lastDomainFinishedAt;
      const remaining = this.config.sameDomainDelayMs - elapsed;
      if (remaining > 0) {
        await new Promise((r) => setTimeout(r, remaining));
      }
    }
  }

  private async processJob(job: JobRecord): Promise<void> {
    const startedAt = Date.now();
    const host = hostnameOf(job.url);
    let finalUrl = job.url;

    try {
      await this.politeDelayIfSameDomain(job.url);

      this.db.updateJobStatus(job.id, 'capturing');
      const captureRes = await this.captureClient.capture(job.url);
      if (!captureRes.ok) {
        finalUrl = captureRes.meta?.finalUrl || job.url;
        this.db.markFailed(job.id, captureRes.errorCode, captureRes.errorDetail, finalUrl);
        this.logSummary(job.id, job.url, Date.now() - startedAt, 'failed', {
          errorCode: captureRes.errorCode,
          errorDetail: captureRes.errorDetail,
        });
        return;
      }

      finalUrl = captureRes.meta.finalUrl || job.url;

      this.db.updateJobStatus(job.id, 'extracting', { final_url: finalUrl });

      const hardenedSnapshot = processAndHardenSnapshot(captureRes.snapshotHtml, {
        maxBytes: this.config.snapshotMaxBytes,
        statusCode: captureRes.meta.status,
        finalUrl,
      });

      const article = extractArticleFromSnapshot(hardenedSnapshot, {
        finalUrl,
        minCjkChars: this.config.minCjkChars,
        minOtherChars: this.config.minOtherChars,
      });

      this.db.updateJobStatus(job.id, 'rendering', {
        final_url: finalUrl,
        title: article.title,
        content_chars: article.textLength,
      });

      const articleHtml = await renderReadingHtml(article, {
        maxBytes: this.config.articleMaxBytes,
        imageMaxWidth: this.config.imageMaxWidth,
      });

      const publishRes = await stageAndPublish({
        layout: this.layout,
        db: this.db,
        jobId: job.id,
        title: article.title,
        submittedAtMs: job.created_at,
        timezone: this.config.timezone,
        snapshotHtml: hardenedSnapshot,
        articleHtml,
      });

      if (publishRes.status === 'duplicate') {
        this.db.markDuplicate(job.id, {
          finalUrl,
          title: article.title,
          existingArticlePath: publishRes.articlePath,
          contentSha256: publishRes.contentSha256,
          contentChars: article.textLength,
        });
        this.logSummary(job.id, job.url, Date.now() - startedAt, 'duplicate', {
          chars: article.textLength,
          dedupHit: publishRes.articlePath,
        });
      } else {
        this.db.markPublished(job.id, {
          finalUrl,
          title: article.title,
          articlePath: publishRes.articlePath,
          snapshotPath: publishRes.snapshotPath!,
          contentSha256: publishRes.contentSha256,
          contentChars: article.textLength,
        });
        this.logSummary(job.id, job.url, Date.now() - startedAt, 'published', {
          chars: article.textLength,
          articlePath: publishRes.articlePath,
        });
      }
    } catch (err) {
      if (err instanceof PipelineError) {
        this.db.markFailed(job.id, err.code, err.detail, finalUrl);
        this.logSummary(job.id, job.url, Date.now() - startedAt, 'failed', {
          errorCode: err.code,
          errorDetail: err.detail,
        });
      } else {
        const detail = err instanceof Error ? err.message : String(err);
        this.db.markFailed(job.id, 'internal-error', detail, finalUrl);
        this.logSummary(job.id, job.url, Date.now() - startedAt, 'failed', {
          errorCode: 'internal-error',
          errorDetail: detail,
        });
      }
    } finally {
      this.lastDomain = host;
      this.lastDomainFinishedAt = Date.now();
    }
  }

  private logSummary(
    jobId: string,
    url: string,
    elapsedMs: number,
    terminalState: string,
    info: {
      errorCode?: string;
      errorDetail?: string;
      chars?: number;
      articlePath?: string;
      dedupHit?: string;
    }
  ): void {
    const parts = [
      `[job ${jobId}]`,
      `state=${terminalState}`,
      `elapsed=${elapsedMs}ms`,
      `url=${url}`,
    ];
    if (info.chars !== undefined) parts.push(`chars=${info.chars}`);
    if (info.articlePath) parts.push(`article="${info.articlePath}"`);
    if (info.dedupHit) parts.push(`duplicate_of="${info.dedupHit}"`);
    if (info.errorCode) parts.push(`error=${info.errorCode} (${info.errorDetail || ''})`);
    const line = parts.join(' | ');
    if (terminalState === 'failed') {
      this.logger.error(line);
    } else {
      this.logger.info(line);
    }
  }
}
