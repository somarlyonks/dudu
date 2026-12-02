import { PipelineError } from './types.js';

export const SNAPSHOT_STRICT_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

export interface SnapshotProcessOptions {
  maxBytes: number;
  statusCode?: number;
  finalUrl?: string;
}

function extractHeadAndVisibleTextSample(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = (titleMatch?.[1] || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*)/i);
  const bodySlice = (bodyMatch?.[1] || html).slice(0, 200_000);
  const text = bodySlice
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return { title, text };
}

export function detectBlockedSnapshot(html: string, finalUrl?: string): string | null {
  const { title, text } = extractHeadAndVisibleTextSample(html);
  const lowerTitle = title.toLowerCase();
  const isShortPage = text.length < 1200;

  if (
    isShortPage &&
    (lowerTitle === 'just a moment...' ||
      lowerTitle === 'attention required! | cloudflare' ||
      lowerTitle.includes('ddos-guard') ||
      lowerTitle.includes('access denied') ||
      lowerTitle.includes('security check') ||
      /id=["'](?:cf-wrapper|challenge-running|challenge-form|turnstile-wrapper)["']/i.test(html))
  ) {
    return `anti-bot challenge page detected (title="${title}")`;
  }

  if (
    finalUrl &&
    /mp\.weixin\.qq\.com/i.test(finalUrl) &&
    isShortPage &&
    (/环境异常|当前环境异常|完成验证后即可继续访问|请在微信客户端打开链接/i.test(text) ||
      /id=["']js_verify["']/i.test(html))
  ) {
    return 'WeChat verification/anti-bot wall detected';
  }

  if (
    isShortPage &&
    /(verify you are human|are you a robot|please complete the captcha|enable javascript and cookies to continue|pardon our interruption|checking your browser before accessing|订阅后即可阅读全文|登录后查看全文|付费阅读全文|member-only story)/i.test(
      `${title} ${text}`
    )
  ) {
    return `blocked/paywall/login interstitial detected (title="${title}")`;
  }

  return null;
}

export function processAndHardenSnapshot(
  rawSnapshotHtml: string,
  options: SnapshotProcessOptions
): string {
  const byteLength = Buffer.byteLength(rawSnapshotHtml, 'utf8');
  if (byteLength > options.maxBytes) {
    throw new PipelineError(
      'content-too-large',
      `Snapshot size ${byteLength} bytes exceeds limit of ${options.maxBytes} bytes`
    );
  }

  if (options.statusCode && [401, 402, 403, 429, 451].includes(options.statusCode)) {
    throw new PipelineError('blocked', `HTTP ${options.statusCode} blocked response`);
  }

  const blockedReason = detectBlockedSnapshot(rawSnapshotHtml, options.finalUrl);
  if (blockedReason) {
    throw new PipelineError('blocked', blockedReason);
  }

  return injectSnapshotHeadCsp(rawSnapshotHtml);
}

export function injectSnapshotHeadCsp(html: string): string {
  const stripped = html.replace(
    /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"(?:content-security-policy|refresh)"|'(?:content-security-policy|refresh)'|(?:content-security-policy|refresh)(?=[\s/>]))[^>]*>/gi,
    ''
  );

  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${SNAPSHOT_STRICT_CSP}">`;

  if (/<head\b[^>]*>/i.test(stripped)) {
    return stripped.replace(/<head\b[^>]*>/i, (match) => `${match}\n${cspMeta}`);
  }
  if (/<html\b[^>]*>/i.test(stripped)) {
    return stripped.replace(/<html\b[^>]*>/i, (match) => `${match}\n<head>\n${cspMeta}\n</head>`);
  }
  if (/<!doctype\b[^>]*>/i.test(stripped)) {
    return stripped.replace(/<!doctype\b[^>]*>/i, (match) => `${match}\n<head>\n${cspMeta}\n</head>`);
  }
  return `<head>\n${cspMeta}\n</head>\n${stripped}`;
}
