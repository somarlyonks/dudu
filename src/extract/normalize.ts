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

const TITLE_SEPARATORS = [' | ', ' - ', ' — ', ' – ', ' · ', ' :: ', ' » ', ' / ', '｜'];

function normalizeSiteToken(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^(https?:\/\/)?(www\.)?/, '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[()（）\[\]【】"'“”‘’]/g, '')
    .trim();
}

/**
 * Tokens that identify the *site* itself: the whole `og:site_name`, each word of
 * it (single-character brands such as `X` included), the hostname, and its
 * labels (`en.wikipedia.org` -> `wikipedia`).
 */
function titleSiteTokens(siteName: string, finalUrl: string): Set<string> {
  const tokens = new Set<string>();
  const add = (value: string, minLength: number): void => {
    const token = normalizeSiteToken(value);
    if (token.length >= minLength) tokens.add(token);
  };

  add(siteName, 3);
  for (const word of (siteName || '').split(/[^\p{L}\p{N}]+/u)) {
    add(word, 1);
  }

  try {
    const host = new URL(finalUrl).hostname.toLowerCase().replace(/^www\./, '');
    add(host, 3);
    const labels = host.split('.').filter(Boolean);
    for (const label of labels) {
      // "com"/"org" style TLDs are not site identities on their own.
      if (label.length >= 3) add(label, 3);
    }
  } catch {
    // keep whatever tokens we already have
  }

  return tokens;
}

function titleWord(userFacingWord: string): string {
  return normalizeSiteToken(userFacingWord);
}

/**
 * Strips site-name wrappers that publishers bolt onto `<title>`, e.g.
 * `Microservices - Wikipedia`, `Overview | Kubernetes`,
 * `GitHub - nodejs/node: ...`. Only segments that provably match the site's own
 * name (`og:site_name`, `application-name`, or a hostname label) are removed,
 * so legitimate subtitles (`Foo - A Bar Story`) and separators inside the title
 * survive untouched.
 */
export function stripSiteNameFromTitle(rawTitle: string, siteName: string, finalUrl: string): string {
  const candidates = titleSiteTokens(siteName, finalUrl);
  const matchesSite = (segment: string): boolean => candidates.has(normalizeSiteToken(segment));

  let title = (rawTitle || '').replace(/\s+/g, ' ').trim();
  const original = title;
  if (!title || candidates.size === 0) return title;

  let stripped = false;
  for (let guard = 0; guard < 4; guard++) {
    let changed = false;

    for (const separator of TITLE_SEPARATORS) {
      const index = title.lastIndexOf(separator);
      if (index <= 0) continue;
      const head = title.slice(0, index).trim();
      const tail = title.slice(index + separator.length).trim();
      if (head.length >= 4 && matchesSite(tail)) {
        title = head;
        changed = true;
        break;
      }
    }
    if (changed) {
      stripped = true;
      continue;
    }

    for (const separator of TITLE_SEPARATORS) {
      const index = title.indexOf(separator);
      if (index <= 0) continue;
      const head = title.slice(0, index).trim();
      const tail = title.slice(index + separator.length).trim();
      if (tail.length >= 4 && matchesSite(head)) {
        title = tail;
        changed = true;
        break;
      }
    }
    if (changed) {
      stripped = true;
      continue;
    }
    break;
  }

  // Never trade a real title for an empty or site-name-only string.
  if (!stripped || title.length < 4 || matchesSite(title)) return original;
  return title;
}

const QUOTE_DELIMITERS: Array<[string, string]> = [
  ['\u201c', '\u201d'],
  ['\u201e', '\u201c'],
  ['\u300c', '\u300d'],
  ['\u00ab', '\u00bb'],
  ['"', '"'],
];

const TITLE_MAX_CHARS = 200;

/**
 * Some publishers wrap the real post title in quotes and glue their own name in
 * front of it, e.g. `X 上的 <account>：“<post title>” / X` or
 * `<name> on X: "<post title>"`. When (and only when) the text before the quote
 * is an attribution that mentions the site's own name, the quoted segment is the
 * title readers actually want.
 *
 * Guards keep ordinary titles intact: the quoted part must be at least 8 chars
 * and at least 40% of the whole title (so `He said "no" and left - Blog` is
 * untouched), and the attribution must be separated by `:`/`：`/dash and mention
 * the site as its first or last word.
 */
export function pickQuotedTitleSegment(rawTitle: string, siteName: string, finalUrl: string): string {
  const title = (rawTitle || '').replace(/\s+/g, ' ').trim();
  if (!title) return title;

  const tokens = titleSiteTokens(siteName, finalUrl);
  if (tokens.size === 0) return title;

  for (const [open, close] of QUOTE_DELIMITERS) {
    const start = title.indexOf(open);
    if (start <= 0) continue;
    const end = title.indexOf(close, start + open.length);
    if (end <= start) continue;

    const prefix = title.slice(0, start).trim();
    const inner = title.slice(start + open.length, end).replace(/\s+/g, ' ').trim();
    if (inner.length < 8) continue;
    if (inner.length < title.length * 0.4) continue;

    const attribution = prefix.replace(/[\s:：\-–—]+$/, '').trim();
    if (attribution === prefix) continue;

    const words = attribution.split(/[\s,;·|]+/).filter(Boolean);
    if (words.length === 0) continue;
    const looksLikeAttribution =
      tokens.has(titleWord(words[0])) ||
      tokens.has(titleWord(words[words.length - 1])) ||
      tokens.has(normalizeSiteToken(attribution));
    if (!looksLikeAttribution) continue;

    return inner.length > TITLE_MAX_CHARS ? `${inner.slice(0, TITLE_MAX_CHARS).trimEnd()}…` : inner;
  }

  return title;
}

const HANDLE_PATTERN = /^@([A-Za-z0-9_]{1,30})$/;
const URL_HANDLE_PATTERN = /^@?([A-Za-z0-9_]{2,30})$/;

export interface AuthorMetadata {
  name?: string;
  handle?: string;
}

/**
 * Interprets a single author metadata value. Profile URLs (`https://x.com/eladgil`,
 * `https://medium.com/@jane`) and `@handles` become handles, everything else is a
 * display name — so `article:author`-as-URL never leaks a raw URL into the byline.
 */
export function parseAuthorMetadata(raw: string | null | undefined): AuthorMetadata | null {
  const value = (raw || '').trim();
  if (!value) return null;

  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      const segment = url.pathname.split('/').filter(Boolean).pop() || '';
      const handle = segment.match(URL_HANDLE_PATTERN);
      if (handle) return { handle: handle[1] };
      const name = segment.replace(/[-_]+/g, ' ').trim();
      return name && name.length <= 120 ? { name } : null;
    } catch {
      return null;
    }
  }

  if (value.startsWith('@')) {
    const handle = value.match(HANDLE_PATTERN);
    if (handle) return { handle: handle[1] };
  }

  return value.length <= 200 ? { name: value } : null;
}

export function composeAuthor(reference: AuthorMetadata): string | undefined {
  const name = (reference.name || '').trim();
  const handle = (reference.handle || '').trim();

  if (name && handle && !name.toLowerCase().includes(handle.toLowerCase())) {
    return `${name} (@${handle})`;
  }
  if (name) return name;
  if (handle) return `@${handle}`;
  return undefined;
}
