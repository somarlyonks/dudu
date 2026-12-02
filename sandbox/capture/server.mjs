import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import { chromium } from 'playwright-core';
import {
  script as singleFileScript,
  hookScript as singleFileHookScript,
} from 'single-file-cli/lib/single-file-bundle.js';

const PORT = Number(process.env.CAP_PORT || 8999);
const INTERNAL_TOKEN = process.env.DUDU_INTERNAL_TOKEN || 'dudu-local-dev-token';
const PROXY_URL = process.env.PROXY_URL || 'http://proxy:3128';
const EXECUTABLE_PATH = process.env.CHROMIUM_EXECUTABLE_PATH || '/usr/bin/chromium';

const DEFAULT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let browser = null;
let browserInfo = { sandboxDisabled: false, launchCount: 0, pid: null };
let busy = false;

function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function getLaunchArgs(noSandbox) {
  const args = [
    '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-background-networking',
    '--disable-client-side-phishing-detection',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-domain-reliability',
    '--disable-extensions',
    '--disable-sync',
    '--metrics-recording-only',
    '--no-first-run',
    '--disable-gpu',
    '--disable-software-rasterizer',
  ];
  if (noSandbox) {
    args.push('--no-sandbox', '--disable-setuid-sandbox');
  }
  return args;
}

async function inspectProcesses() {
  const procs = [];
  let zombies = 0;
  try {
    const entries = await fs.readdir('/proc');
    for (const e of entries) {
      if (!/^\d+$/.test(e)) continue;
      try {
        const status = await fs.readFile(`/proc/${e}/status`, 'utf8');
        const name = (status.match(/^Name:\s+(.+)$/m) || [])[1] || '?';
        const state = (status.match(/^State:\s+(.+)$/m) || [])[1] || '?';
        if (state.startsWith('Z')) zombies++;
        procs.push({ pid: Number(e), name, state: state.split(' ')[0] });
      } catch {}
    }
  } catch {}
  return { count: procs.length, zombies, procs };
}

async function findBrowserMainPid() {
  const info = await inspectProcesses();
  const c = info.procs.find((p) => p.pid !== 1 && p.pid !== process.pid && /chrom/i.test(p.name));
  return c ? c.pid : null;
}

async function launchBrowser() {
  let noSandbox = browserInfo.sandboxDisabled;
  if (browserInfo.launchCount === 0) {
    try {
      browser = await chromium.launch({
        headless: true,
        executablePath: EXECUTABLE_PATH,
        proxy: { server: PROXY_URL, bypass: '<-loopback>' },
        args: getLaunchArgs(false),
      });
      noSandbox = false;
    } catch {
      noSandbox = true;
      browser = await chromium.launch({
        headless: true,
        executablePath: EXECUTABLE_PATH,
        proxy: { server: PROXY_URL, bypass: '<-loopback>' },
        args: getLaunchArgs(true),
      });
    }
  } else {
    browser = await chromium.launch({
      headless: true,
      executablePath: EXECUTABLE_PATH,
      proxy: { server: PROXY_URL, bypass: '<-loopback>' },
      args: getLaunchArgs(noSandbox),
    });
  }

  browserInfo = {
    sandboxDisabled: noSandbox,
    launchCount: browserInfo.launchCount + 1,
    pid: await findBrowserMainPid(),
  };
  console.log('[capture] launched browser:', JSON.stringify(browserInfo));
  return browser;
}

async function ensureBrowser() {
  if (!browser || !browser.isConnected()) {
    await launchBrowser();
  }
  return browser;
}

async function forceResetBrowser() {
  const old = browser;
  browser = null;
  if (old) {
    try {
      await Promise.race([old.close(), new Promise((r) => setTimeout(r, 2000))]);
    } catch {}
  }
  const leftover = await inspectProcesses();
  for (const p of leftover.procs) {
    if (p.pid !== 1 && p.pid !== process.pid) {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {}
    }
  }
  await new Promise((r) => setTimeout(r, 300));
  await launchBrowser();
}

