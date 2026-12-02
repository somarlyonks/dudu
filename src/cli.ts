#!/usr/bin/env node
import fs from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { DEFAULT_CONFIG_FILENAME, loadConfig, type DuduConfig } from './config.js';
import { createQuietVirtualConsole, extractArticleFromSnapshot } from './extract/index.js';
import { renderReadingHtml } from './render/html.js';
import { startDuduServer } from './server.js';

function printUsage(): void {
  console.log(`dudu — single-user webpage-to-single-file-HTML service

Usage:
  dudu [--config <path>] serve                                     Start core HTTP service and serial worker
  dudu [--config <path>] submit <url> [--wait]                     Submit URL via local HTTP API
  dudu [--config <path>] status <job_id>                           Query single job status via local HTTP API
  dudu [--config <path>] list [--limit N]                          List recent jobs via local HTTP API
  dudu [--config <path>] replay <snapshot.html> [--url U] [--out F] Offline read-only extraction & rendering from snapshot

Config:
  -c, --config <path>    Path to JSON config file (default: ./${DEFAULT_CONFIG_FILENAME} or $DUDU_CONFIG)
`);
}

function parseGlobalArgs(argv: string[]): { configPath?: string; positionals: string[] } {
  let configPath: string | undefined;
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--config' || arg === '-c') {
      const next = argv[++i];
      if (!next) {
        throw new Error(`Missing path after ${arg}`);
      }
      configPath = next;
    } else if (arg.startsWith('--config=')) {
      const val = arg.slice('--config='.length);
      if (!val) {
        throw new Error('Missing path after --config=');
      }
      configPath = val;
    } else {
      positionals.push(arg);
    }
  }

  return { configPath, positionals };
}

async function apiRequest(
  cfg: DuduConfig,
  method: string,
  reqPath: string,
  body?: unknown
): Promise<{ status: number; data: unknown }> {
  const res = await fetch(`${cfg.apiUrl}${reqPath}`, {
    method,
    headers: {
      authorization: `Bearer ${cfg.apiToken}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  try {
    return { status: res.status, data: JSON.parse(text) };
  } catch {
    return { status: res.status, data: text };
  }
}

function inferUrlFromSnapshot(snapshotHtml: string): string {
  const dom = new JSDOM(snapshotHtml, { virtualConsole: createQuietVirtualConsole() });
  const doc = dom.window.document;
  const canonical = doc.querySelector('link[rel="canonical" i]')?.getAttribute('href')?.trim();
  if (canonical && /^https?:\/\//i.test(canonical)) return canonical;
  const ogUrl = doc.querySelector('meta[property="og:url" i]')?.getAttribute('content')?.trim();
  if (ogUrl && /^https?:\/\//i.test(ogUrl)) return ogUrl;
  return 'https://replay.local/';
}

async function cmdServe(cfg: DuduConfig): Promise<void> {
  const handle = await startDuduServer(cfg);

  const shutdown = async (sig: string) => {
    console.log(`[dudu] received ${sig}, shutting down...`);
    await handle.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

async function cmdSubmit(cfg: DuduConfig, args: string[]): Promise<void> {
  const wait = args.includes('--wait');
  const url = args.find((a) => !a.startsWith('-'));
  if (!url) {
    console.error('Error: missing <url>');
    process.exit(1);
  }

  const res = await apiRequest(cfg, 'POST', '/jobs', { url });
  if (res.status !== 202) {
    console.error(`HTTP ${res.status}:`, JSON.stringify(res.data, null, 2));
    process.exit(1);
  }

  let job = res.data as Record<string, unknown>;
  if (!wait) {
    console.log(JSON.stringify(job, null, 2));
    return;
  }

  const jobId = String(job.job_id);
  const terminal = new Set(['published', 'duplicate', 'failed']);
  while (!terminal.has(String(job.status))) {
    await new Promise((r) => setTimeout(r, 800));
    const poll = await apiRequest(cfg, 'GET', `/jobs/${encodeURIComponent(jobId)}`);
    if (poll.status !== 200) {
      console.error(`Poll failed HTTP ${poll.status}:`, JSON.stringify(poll.data, null, 2));
      process.exit(1);
    }
    job = poll.data as Record<string, unknown>;
  }

  console.log(JSON.stringify(job, null, 2));
  if (job.status === 'failed') {
    process.exit(2);
  }
}

async function cmdStatus(cfg: DuduConfig, args: string[]): Promise<void> {
  const jobId = args[0];
  if (!jobId) {
    console.error('Error: missing <job_id>');
    process.exit(1);
  }
  const res = await apiRequest(cfg, 'GET', `/jobs/${encodeURIComponent(jobId)}`);
  console.log(JSON.stringify(res.data, null, 2));
  if (res.status !== 200) process.exit(1);
}

async function cmdList(cfg: DuduConfig, args: string[]): Promise<void> {
  let limit = 20;
  const idx = args.indexOf('--limit');
  if (idx !== -1 && args[idx + 1]) {
    limit = Number(args[idx + 1]) || 20;
  }
  const res = await apiRequest(cfg, 'GET', `/jobs?limit=${limit}`);
  console.log(JSON.stringify(res.data, null, 2));
  if (res.status !== 200) process.exit(1);
}

async function cmdReplay(cfg: DuduConfig, args: string[]): Promise<void> {
  let outPath: string | null = null;
  let explicitUrl: string | null = null;
  let snapshotPath: string | null = null;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--out' && args[i + 1]) {
      outPath = args[++i];
    } else if (a === '--url' && args[i + 1]) {
      explicitUrl = args[++i];
    } else if (!a.startsWith('-') && !snapshotPath) {
      snapshotPath = a;
    }
  }

  if (!snapshotPath) {
    console.error('Error: missing <snapshot.html>');
    process.exit(1);
  }

  const snapshotHtml = await fs.readFile(snapshotPath, 'utf8');
  const finalUrl = explicitUrl || inferUrlFromSnapshot(snapshotHtml);

  const article = extractArticleFromSnapshot(snapshotHtml, {
    finalUrl,
    minCjkChars: cfg.minCjkChars,
    minOtherChars: cfg.minOtherChars,
  });

  const renderedHtml = await renderReadingHtml(article, {
    maxBytes: cfg.articleMaxBytes,
    imageMaxWidth: cfg.imageMaxWidth,
  });

  if (outPath) {
    await fs.writeFile(outPath, renderedHtml, 'utf8');
    console.log(
      `Replayed "${article.title}" (${article.textLength} chars, ${Buffer.byteLength(renderedHtml, 'utf8')} bytes) -> ${outPath}`
    );
  } else {
    process.stdout.write(renderedHtml);
  }
}

async function main(): Promise<void> {
  const { configPath, positionals } = parseGlobalArgs(process.argv.slice(2));
  const [cmd, ...rest] = positionals;

  if (!cmd || cmd === '-h' || cmd === '--help') {
    printUsage();
    return;
  }

  const cfg = loadConfig({}, { configPath });

  switch (cmd) {
    case 'serve':
      await cmdServe(cfg);
      break;
    case 'submit':
      await cmdSubmit(cfg, rest);
      break;
    case 'status':
      await cmdStatus(cfg, rest);
      break;
    case 'list':
      await cmdList(cfg, rest);
      break;
    case 'replay':
      await cmdReplay(cfg, rest);
      break;
    default:
      console.error(`Unknown command: ${cmd}`);
      printUsage();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
