import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DuduDb } from '../src/db.js';
import {
  buildBaseFilename,
  ensureDataLayout,
  sanitizeTitleForFilename,
  stageAndPublish,
} from '../src/storage.js';

test('filename sanitization handles illegal chars, NFC, byte/char truncation, and empty fallback', () => {
  assert.equal(sanitizeTitleForFilename('  Hello / World : * ? " < > | \n\t Test  '), 'Hello World Test');
  assert.equal(sanitizeTitleForFilename('///:::   '), 'untitled');

  const nfd = 'Cafe\u0301';
  assert.equal(sanitizeTitleForFilename(nfd), 'Café'.normalize('NFC'));

  const longCjk = '这是一个非常非常长的中文文章标题用来测试文件名在字节上限处是否安全截断不会产生乱码字符';
  const truncated = sanitizeTitleForFilename(longCjk);
  assert.ok(Buffer.byteLength(truncated, 'utf8') <= 100);
  assert.ok([...truncated].length <= 60);

  const ts = Date.parse('2025-11-30T20:00:00Z');
  assert.equal(buildBaseFilename('Test', ts, 'Asia/Shanghai'), '2025-12-01 Test');
  assert.equal(buildBaseFilename('Test', ts, 'UTC'), '2025-11-30 Test');
});

test('atomic publish, manual subfolder dedup, delete+resubmit without overwriting old snapshot, and symlink/hidden skip', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dudu-storage-test-'));
  const layout = await ensureDataLayout(tmpRoot);
  const db = new DuduDb(layout.dbPath);

  try {
    const submittedAt = Date.parse('2025-12-01T10:00:00Z');
    const htmlA = '<!DOCTYPE html><html><body>Article A</body></html>';
    const htmlB = '<!DOCTYPE html><html><body>Article B (same title, different content)</body></html>';
    const snapA = '<!DOCTYPE html><html><body>Snapshot A</body></html>';

    const p1 = await stageAndPublish({
      layout,
      db,
      jobId: 'job-11111111',
      title: 'My Article',
      submittedAtMs: submittedAt,
      timezone: 'UTC',
      snapshotHtml: snapA,
      articleHtml: htmlA,
    });
    assert.equal(p1.status, 'published');
    assert.equal(p1.articlePath, '2025-12-01 My Article.html');
    assert.equal(p1.snapshotPath, '2025-12-01 My Article.snapshot.html');
    assert.equal((await fs.readdir(layout.tmpDir)).length, 0, '.dudu/tmp must be empty');

    const nestedDir = path.join(layout.articlesDir, 'tech', '2025');
    await fs.mkdir(nestedDir, { recursive: true });
    await fs.rename(
      path.join(layout.articlesDir, p1.articlePath),
      path.join(nestedDir, p1.articlePath)
    );

    await fs.writeFile(path.join(layout.articlesDir, '.hidden.html'), htmlA);
    await fs.symlink(
      path.join(nestedDir, p1.articlePath),
      path.join(layout.articlesDir, '000-symlink.html')
    );

    const p2 = await stageAndPublish({
      layout,
      db,
      jobId: 'job-22222222',
      title: 'My Article',
      submittedAtMs: submittedAt,
      timezone: 'UTC',
      snapshotHtml: snapA,
      articleHtml: htmlA,
    });
    assert.equal(p2.status, 'duplicate');
    assert.equal(p2.articlePath, 'tech/2025/2025-12-01 My Article.html');
    assert.equal(p2.snapshotPath, null);

    await fs.unlink(path.join(nestedDir, p1.articlePath));
    const p3 = await stageAndPublish({
      layout,
      db,
      jobId: 'job-33333333',
      title: 'My Article',
      submittedAtMs: submittedAt,
      timezone: 'UTC',
      snapshotHtml: '<!DOCTYPE html><html><body>Snapshot A v2</body></html>',
      articleHtml: htmlA,
    });
    assert.equal(p3.status, 'published');
    assert.equal(p3.articlePath, '2025-12-01 My Article.html');
    assert.equal(p3.snapshotPath, '2025-12-01 My Article-job33333.snapshot.html');
    assert.equal(
      await fs.readFile(path.join(layout.snapshotsDir, '2025-12-01 My Article.snapshot.html'), 'utf8'),
      snapA
    );

    const p4 = await stageAndPublish({
      layout,
      db,
      jobId: 'job-44444444',
      title: 'My Article',
      submittedAtMs: submittedAt,
      timezone: 'UTC',
      snapshotHtml: '<!DOCTYPE html><html><body>Snapshot B</body></html>',
      articleHtml: htmlB,
    });
    assert.equal(p4.status, 'published');
    assert.ok(p4.articlePath.startsWith('2025-12-01 My Article-'));
    assert.ok(p4.articlePath.endsWith('.html'));
    assert.equal(
      await fs.readFile(path.join(layout.articlesDir, '2025-12-01 My Article.html'), 'utf8'),
      htmlA
    );
  } finally {
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('separate stateRoot keeps SQLite outside dataRoot while staging stays on the dataRoot volume', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dudu-storage-split-'));
  const dataRoot = path.join(tmpRoot, 'icloud');
  const stateRoot = path.join(tmpRoot, 'local-state');

  const layout = await ensureDataLayout(dataRoot, stateRoot);
  const db = new DuduDb(layout.dbPath);

  try {
    assert.equal(layout.root, dataRoot);
    assert.equal(layout.internalDir, stateRoot);
    assert.equal(layout.dbPath, path.join(stateRoot, 'dudu.sqlite'));
    assert.equal(layout.articlesDir, path.join(dataRoot, 'articles'));
    assert.equal(layout.tmpDir, path.join(dataRoot, '.dudu', 'tmp'));
    assert.ok(await fs.stat(stateRoot));

    const html = '<!DOCTYPE html><html><body>Split root article</body></html>';
    const published = await stageAndPublish({
      layout,
      db,
      jobId: 'job-split-0001',
      title: 'Split Root',
      submittedAtMs: Date.parse('2025-12-02T10:00:00Z'),
      timezone: 'UTC',
      snapshotHtml: '<!DOCTYPE html><html><body>snap</body></html>',
      articleHtml: html,
    });
    assert.equal(published.status, 'published');

    const onDisk = await fs.readFile(path.join(layout.articlesDir, published.articlePath), 'utf8');
    assert.equal(onDisk, html);
    assert.equal((await fs.readdir(layout.tmpDir)).length, 0);

    const dup = await stageAndPublish({
      layout,
      db,
      jobId: 'job-split-0002',
      title: 'Split Root',
      submittedAtMs: Date.parse('2025-12-02T10:00:00Z'),
      timezone: 'UTC',
      snapshotHtml: '<!DOCTYPE html><html><body>snap</body></html>',
      articleHtml: html,
    });
    assert.equal(dup.status, 'duplicate');
    assert.equal(dup.articlePath, published.articlePath);
  } finally {
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
