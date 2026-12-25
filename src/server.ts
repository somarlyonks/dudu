import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { HttpCaptureClient, type CaptureClient } from './capture-client.js';
import type { DuduConfig } from './config.js';
import { DuduDb } from './db.js';
import { isAuthorizedRequest, validateHttpUrl } from './security.js';
import { clearTmpDir, ensureDataLayout, type DataLayout } from './storage.js';
import type { JobRecord } from './types.js';
import { SerialWorker, type WorkerLogger } from './worker.js';

const MAX_BODY_BYTES = 64 * 1024;
const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'Authorization, X-API-Key, Content-Type',
  'access-control-allow-private-network': 'true',
  'access-control-max-age': '600',
};

export interface PublicJobView {
  job_id: string;
  url: string;
  final_url: string | null;
  status: JobRecord['status'];
  title: string | null;
  article_path: string | null;
  snapshot_path: string | null;
  content_sha256: string | null;
  content_chars: number | null;
  error_code: JobRecord['error_code'];
  error_detail: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export function toPublicJobView(job: JobRecord): PublicJobView {
  return {
    job_id: job.id,
    url: job.url,
    final_url: job.final_url,
    status: job.status,
    title: job.title,
    article_path: job.article_path,
    snapshot_path: job.snapshot_path,
    content_sha256: job.content_sha256,
    content_chars: job.content_chars,
    error_code: job.error_code,
    error_detail: job.error_detail,
    created_at: new Date(job.created_at).toISOString(),
    updated_at: new Date(job.updated_at).toISOString(),
    completed_at: job.completed_at ? new Date(job.completed_at).toISOString() : null,
  };
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8'),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error('REQUEST_BODY_TOO_LARGE');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) throw new Error('EMPTY_BODY');
  return JSON.parse(raw);
}

export interface DuduServerHandle {
  server: http.Server;
  db: DuduDb;
  layout: DataLayout;
  worker: SerialWorker;
  address: { host: string; port: number };
  close(): Promise<void>;
}

export interface StartServerOptions {
  captureClient?: CaptureClient;
  logger?: WorkerLogger;
  skipSandboxResetOnStartup?: boolean;
}

export async function startDuduServer(
  config: DuduConfig,
  opts: StartServerOptions = {}
): Promise<DuduServerHandle> {
  const logger: WorkerLogger = opts.logger || {
    info: (m) => console.log(m),
    error: (m) => console.error(m),
  };

  const layout = await ensureDataLayout(config.dataRoot, config.stateRoot);
  const db = new DuduDb(layout.dbPath);
  const captureClient = opts.captureClient || new HttpCaptureClient(config);

  const recovered = db.recoverInterruptedJobs();
  await clearTmpDir(layout);
  if (recovered > 0) {
    logger.info(`[startup] marked ${recovered} interrupted in-flight job(s) as failed(interrupted)`);
  }
  if (!opts.skipSandboxResetOnStartup) {
    try {
      await captureClient.reset();
      logger.info('[startup] capture sandbox browser state reset');
    } catch (err) {
      logger.error(
        `[startup] warning: could not reset capture sandbox (${err instanceof Error ? err.message : String(err)})`
      );
    }
  }

  const worker = new SerialWorker(config, layout, db, captureClient, logger);

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = reqUrl.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return;
      }

      if (!isAuthorizedRequest(req, config.apiToken)) {
        sendJson(res, 401, { error: 'unauthorized', message: 'Missing or invalid header credentials' });
        return;
      }

      if (method === 'GET' && pathname === '/status') {
        const sandbox = await captureClient.health();
        sendJson(res, 200, {
          ok: true,
          queue_active: db.countActiveQueue(),
          sandbox_ok: sandbox.ok,
        });
        return;
      }

      if (method === 'POST' && pathname === '/jobs') {
        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'invalid-request', message: 'Request body must be valid JSON' });
          return;
        }

        if (!body || typeof body !== 'object' || !('url' in body)) {
          sendJson(res, 400, { error: 'invalid-request', message: 'Missing required "url" field' });
          return;
        }

        const validatedUrl = validateHttpUrl((body as { url?: unknown }).url);
        if (!validatedUrl) {
          sendJson(res, 400, {
            error: 'invalid-url',
            message: 'URL must be a valid http:// or https:// URL without whitespace/control characters',
          });
          return;
        }

        const activeCount = db.countActiveQueue();
        if (activeCount >= config.maxQueueSize) {
          sendJson(res, 429, {
            error: 'queue-full',
            message: `Queue limit reached (${activeCount}/${config.maxQueueSize})`,
          });
          return;
        }

        const jobId = crypto.randomUUID();
        const job = db.enqueueJob(jobId, validatedUrl);
        worker.trigger();

        sendJson(res, 202, toPublicJobView(job));
        return;
      }

      if (method === 'GET' && pathname === '/jobs') {
        const limitParam = reqUrl.searchParams.get('limit');
        const limit = limitParam ? Number(limitParam) : 50;
        if (!Number.isFinite(limit) || limit < 1) {
          sendJson(res, 400, { error: 'invalid-request', message: 'Invalid "limit" query parameter' });
          return;
        }
        const jobs = db.listJobs(limit).map(toPublicJobView);
        sendJson(res, 200, { jobs });
        return;
      }

      const jobMatch = pathname.match(/^\/jobs\/([a-zA-Z0-9_-]{1,128})$/);
      if (method === 'GET' && jobMatch) {
        const job = db.getJob(jobMatch[1]);
        if (!job) {
          sendJson(res, 404, { error: 'not-found', message: 'Job not found' });
          return;
        }
        sendJson(res, 200, toPublicJobView(job));
        return;
      }

      sendJson(res, 404, { error: 'not-found', message: 'Unknown route' });
    } catch (err) {
      logger.error(`[http] unhandled error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal-error', message: 'Internal server error' });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : config.port;

  worker.trigger();

  logger.info(`[dudu] listening on http://${config.host}:${boundPort} (data_root=${layout.root})`);

  return {
    server,
    db,
    layout,
    worker,
    address: { host: config.host, port: boundPort },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await worker.stop();
      db.close();
    },
  };
}
