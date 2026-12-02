const TRACKING_PARAM_PREFIXES = ['utm_', 'ga_', 'pk_', 'mtm_', 'hsa_', 'mc_', '_hs'];

const TRACKING_PARAM_EXACT = new Set([
  'fbclid',
  'gclid',
  'gbraid',
  'wbraid',
  'dclid',
  'msclkid',
  'yclid',
  'igshid',
  'spm',
  'scm',
  'from',
  'isappinstalled',
  'chksm',
  'scene',
  'subscene',
  'clicktime',
  'enterid',
  'sessionid',
  'ascene',
  'fasttmpl_type',
  'fasttmpl_fullversion',
  'fasttmpl_flag',
  'realreporttime',
  'devicetype',
  'version',
  'nettype',
  'abtest_cookie',
  'wx_header',
  'poc_token',
  'ref',
  'ref_src',
  'ref_url',
  'source',
  'ved',
  'ei',
  's',
  'si',
  'feature',
]);

export function stripTrackingParams(url: URL, stripFragment = false): URL {
  const cleaned = new URL(url.toString());
  if (stripFragment) {
    cleaned.hash = '';
  }
  const toDelete: string[] = [];
  for (const key of cleaned.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (
      TRACKING_PARAM_EXACT.has(lower) ||
      TRACKING_PARAM_PREFIXES.some((prefix) => lower.startsWith(prefix))
    ) {
      toDelete.push(key);
    }
  }
  for (const key of toDelete) {
    cleaned.searchParams.delete(key);
  }
  return cleaned;
}

export function resolveCanonicalUrl(finalUrl: string, canonicalAttr?: string | null): string {
  let finalParsed: URL;
  try {
    finalParsed = new URL(finalUrl);
  } catch {
    return finalUrl;
  }

  let chosen = finalParsed;
  if (canonicalAttr && canonicalAttr.trim()) {
    try {
      const candidate = new URL(canonicalAttr.trim(), finalParsed);
      if (
        (candidate.protocol === 'http:' || candidate.protocol === 'https:') &&
        candidate.origin === finalParsed.origin
      ) {
        chosen = candidate;
      }
    } catch {
    }
  }

  return stripTrackingParams(chosen, true).toString();
}

export function normalizeBodyHref(rawHref: string | null, baseUrl: string): string | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('#')) {
    return trimmed;
  }
  if (/^mailto:/i.test(trimmed)) {
    return trimmed;
  }

  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return null;
    }
    return stripTrackingParams(resolved, false).toString();
  } catch {
    return null;
  }
}

export function parseExplicitAbsoluteDate(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if (!s) return undefined;

  if (
    /(ago|yesterday|today|just now|分钟前|小时前|天前|周前|个月前|年前|刚刚|昨天|前天|今天)/i.test(s)
  ) {
    return undefined;
  }

  if (/^\d{10}$/.test(s)) {
    const ms = Number(s) * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime()) && d.getUTCFullYear() >= 1995 && d.getUTCFullYear() <= 2100) {
      return d.toISOString().slice(0, 10);
    }
    return undefined;
  }

  const ymd = s.match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    if (year >= 1995 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  if (/\b(199\d|20\d{2}|2100)\b/.test(s)) {
    const parsed = Date.parse(s);
    if (!Number.isNaN(parsed)) {
      const d = new Date(parsed);
      return d.toISOString().slice(0, 10);
    }
  }

  return undefined;
}
