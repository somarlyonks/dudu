import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_CONFIG_FILENAME = 'dudu.config.json';

export interface DuduConfigFile {
  dataRoot?: string;
  stateRoot?: string;
  timezone?: string;
  server?: {
    host?: string;
    port?: number;
    apiToken?: string;
    apiUrl?: string;
    maxQueueSize?: number;
  };
  sandbox?: {
    url?: string;
    port?: number;
    token?: string;
    proxyImage?: string;
    captureImage?: string;
    proxyName?: string;
    captureName?: string;
    externalNetwork?: string;
    internalNetwork?: string;
    internalSubnet?: string;
    internalPrefix?: string;
    aptMirror?: string;
    npmRegistry?: string;
    resources?: {
      proxy?: {
        cpus?: number;
        memory?: string;
        nproc?: number;
      };
      capture?: {
        cpus?: number;
        memory?: string;
        shmSize?: string;
        tmpfsSize?: string;
        nproc?: number;
      };
      builder?: {
        cpus?: number;
        memory?: string;
        stopAfterBuild?: boolean;
      };
    };
  };
  pipeline?: {
    captureTimeoutMs?: number;
    captureMaxBytes?: number;
    captureMaxRedirects?: number;
    snapshotMaxBytes?: number;
    articleMaxBytes?: number;
    imageMaxWidth?: number;
    sameDomainDelayMs?: number;
    minCjkChars?: number;
    minOtherChars?: number;
  };
}

export interface DuduConfig {
  dataRoot: string;
  stateRoot: string;
  host: string;
  port: number;
  apiToken: string;
  apiUrl: string;
  timezone: string;
  maxQueueSize: number;
  sandboxUrl: string;
  sandboxToken: string;
  captureTimeoutMs: number;
  captureMaxBytes: number;
  captureMaxRedirects: number;
  snapshotMaxBytes: number;
  articleMaxBytes: number;
  imageMaxWidth: number;
  sameDomainDelayMs: number;
  minCjkChars: number;
  minOtherChars: number;
}

export interface LoadConfigOptions {
  configPath?: string | null;
}

function positiveInt(val: unknown, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
    return fallback;
  }
  return Math.floor(val);
}

function nonEmptyString(val: unknown, fallback: string): string {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function readConfigFile(filePath: string): DuduConfigFile {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(
      `Failed to read config file "${filePath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in config file "${filePath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Config file "${filePath}" must contain a JSON object`);
  }

  return parsed as DuduConfigFile;
}

export function loadConfig(
  overrides: Partial<DuduConfig> = {},
  options: LoadConfigOptions = {}
): DuduConfig {
  const defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

  let fileCfg: DuduConfigFile = {};
  let baseDir = process.cwd();

  if (options.configPath !== null) {
    const explicitPath = options.configPath || process.env.DUDU_CONFIG;
    if (explicitPath) {
      const resolvedPath = path.resolve(explicitPath);
      fileCfg = readConfigFile(resolvedPath);
      baseDir = path.dirname(resolvedPath);
    } else {
      const defaultPath = path.resolve(DEFAULT_CONFIG_FILENAME);
      if (fs.existsSync(defaultPath)) {
        fileCfg = readConfigFile(defaultPath);
        baseDir = path.dirname(defaultPath);
      }
    }
  }

  const server = fileCfg.server || {};
  const sandbox = fileCfg.sandbox || {};
  const pipeline = fileCfg.pipeline || {};

  const host = nonEmptyString(server.host, '127.0.0.1');
  const port = positiveInt(server.port, 8787);
  const sandboxPort = positiveInt(sandbox.port, 18990);
  const rawDataRoot = nonEmptyString(fileCfg.dataRoot, './data');
  const dataRoot = path.resolve(baseDir, rawDataRoot);
  const rawStateRoot = nonEmptyString(fileCfg.stateRoot, '');
  // Empty sentinel: the final default is derived from the resolved `dataRoot` (after overrides).
  const stateRoot = rawStateRoot ? path.resolve(baseDir, rawStateRoot) : '';
  const sandboxUrl = nonEmptyString(sandbox.url, `http://127.0.0.1:${sandboxPort}`).replace(/\/+$/, '');
  const apiUrl = nonEmptyString(server.apiUrl, `http://${host}:${port}`).replace(/\/+$/, '');

  const cfg: DuduConfig = {
    dataRoot,
    stateRoot,
    host,
    port,
    apiToken: nonEmptyString(server.apiToken, 'dudu-local-dev-token'),
    apiUrl,
    timezone: nonEmptyString(fileCfg.timezone, defaultTz),
    maxQueueSize: positiveInt(server.maxQueueSize, 50),
    sandboxUrl,
    sandboxToken: nonEmptyString(sandbox.token, 'dudu-local-dev-token'),
    captureTimeoutMs: positiveInt(pipeline.captureTimeoutMs, 120_000),
    captureMaxBytes: positiveInt(pipeline.captureMaxBytes, 50 * 1024 * 1024),
    captureMaxRedirects: positiveInt(pipeline.captureMaxRedirects, 10),
    snapshotMaxBytes: positiveInt(pipeline.snapshotMaxBytes, 50 * 1024 * 1024),
    articleMaxBytes: positiveInt(pipeline.articleMaxBytes, 15 * 1024 * 1024),
    imageMaxWidth: positiveInt(pipeline.imageMaxWidth, 1200),
    sameDomainDelayMs: positiveInt(pipeline.sameDomainDelayMs, 1500),
    minCjkChars: positiveInt(pipeline.minCjkChars, 120),
    minOtherChars: positiveInt(pipeline.minOtherChars, 250),
    ...overrides,
  };

  cfg.dataRoot = path.resolve(cfg.dataRoot);
  cfg.stateRoot = cfg.stateRoot ? path.resolve(cfg.stateRoot) : path.join(cfg.dataRoot, '.dudu');
  cfg.sandboxUrl = cfg.sandboxUrl.replace(/\/+$/, '');
  cfg.apiUrl = cfg.apiUrl.replace(/\/+$/, '');
  return cfg;
}
