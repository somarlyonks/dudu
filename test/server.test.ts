import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { CaptureClient } from '../src/capture-client.js';
import { loadConfig } from '../src/config.js';
import { DuduDb } from '../src/db.js';
import { startDuduServer } from '../src/server.js';
import { ensureDataLayout } from '../src/storage.js';
import type { CaptureResponse } from '../src/types.js';

const SAMPLE_HTML = `<!DOCTYPE html>
<html>
<head>
  <title>Server Integration Article</title>
  <meta property="og:site_name" content="Mock Site">
  <meta property="article:published_time" content="2025-11-20">
</head>
<body>
  <article>
    <h1>Server Integration Article</h1>
    <p>${'This integration test verifies serial FIFO queue processing, content deduplication, and strict HTTP API contracts. '.repeat(5)}</p>
  </article>
</body>
</html>`;

const silentLogger = { info: () => {}, error: () => {} };

test('HTTP API auth (401), CORS preflight, /status, validation (400), queue limit (429), FIFO dedup, and no absolute path leak', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dudu-server-test-'));
  let captureCount = 0;

  const mockCapture: CaptureClient = {
    async capture(url: string): Promise<CaptureResponse> {
      captureCount++;
      await new Promise((r) => setTimeout(r, 30));
      return {
        ok: true,
        meta: {
          initialUrl: url,
          finalUrl: url,
          title: 'Server Integration Article',
          status: 200,
          contentType: 'text/html; charset=utf-8',
          redirectCount: 0,
          totalBytes: SAMPLE_HTML.length,
          snapshotBytes: SAMPLE_HTML.length,
          elapsedMs: 30,
        },
        snapshotHtml: SAMPLE_HTML,
      };
    },
    async reset() {},
    async health() {
      return { ok: true };
    },
  };

  const config = loadConfig(
    {
      dataRoot: tmpRoot,
      host: '127.0.0.1',
      port: 0,
      apiToken: 'super-secret-token',
      maxQueueSize: 2,
      sameDomainDelayMs: 0,
    },
    { configPath: null }
  );

  const handle = await startDuduServer(config, {
    captureClient: mockCapture,
    logger: silentLogger,
  });

  const base = `http://${handle.address.host}:${handle.address.port}`;
  const authHeaders = {
    authorization: 'Bearer super-secret-token',
    'content-type': 'application/json',
  };

  try {
    const rPreflight = await fetch(`${base}/jobs`, { method: 'OPTIONS' });
    assert.equal(rPreflight.status, 204);
    assert.equal(rPreflight.headers.get('access-control-allow-origin'), '*');
    assert.equal(rPreflight.headers.get('access-control-allow-private-network'), 'true');
    assert.ok(rPreflight.headers.get('access-control-allow-headers')?.includes('Authorization'));

    const rNoAuth = await fetch(`${base}/jobs`);
    assert.equal(rNoAuth.status, 401);
    assert.equal(rNoAuth.headers.get('access-control-allow-origin'), '*');

    const rStatusNoAuth = await fetch(`${base}/status`);
    assert.equal(rStatusNoAuth.status, 401);

    const rQueryAuth = await fetch(`${base}/jobs?token=super-secret-token`);
    assert.equal(rQueryAuth.status, 401);

    const rStatus = await fetch(`${base}/status`, { headers: authHeaders });
    assert.equal(rStatus.status, 200);
    assert.deepEqual(await rStatus.json(), {
      ok: true,
      queue_active: 0,
      sandbox_ok: true,
    });

    const rOldHealth = await fetch(`${base}/healthz`, { headers: authHeaders });
    assert.equal(rOldHealth.status, 404);

    const rBadJson = await fetch(`${base}/jobs`, { method: 'POST', headers: authHeaders, body: '{bad' });
    assert.equal(rBadJson.status, 400);

    const rFileUrl = await fetch(`${base}/jobs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ url: 'file:///etc/passwd' }),
    });
    assert.equal(rFileUrl.status, 400);

    const [s1, s2, s3] = await Promise.all([
      fetch(`${base}/jobs`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ url: 'https://example.com/a' }) }),
      fetch(`${base}/jobs`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ url: 'https://example.com/a' }) }),
      fetch(`${base}/jobs`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ url: 'https://example.com/b' }) }),
    ]);

    assert.equal(s1.status, 202);
    assert.equal(s2.status, 202);
    assert.equal(s3.status, 429);

    const j1Init = (await s1.json()) as { job_id: string };
    const j2Init = (await s2.json()) as { job_id: string };

    await handle.worker.waitUntilIdle();

    const j1 = (await (await fetch(`${base}/jobs/${j1Init.job_id}`, { headers: authHeaders })).json()) as Record<string, unknown>;
    const j2 = (await (await fetch(`${base}/jobs/${j2Init.job_id}`, { headers: authHeaders })).json()) as Record<string, unknown>;

    assert.equal(j1.status, 'published');
    assert.equal(j2.status, 'duplicate');
    assert.equal(j2.article_path, j1.article_path);
    assert.equal(j2.snapshot_path, null);
    assert.equal(captureCount, 2, 'both jobs ran serially without pre-enqueue URL lock');

    assert.ok(!String(j1.article_path).includes(tmpRoot));
    assert.ok(!String(j1.snapshot_path).includes(tmpRoot));
    assert.ok(!String(j1.article_path).startsWith('/'));

    const listRes = (await (await fetch(`${base}/jobs?limit=10`, { headers: authHeaders })).json()) as {
      jobs: Array<{ job_id: string }>;
    };
    assert.equal(listRes.jobs.length, 2);
  } finally {
    await handle.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('Startup recovery marks in-flight jobs interrupted, cleans .dudu/tmp/, and resumes queued jobs', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dudu-recovery-test-'));
  const layout = await ensureDataLayout(tmpRoot);

  const seedDb = new DuduDb(layout.dbPath);
  seedDb.enqueueJob('job-inflight', 'https://example.com/inflight', Date.now() - 2000);
  seedDb.updateJobStatus('job-inflight', 'capturing');
  seedDb.enqueueJob('job-queued', 'https://example.com/queued', Date.now() - 1000);
  seedDb.close();

  await fs.mkdir(path.join(layout.tmpDir, 'stale-job'), { recursive: true });
  await fs.writeFile(path.join(layout.tmpDir, 'stale-job', 'leftover.html'), 'stale');

  let resetCalled = false;
  const mockCapture: CaptureClient = {
    async capture(url: string): Promise<CaptureResponse> {
      return {
        ok: true,
        meta: {
          initialUrl: url,
          finalUrl: url,
          title: 'Server Integration Article',
          status: 200,
          contentType: 'text/html',
          redirectCount: 0,
          totalBytes: SAMPLE_HTML.length,
          snapshotBytes: SAMPLE_HTML.length,
          elapsedMs: 10,
        },
        snapshotHtml: SAMPLE_HTML,
      };
    },
    async reset() {
      resetCalled = true;
    },
    async health() {
      return { ok: true };
    },
  };

  const handle = await startDuduServer(
    loadConfig({ dataRoot: tmpRoot, port: 0, sameDomainDelayMs: 0 }, { configPath: null }),
    { captureClient: mockCapture, logger: silentLogger }
  );

  try {
    await handle.worker.waitUntilIdle();
    assert.equal(resetCalled, true, 'startup should reset sandbox browser state');
    assert.equal((await fs.readdir(layout.tmpDir)).length, 0, '.dudu/tmp/ must be cleaned on startup');

    const inflight = handle.db.getJob('job-inflight')!;
    assert.equal(inflight.status, 'failed');
    assert.equal(inflight.error_code, 'interrupted');

    const queued = handle.db.getJob('job-queued')!;
    assert.equal(queued.status, 'published');
  } finally {
    await handle.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
