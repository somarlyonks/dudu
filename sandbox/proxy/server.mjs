import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';

const INTERNAL_TOKEN = process.env.DUDU_INTERNAL_TOKEN || 'dudu-local-dev-token';
let capHost = (process.env.CAP_HOST || '').trim();
let capPort = Number(process.env.CAP_PORT || 8999);
const PROXY_PORT = Number(process.env.PROXY_PORT || 3128);
const CTRL_PORT = Number(process.env.CTRL_PORT || 18990);
const INT_PREFIX = process.env.INT_SUBNET_PREFIX || '172.30.99.';
const CONNECT_TIMEOUT_MS = Number(process.env.CONNECT_TIMEOUT_MS || 15000);
const SOCKET_IDLE_TIMEOUT_MS = Number(process.env.SOCKET_IDLE_TIMEOUT_MS || 60000);

const dohCache = new Map();
const dohInFlight = new Map();

function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseIPv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const v = Number(p);
    if (v < 0 || v > 255) return null;
    num = num * 256 + v;
  }
  return num >>> 0;
}

function inCidr4(ipNum, baseStr, prefixLen) {
  const base = parseIPv4(baseStr);
  if (base === null) return false;
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ipNum & mask) === (base & mask);
}

function isForbiddenIPv4(ip) {
  const n = parseIPv4(ip);
  if (n === null) return true;
  const blockedCidrs = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ];
  return blockedCidrs.some(([b, len]) => inCidr4(n, b, len));
}

function expandIPv6(ip) {
  let addr = ip.toLowerCase();
  if (addr.includes('%')) addr = addr.split('%')[0];
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIPv4(addr.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    addr = addr.slice(0, lastColon + 1) + hi + ':' + lo;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  let groups = [];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    groups = addr.split(':');
  }
  if (groups.length !== 8) return null;
  const nums = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    nums.push(parseInt(g, 16));
  }
  return nums;
}

