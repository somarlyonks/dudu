import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';

test('loadConfig returns built-in defaults when configPath is null', () => {
  const cfg = loadConfig({}, { configPath: null });
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.port, 8787);
  assert.equal(cfg.apiUrl, 'http://127.0.0.1:8787');
  assert.equal(cfg.sandboxUrl, 'http://127.0.0.1:18990');
  assert.equal(cfg.maxQueueSize, 50);
  assert.equal(cfg.imageMaxWidth, 1200);
});

test('loadConfig reads nested JSON config, resolves relative dataRoot, and derives sandboxUrl from port', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dudu-config-test-'));
  const cfgPath = path.join(tmpDir, 'custom.json');

  try {
    await fs.writeFile(
      cfgPath,
      JSON.stringify({
        dataRoot: './archive',
        timezone: 'Asia/Tokyo',
        server: {
          host: '0.0.0.0',
          port: 9000,
          apiToken: 'my-api-token',
          maxQueueSize: 10,
        },
        sandbox: {
          port: 19999,
          token: 'my-sandbox-token',
        },
        pipeline: {
          captureTimeoutMs: 30000,
          imageMaxWidth: 800,
          minCjkChars: 80,
        },
      }),
      'utf8'
    );

    const cfg = loadConfig({}, { configPath: cfgPath });
    assert.equal(cfg.dataRoot, path.join(tmpDir, 'archive'));
    assert.equal(cfg.timezone, 'Asia/Tokyo');
    assert.equal(cfg.host, '0.0.0.0');
    assert.equal(cfg.port, 9000);
    assert.equal(cfg.apiToken, 'my-api-token');
    assert.equal(cfg.apiUrl, 'http://0.0.0.0:9000');
    assert.equal(cfg.maxQueueSize, 10);
    assert.equal(cfg.sandboxUrl, 'http://127.0.0.1:19999');
    assert.equal(cfg.sandboxToken, 'my-sandbox-token');
    assert.equal(cfg.captureTimeoutMs, 30000);
    assert.equal(cfg.imageMaxWidth, 800);
    assert.equal(cfg.minCjkChars, 80);

    const overridden = loadConfig({ port: 9100 }, { configPath: cfgPath });
    assert.equal(overridden.port, 9100);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('loadConfig defaults stateRoot to <dataRoot>/.dudu and resolves a relative stateRoot against the config dir', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dudu-config-state-'));
  const cfgPath = path.join(tmpDir, 'with-state.json');

  try {
    await fs.writeFile(cfgPath, JSON.stringify({ dataRoot: './archive' }), 'utf8');
    const defaulted = loadConfig({}, { configPath: cfgPath });
    assert.equal(defaulted.stateRoot, path.join(tmpDir, 'archive', '.dudu'));

    await fs.writeFile(
      cfgPath,
      JSON.stringify({ dataRoot: './archive', stateRoot: '../local-state' }),
      'utf8'
    );
    const separated = loadConfig({}, { configPath: cfgPath });
    assert.equal(separated.dataRoot, path.join(tmpDir, 'archive'));
    assert.equal(separated.stateRoot, path.join(tmpDir, '..', 'local-state'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('loadConfig throws on missing or invalid explicit config file', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dudu-config-err-'));
  const missingPath = path.join(tmpDir, 'nope.json');
  const badJsonPath = path.join(tmpDir, 'bad.json');

  try {
    await fs.writeFile(badJsonPath, '{not json', 'utf8');
    assert.throws(() => loadConfig({}, { configPath: missingPath }), /Failed to read config file/);
    assert.throws(() => loadConfig({}, { configPath: badJsonPath }), /Invalid JSON in config file/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
