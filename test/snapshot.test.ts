import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SNAPSHOT_STRICT_CSP,
  detectBlockedSnapshot,
  injectSnapshotHeadCsp,
  processAndHardenSnapshot,
} from '../src/snapshot.js';
import { PipelineError } from '../src/types.js';

test('injectSnapshotHeadCsp strips old CSP and refresh metas, prepends strict CSP, keeps <noscript>', () => {
  const raw = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src *">
  <meta http-equiv="refresh" content="0; url=https://evil.example/">
  <title>Test</title>
</head>
<body>
  <p>Hello</p>
  <noscript><img src="data:image/png;base64,AAAA" alt="fallback"></noscript>
</body>
</html>`;

  const hardened = injectSnapshotHeadCsp(raw);

  const headIdx = hardened.indexOf('<head>');
  const cspIdx = hardened.indexOf(`<meta http-equiv="Content-Security-Policy" content="${SNAPSHOT_STRICT_CSP}">`);
  const charsetIdx = hardened.indexOf('<meta charset="utf-8">');
  assert.ok(cspIdx > headIdx && cspIdx < charsetIdx, 'strict CSP must be first child of <head>');

  assert.ok(!hardened.includes('default-src *'));
  assert.ok(!/http-equiv\s*=\s*["']?refresh/i.test(hardened));

  assert.ok(hardened.includes('<noscript><img src="data:image/png;base64,AAAA" alt="fallback"></noscript>'));
});

test('processAndHardenSnapshot rejects oversized snapshots with content-too-large', () => {
  const html = `<html><head></head><body>${'a'.repeat(500)}</body></html>`;
  assert.throws(
    () => processAndHardenSnapshot(html, { maxBytes: 100 }),
    (err: unknown) => err instanceof PipelineError && err.code === 'content-too-large'
  );
});

test('detectBlockedSnapshot flags Cloudflare and WeChat verification interstitials but not long normal articles', () => {
  const cfPage = `<html><head><title>Just a moment...</title></head><body><div id="cf-wrapper">Checking your browser before accessing...</div></body></html>`;
  assert.ok(detectBlockedSnapshot(cfPage, 'https://blog.example.com/post'));

  const wxVerify = `<html><head><title>验证</title></head><body><div id="js_verify">当前环境异常，完成验证后即可继续访问</div></body></html>`;
  assert.ok(detectBlockedSnapshot(wxVerify, 'https://mp.weixin.qq.com/s/abc'));

  const normalArticle = `<html><head><title>How Cloudflare Workers Handle Traffic</title></head><body><article>${
    'This technical article explains how Cloudflare and CAPTCHA systems work in distributed edge networks. '.repeat(30)
  }</article></body></html>`;
  assert.equal(detectBlockedSnapshot(normalArticle, 'https://tech.example.com/cf'), null);
});