function isForbiddenIPv6(ip) {
  const g = expandIPv6(ip);
  if (!g) return true;
  if (g.every((v) => v === 0)) return true;
  if (g.slice(0, 7).every((v) => v === 0) && g[7] === 1) return true;
  if (g.slice(0, 5).every((v) => v === 0) && g[5] === 0xffff) {
    const v4 = `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
    return isForbiddenIPv4(v4);
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const v4 = `${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`;
    return isForbiddenIPv4(v4);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  return false;
}

function isForbiddenIP(ip) {
  const ver = net.isIP(ip);
  if (ver === 4) return isForbiddenIPv4(ip);
  if (ver === 6) return isForbiddenIPv6(ip);
  return true;
}

function isFakeIpRange(ip) {
  const ver = net.isIP(ip);
  if (ver === 4) {
    const n = parseIPv4(ip);
    return n !== null && inCidr4(n, '198.18.0.0', 15);
  }
  if (ver === 6) {
    const g = expandIPv6(ip);
    return g !== null && (g[0] & 0xfe00) === 0xfc00;
  }
  return false;
}

async function resolveViaDoH(hostname) {
  const cached = dohCache.get(hostname);
  if (cached && cached.expiresAt > Date.now()) return cached.records;
  if (dohInFlight.has(hostname)) return dohInFlight.get(hostname);
  const promise = queryDoH(hostname).finally(() => dohInFlight.delete(hostname));
  dohInFlight.set(hostname, promise);
  return promise;
}

async function queryDoH(hostname) {
  const isCnDomain =
    /\.(cn|qq\.com|weixin\.qq\.com|weixin\.com|zhihu\.com|bilibili\.com|juejin\.cn|aliyun\.com|baidu\.com|163\.com|sina\.com\.cn|douban\.com|sspai\.com|v2ex\.com)$/i.test(
      hostname
    );
  const endpoints = isCnDomain
    ? [
        (type) => `https://223.5.5.5/resolve?name=${encodeURIComponent(hostname)}&type=${type}`,
        (type) => `https://1.1.1.1/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`,
      ]
    : [
        (type) => `https://1.1.1.1/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`,
        (type) => `https://223.5.5.5/resolve?name=${encodeURIComponent(hostname)}&type=${type}`,
      ];

  let lastErr = null;
  for (const makeUrl of endpoints) {
    try {
      const [resA, resAAAA] = await Promise.all([
        fetch(makeUrl('A'), { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(4000) }),
        fetch(makeUrl('AAAA'), { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(4000) }),
      ]);
      const [jA, jAAAA] = await Promise.all([resA.json(), resAAAA.json()]);
      const records = [];
      let minTtl = 60;
      for (const ans of [...(jA.Answer || []), ...(jAAAA.Answer || [])]) {
        if (ans.type === 1 && net.isIP(ans.data) === 4) {
          records.push({ address: ans.data, family: 4 });
          if (ans.TTL) minTtl = Math.min(minTtl, ans.TTL);
        } else if (ans.type === 28 && net.isIP(ans.data) === 6) {
          records.push({ address: ans.data, family: 6 });
          if (ans.TTL) minTtl = Math.min(minTtl, ans.TTL);
        }
      }
      if (records.length > 0) {
        const ttlMs = Math.max(5, Math.min(minTtl, 120)) * 1000;
        if (dohCache.size > 1000) dohCache.clear();
        dohCache.set(hostname, { records, expiresAt: Date.now() + ttlMs });
        return records;
      }
      if (jA.Status === 3) {
        throw Object.assign(new Error(`NXDOMAIN via DoH for ${hostname}`), { code: 'DNS_FAILED' });
      }
    } catch (err) {
      if (err?.code === 'DNS_FAILED') throw err;
      lastErr = err;
    }
  }
  throw Object.assign(
    new Error(`DoH resolution failed for ${hostname}: ${lastErr?.message || 'no records'}`),
    { code: 'DNS_FAILED' }
  );
}

async function resolveAndPin(hostname) {
  const cleanHost = hostname.replace(/^\[|\]$/g, '').trim();
  if (!cleanHost) {
    throw Object.assign(new Error('empty hostname'), { code: 'SSRF_BLOCKED' });
  }

  if (net.isIP(cleanHost)) {
    if (isForbiddenIP(cleanHost)) {
      throw Object.assign(new Error(`forbidden IP literal: ${cleanHost}`), { code: 'SSRF_BLOCKED' });
    }
    return { ip: cleanHost, family: net.isIP(cleanHost) };
  }

  let records = await dns.lookup(cleanHost, { all: true, verbatim: true });
  let via = 'system-dns';
  if (records.length > 0 && records.every((r) => isFakeIpRange(r.address))) {
    records = await resolveViaDoH(cleanHost);
    via = 'doh-real-ip';
  }

  if (!records || records.length === 0) {
    throw Object.assign(new Error(`DNS returned no records for ${cleanHost}`), { code: 'DNS_FAILED' });
  }

  for (const r of records) {
    if (isForbiddenIP(r.address)) {
      throw Object.assign(
        new Error(`forbidden resolved IP ${r.address} (${via}) for ${cleanHost}`),
        { code: 'SSRF_BLOCKED' }
      );
    }
  }

  const chosen = records.find((r) => r.family === 4) || records[0];
  return { ip: chosen.address, family: chosen.family };
}

function detectBindAddresses() {
  const ifaces = os.networkInterfaces();
  const addrs = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) {
        addrs.push({ name, address: item.address });
      }
    }
  }
  const foundInt = addrs.find((a) => a.address.startsWith(INT_PREFIX));
  const foundExt = addrs.find((a) => !a.address.startsWith(INT_PREFIX));
  if (!foundInt || !foundExt) {
    return null;
  }
  return { intAddr: foundInt.address, extAddr: foundExt.address, all: addrs };
}