function isHtmlContentType(ct) {
  if (!ct) return false;
  const first = ct.split(/[\r\n,]/)[0] || '';
  const mime = first.split(';')[0].trim().toLowerCase();
  return mime === 'text/html' || mime === 'application/xhtml+xml';
}

function isAttachmentDisposition(cd) {
  if (!cd) return false;
  return /(?:^|[,\r\n])\s*attachment\b/i.test(cd);
}

function classifyNavigationError(errMessage) {
  const msg = String(errMessage || '');
  if (
    msg.includes('ERR_TOO_MANY_REDIRECTS') ||
    msg.includes('ERR_INVALID_URL') ||
    msg.includes('ERR_TUNNEL_CONNECTION_FAILED')
  ) {
    return { errorCode: 'invalid-url', errorDetail: msg };
  }
  return { errorCode: 'fetch-failed', errorDetail: msg };
}

async function runCapture({
  url,
  timeoutMs = 60000,
  maxBytes = 50 * 1024 * 1024,
  maxRedirects = 10,
}) {
  const startedAt = Date.now();
  const b = await ensureBrowser();

  let context = null;
  let abortedReason = null;
  let totalBytes = 0;
  let redirectCount = 0;
  let mainResponseMeta = null;
  let downloadTriggered = false;
  let hardTimer = null;

  const abortWith = (errorCode, errorDetail) => {
    if (!abortedReason) abortedReason = { errorCode, errorDetail };
  };

  const hardTimeoutPromise = new Promise((_, reject) => {
    hardTimer = setTimeout(() => {
      reject(Object.assign(new Error(`capture timeout after ${timeoutMs}ms`), { isHardTimeout: true }));
    }, timeoutMs);
  });

  const jobPromise = (async () => {
    context = await b.newContext({
      viewport: { width: 1280, height: 900 },
      locale: 'zh-CN',
      userAgent: DEFAULT_UA,
      acceptDownloads: false,
      ignoreHTTPSErrors: false,
    });

    await context.addInitScript(singleFileHookScript);

    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);

    await context.route('**/*', async (route) => {
      if (abortedReason) {
        await route.abort('aborted').catch(() => {});
        return;
      }
      const req = route.request();
      try {
        const u = new URL(req.url());
        if (u.hostname.endsWith('qpic.cn') || u.hostname.endsWith('qlogo.cn')) {
          const headers = { ...req.headers(), referer: 'https://mp.weixin.qq.com/' };
          await route.continue({ headers });
          return;
        }
      } catch {}
      await route.continue();
    });

    page.on('download', async (dl) => {
      downloadTriggered = true;
      abortWith('unsupported-content', `download triggered: ${dl.suggestedFilename()}`);
      await dl.cancel().catch(() => {});
    });

    page.on('response', (res) => {
      try {
        const req = res.request();
        const status = res.status();
        const headers = res.headers();

        if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
          if (status >= 300 && status < 400) {
            redirectCount++;
            if (redirectCount > maxRedirects) {
              abortWith('invalid-url', `redirect limit exceeded (>${maxRedirects})`);
            }
            return;
          }

          mainResponseMeta = {
            url: res.url(),
            status,
            contentType: headers['content-type'] || '',
            contentDisposition: headers['content-disposition'] || '',
            proxyError: headers['x-dudu-proxy-error'] || '',
          };

          if (headers['x-dudu-proxy-error'] === 'SSRF_BLOCKED') {
            abortWith('invalid-url', `SSRF blocked by proxy for ${res.url()}`);
            return;
          }
          if ([401, 402, 403, 429, 451].includes(status)) {
            abortWith('blocked', `HTTP ${status} at ${res.url()}`);
            return;
          }
          if (status < 200 || status >= 300) {
            abortWith('fetch-failed', `HTTP ${status} at ${res.url()}`);
            return;
          }
          if (status === 204) {
            abortWith('empty-content', `HTTP 204 No Content at ${res.url()}`);
            return;
          }
          if (isAttachmentDisposition(mainResponseMeta.contentDisposition)) {
            abortWith('unsupported-content', `Content-Disposition attachment: ${mainResponseMeta.contentDisposition}`);
            return;
          }
          if (!isHtmlContentType(mainResponseMeta.contentType)) {
            abortWith('unsupported-content', `non-HTML Content-Type: ${mainResponseMeta.contentType || '(empty)'}`);
            return;
          }
        }

        const cl = Number(headers['content-length'] || 0);
        if (cl > 0) {
          totalBytes += cl;
          if (totalBytes > maxBytes) {
            abortWith('content-too-large', `cumulative response bytes exceeded ${maxBytes}`);
          }
        }
      } catch {}
    });

    let navResp = null;
    try {
      navResp = await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(Math.max(timeoutMs - 10000, 10000), 30000),
      });
    } catch (err) {
      if (abortedReason) {
        return {
          ok: false,
          ...abortedReason,
          meta: { finalUrl: mainResponseMeta?.url || url, status: mainResponseMeta?.status ?? null, elapsedMs: Date.now() - startedAt },
        };
      }
      if (downloadTriggered) {
        return {
          ok: false,
          errorCode: 'unsupported-content',
          errorDetail: 'navigation triggered attachment download',
          meta: { finalUrl: url, status: null, elapsedMs: Date.now() - startedAt },
        };
      }
      const cls = classifyNavigationError(err?.message || String(err));
      return {
        ok: false,
        ...cls,
        meta: { finalUrl: mainResponseMeta?.url || url, status: mainResponseMeta?.status ?? null, elapsedMs: Date.now() - startedAt },
      };
    }

    if (abortedReason) {
      return {
        ok: false,
        ...abortedReason,
        meta: { finalUrl: mainResponseMeta?.url || page.url(), status: mainResponseMeta?.status ?? null, elapsedMs: Date.now() - startedAt },
      };
    }

    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});

    await Promise.race([
      page.evaluate(async () => {
        const step = Math.max(window.innerHeight * 0.8, 500);
        const maxSteps = 35;
        let y = 0;
        for (let i = 0; i < maxSteps; i++) {
          const h = Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0);
          if (y >= h) break;
          y += step;
          window.scrollTo(0, y);
          await new Promise((r) => setTimeout(r, 150));
        }
        window.scrollTo(0, 0);
      }),
      new Promise((r) => setTimeout(r, 8000)),
    ]).catch(() => {});

    await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});

    if (abortedReason) {
      return {
        ok: false,
        ...abortedReason,
        meta: { finalUrl: page.url(), status: mainResponseMeta?.status ?? null, elapsedMs: Date.now() - startedAt },
      };
    }

    await page.exposeFunction('__duduSingleFileFetch', async (targetUrl, reqHeaders, docUrl) => {
      if (abortedReason) throw new Error('aborted');
      const headers = { ...(reqHeaders || {}) };
      try {
        const u = new URL(targetUrl);
        if (u.hostname.endsWith('qpic.cn') || u.hostname.endsWith('qlogo.cn')) {
          headers.referer = 'https://mp.weixin.qq.com/';
        } else if (!headers.referer && docUrl) {
          headers.referer = docUrl;
        }
      } catch {}
      const r = await context.request.get(targetUrl, { headers, timeout: 10000 });
      const buf = await r.body();
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        abortWith('content-too-large', `cumulative bytes exceeded ${maxBytes} during subresource inline`);
        throw new Error('content-too-large');
      }
      return {
        status: r.status(),
        url: r.url(),
        headers: r.headers(),
        dataBase64: buf.toString('base64'),
      };
    });

    const evalRes = await cdp.send('Runtime.evaluate', {
      expression: singleFileScript,
      returnByValue: false,
    });
    if (evalRes.exceptionDetails) {
      throw new Error(`single-file inject failed: ${evalRes.exceptionDetails.text || 'unknown error'}`);
    }

    await page.evaluate(() => {
      const nativeFetch = globalThis.fetch.bind(globalThis);
      window.singlefile.init({
        fetch: async (targetUrl, options = {}) => {
          try {
            const resp = await nativeFetch(targetUrl, options);
            if (resp && resp.ok) return resp;
          } catch {}
          const result = await globalThis.__duduSingleFileFetch(
            targetUrl,
            options.headers || {},
            window.location.href
          );
          const bin = atob(result.dataBase64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return {
            status: result.status,
            url: result.url,
            headers: new Headers(result.headers),
            arrayBuffer: async () => bytes.buffer,
          };
        },
      });
    });

    const pageData = await page.evaluate(async () => {
      return await window.singlefile.getPageData({
        blockScripts: true,
        blockAudios: true,
        blockVideos: true,
        removeFrames: true,
        removeNoScriptTags: false,
        removeAlternativeImages: true,
        removeUnusedStyles: true,
        removeUnusedFonts: true,
        removeAlternativeFonts: true,
        groupDuplicateImages: false,
        loadDeferredContent: true,
        loadDeferredContentMaxIdleTime: 1500,
        compressHTML: false,
        insertCanonicalLink: true,
      });
    });

    if (abortedReason) {
      return {
        ok: false,
        ...abortedReason,
        meta: { finalUrl: page.url(), status: mainResponseMeta?.status ?? null, elapsedMs: Date.now() - startedAt },
      };
    }

    const html = pageData?.content || '';
    return {
      ok: true,
      meta: {
        initialUrl: url,
        finalUrl: page.url(),
        title: pageData?.title || (await page.title()),
        status: mainResponseMeta?.status ?? navResp?.status() ?? 200,
        contentType: mainResponseMeta?.contentType ?? '',
        redirectCount,
        totalBytes,
        snapshotBytes: Buffer.byteLength(html, 'utf8'),
        elapsedMs: Date.now() - startedAt,
      },
      snapshotHtml: html,
    };
  })();

  try {
    return await Promise.race([jobPromise, hardTimeoutPromise]);
  } catch (err) {
    await forceResetBrowser().catch(() => {});
    if (err?.isHardTimeout) {
      return {
        ok: false,
        errorCode: 'fetch-failed',
        errorDetail: `capture timed out after ${timeoutMs}ms (browser reset)`,
        meta: { finalUrl: url, status: null, elapsedMs: Date.now() - startedAt },
      };
    }
    return {
      ok: false,
      errorCode: 'internal-error',
      errorDetail: String(err?.message || err),
      meta: { finalUrl: url, status: null, elapsedMs: Date.now() - startedAt },
    };
  } finally {
    clearTimeout(hardTimer);
    if (context) {
      await context.close().catch(() => {});
    }
  }
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
  const token = String(req.headers['x-dudu-token'] || '');
  if (!constantTimeEquals(token, INTERNAL_TOKEN)) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }

  try {
    if (req.url === '/health' && req.method === 'GET') {
      await ensureBrowser();
      const procs = await inspectProcesses();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, browser: browserInfo, procs }));
      return;
    }

    if (req.url === '/reset' && req.method === 'POST') {
      await forceResetBrowser();
      const procs = await inspectProcesses();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, browser: browserInfo, procs }));
      return;
    }

    if (req.url === '/capture' && req.method === 'POST') {
      if (busy) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, errorCode: 'internal-error', errorDetail: 'capture worker busy' }));
        return;
      }
      busy = true;
      try {
        const body = await readJsonBody(req);
        const result = await runCapture(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
      } finally {
        busy = false;
      }
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not-found' }));
  } catch (err) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, errorCode: 'internal-error', errorDetail: String(err?.message || err) }));
  }
});

await launchBrowser();
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[capture] server listening on 0.0.0.0:${PORT}, proxy=${PROXY_URL}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    server.close();
    if (browser) await browser.close().catch(() => {});
    process.exit(0);
  });
}