async function waitForInterfaces(maxWaitMs = 15000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const detected = detectBindAddresses();
    if (detected) return detected;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for dual-homed network interfaces (INT_SUBNET_PREFIX=${INT_PREFIX})`);
}

async function readJsonBody(req, maxBytes = 4096) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

const proxyServer = http.createServer(async (req, res) => {
  try {
    const targetUrl = new URL(req.url || '');
    if (targetUrl.protocol !== 'http:') {
      res.writeHead(403, { 'X-Dudu-Proxy-Error': 'SSRF_BLOCKED' });
      res.end('Only http/https allowed');
      return;
    }
    const port = Number(targetUrl.port || 80);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      res.writeHead(400);
      res.end('Invalid port');
      return;
    }

    const { ip, family } = await resolveAndPin(targetUrl.hostname);
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    headers.host = targetUrl.host;

    const upReq = http.request(
      {
        host: ip,
        family,
        port,
        method: req.method,
        path: targetUrl.pathname + targetUrl.search,
        headers,
        timeout: CONNECT_TIMEOUT_MS,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      }
    );
    upReq.on('timeout', () => upReq.destroy(new Error('upstream timeout')));
    upReq.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'X-Dudu-Proxy-Error': 'UPSTREAM_ERROR' });
      res.end(`Upstream error: ${err.message}`);
    });
    req.pipe(upReq);
  } catch (err) {
    const isSsrf = err?.code === 'SSRF_BLOCKED';
    res.writeHead(isSsrf ? 403 : 502, { 'X-Dudu-Proxy-Error': err?.code || 'PROXY_ERROR' });
    res.end(err?.message || 'Proxy error');
  }
});

proxyServer.on('connect', async (req, clientSocket, head) => {
  clientSocket.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => clientSocket.destroy());
  try {
    const raw = req.url || '';
    let host = '';
    let port = 0;
    if (raw.startsWith('[')) {
      const idx = raw.indexOf(']:');
      if (idx === -1) throw Object.assign(new Error('invalid IPv6 CONNECT target'), { code: 'BAD_REQUEST' });
      host = raw.slice(1, idx);
      port = Number(raw.slice(idx + 2));
    } else {
      const idx = raw.lastIndexOf(':');
      if (idx === -1) throw Object.assign(new Error('invalid CONNECT target'), { code: 'BAD_REQUEST' });
      host = raw.slice(0, idx);
      port = Number(raw.slice(idx + 1));
    }

    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const { ip, family } = await resolveAndPin(host);
    const upstream = net.connect({ host: ip, port, family });
    upstream.setTimeout(CONNECT_TIMEOUT_MS, () => {
      upstream.destroy(new Error('upstream connect timeout'));
    });

    upstream.once('connect', () => {
      upstream.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => upstream.destroy());
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.on('error', () => {
      try {
        if (!clientSocket.destroyed && clientSocket.writable) {
          clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        }
      } catch {}
      clientSocket.destroy();
    });
    clientSocket.on('error', () => upstream.destroy());
  } catch (err) {
    const isSsrf = err?.code === 'SSRF_BLOCKED';
    const status = isSsrf ? '403 Forbidden' : '502 Bad Gateway';
    try {
      clientSocket.write(
        `HTTP/1.1 ${status}\r\nX-Dudu-Proxy-Error: ${err?.code || 'PROXY_ERROR'}\r\n\r\n${err?.message || ''}`
      );
    } catch {}
    clientSocket.destroy();
  }
});

const { intAddr, extAddr, all } = await waitForInterfaces();
console.log('[proxy] interfaces:', JSON.stringify(all));

const ctrlServer = http.createServer(async (req, res) => {
  const token = String(req.headers['x-dudu-token'] || '');
  if (!constantTimeEquals(token, INTERNAL_TOKEN)) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }

  const pathname = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && pathname === '/_control/status') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        intAddr,
        extAddr,
        upstream: capHost ? `${capHost}:${capPort}` : null,
      })
    );
    return;
  }

  if (req.method === 'POST' && pathname === '/_control/upstream') {
    try {
      const body = await readJsonBody(req);
      const nextHost = typeof body.host === 'string' ? body.host.trim() : '';
      const nextPort = body.port !== undefined ? Number(body.port) : capPort;

      if (
        net.isIP(nextHost) !== 4 ||
        !nextHost.startsWith(INT_PREFIX) ||
        nextHost === intAddr ||
        !Number.isInteger(nextPort) ||
        nextPort < 1 ||
        nextPort > 65535
      ) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'invalid-upstream',
            detail: `host must be an IPv4 in ${INT_PREFIX}* (not ${intAddr}) and port 1..65535`,
          })
        );
        return;
      }

      capHost = nextHost;
      capPort = nextPort;
      console.log(`[proxy] upstream capture set to ${capHost}:${capPort}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, upstream: `${capHost}:${capPort}` }));
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad-request', detail: err?.message || 'invalid JSON' }));
    }
    return;
  }

  if (!capHost) {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'capture-not-configured', detail: 'Run scripts/sandbox.sh up to register capture upstream' }));
    return;
  }

  const upReq = http.request(
    {
      hostname: capHost,
      port: capPort,
      method: req.method,
      path: req.url,
      headers: { ...req.headers, host: `${capHost}:${capPort}` },
    },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    }
  );
  upReq.on('error', (err) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'capture-unreachable', detail: err.message }));
  });
  req.pipe(upReq);
});

proxyServer.listen(PROXY_PORT, intAddr, () => {
  console.log(`[proxy] forward proxy listening on ${intAddr}:${PROXY_PORT}`);
});
ctrlServer.listen(CTRL_PORT, extAddr, () => {
  console.log(
    `[proxy] control bridge listening on ${extAddr}:${CTRL_PORT} -> ${capHost ? `${capHost}:${capPort}` : '(awaiting /_control/upstream)'}`
  );
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    proxyServer.close();
    ctrlServer.close();
    process.exit(0);
  });
}
