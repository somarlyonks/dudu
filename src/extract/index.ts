import { Readability } from '@mozilla/readability';
import { JSDOM, VirtualConsole } from 'jsdom';
import { PipelineError, type ExtractedArticle } from '../types.js';
import {
  composeAuthor,
  normalizeBodyHref,
  parseAuthorMetadata,
  parseExplicitAbsoluteDate,
  pickQuotedTitleSegment,
  resolveCanonicalUrl,
  stripSiteNameFromTitle,
} from './normalize.js';
import { trySiteRuleExtract } from './rules.js';
import { sanitizeArticleDom } from './sanitize.js';

export interface ExtractOptions {
  finalUrl: string;
  minCjkChars?: number;
  minOtherChars?: number;
}

export function createQuietVirtualConsole(): VirtualConsole {
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (err: Error) => {
    if (err?.message?.includes('Could not parse CSS stylesheet')) {
      return;
    }
  });
  return virtualConsole;
}

export function detectTextLanguage(text: string): { lang: string; isCjk: boolean; visibleChars: number } {
  const compact = text.replace(/\s+/g, '');
  const visibleChars = compact.length;
  if (visibleChars === 0) {
    return { lang: 'en', isCjk: false, visibleChars: 0 };
  }

  const hanMatches = compact.match(/[\u4E00-\u9FFF\u3400-\u4DBF]/g) || [];
  const kanaMatches = compact.match(/[\u3040-\u30FF]/g) || [];
  const hangulMatches = compact.match(/[\uAC00-\uD7AF]/g) || [];
  const cjkCount = hanMatches.length + kanaMatches.length + hangulMatches.length;

  if (cjkCount / visibleChars >= 0.2) {
    if (kanaMatches.length > hanMatches.length * 0.25 && kanaMatches.length >= 10) {
      return { lang: 'ja', isCjk: true, visibleChars };
    }
    if (hangulMatches.length > hanMatches.length && hangulMatches.length >= 10) {
      return { lang: 'ko', isCjk: true, visibleChars };
    }
    return { lang: 'zh-CN', isCjk: true, visibleChars };
  }

  return { lang: 'en', isCjk: false, visibleChars };
}

function promoteNoscriptInlinedImages(doc: Document): void {
  for (const noscript of Array.from(doc.querySelectorAll('noscript'))) {
    const raw = noscript.textContent || noscript.innerHTML || '';
    if (!raw.includes('data:image/')) continue;
    const temp = doc.createElement('div');
    temp.innerHTML = raw;
    const inlinedImgs = Array.from(temp.querySelectorAll('img')).filter((img) =>
      (img.getAttribute('src') || '').trim().startsWith('data:image/')
    );
    if (inlinedImgs.length > 0) {
      const prev = noscript.previousElementSibling;
      const prevHasDataImg =
        prev && prev.tagName.toLowerCase() === 'img' && (prev.getAttribute('src') || '').startsWith('data:image/');
      if (!prevHasDataImg) {
        const frag = doc.createDocumentFragment();
        for (const img of inlinedImgs) frag.appendChild(img);
        noscript.replaceWith(frag);
      }
    }
  }
}

function replaceEmbedsWithPlaceholders(doc: Document, baseUrl: string): void {
  const labelMap: Record<string, string> = {
    video: '视频',
    audio: '音频',
    iframe: '嵌入内容',
    embed: '嵌入内容',
    object: '嵌入内容',
  };
  for (const el of Array.from(doc.querySelectorAll('video, audio, iframe, embed, object'))) {
    const tag = el.tagName.toLowerCase();
    const candidates = [
      el.getAttribute('src'),
      el.getAttribute('data'),
      el.getAttribute('data-src'),
      el.querySelector('source[src]')?.getAttribute('src'),
    ];
    let resolvedUrl: string | null = null;
    for (const c of candidates) {
      const norm = normalizeBodyHref(c ?? null, baseUrl);
      if (norm && (norm.startsWith('http://') || norm.startsWith('https://'))) {
        resolvedUrl = norm;
        break;
      }
    }
    if (resolvedUrl) {
      const p = doc.createElement('p');
      p.appendChild(doc.createTextNode(`[${labelMap[tag] || '媒体'}: `));
      const a = doc.createElement('a');
      a.setAttribute('href', resolvedUrl);
      a.textContent = resolvedUrl;
      p.appendChild(a);
      p.appendChild(doc.createTextNode(']'));
      el.replaceWith(p);
    }
  }
}

function normalizeCodeLineNumberTables(root: Element): void {
  const doc = root.ownerDocument;
  for (const table of Array.from(root.querySelectorAll('table'))) {
    const rows = Array.from(table.querySelectorAll('tr'));
    if (rows.length !== 1) continue;
    const cells = Array.from(rows[0].children).filter((c) => {
      const t = c.tagName.toLowerCase();
      return t === 'td' || t === 'th';
    });
    if (cells.length !== 2) continue;

    const leftText = (cells[0].textContent || '').trim();
    const leftTokens = leftText.split(/\s+/).filter(Boolean);
    const looksLikeLineNumbers =
      leftTokens.length >= 2 &&
      leftTokens.every((tok) => /^\d+$/.test(tok)) &&
      Number(leftTokens[0]) <= 10 &&
      Number(leftTokens[1]) === Number(leftTokens[0]) + 1;

    const codeContainer = cells[1].querySelector('pre, code');
    if (looksLikeLineNumbers && codeContainer) {
      const pre = doc.createElement('pre');
      const code = doc.createElement('code');
      code.textContent = (codeContainer.textContent || '').replace(/^\n+|\n+$/g, '');
      pre.appendChild(code);
      table.replaceWith(pre);
    }
  }
}

function unwrapSingleColumnLayoutTables(root: Element): void {
  const doc = root.ownerDocument;
  const tables = Array.from(root.querySelectorAll('table')).reverse();
  for (const table of tables) {
    if (table.querySelector('th, caption')) continue;
    const rows = Array.from(table.querySelectorAll('tr'));
    if (rows.length === 0) {
      table.remove();
      continue;
    }
    const maxCols = rows.reduce((max, tr) => {
      const directCells = Array.from(tr.children).filter(
        (c) => c.tagName.toLowerCase() === 'td' || c.tagName.toLowerCase() === 'th'
      ).length;
      return Math.max(max, directCells);
    }, 0);

    if (maxCols <= 1) {
      const wrapper = doc.createDocumentFragment();
      for (const tr of rows) {
        for (const cell of Array.from(tr.children)) {
          const div = doc.createElement('div');
          while (cell.firstChild) div.appendChild(cell.firstChild);
          if (div.textContent?.trim() || div.querySelector('img, svg, pre')) {
            wrapper.appendChild(div);
          }
        }
      }
      table.replaceWith(wrapper);
    }
  }
}

function normalizeHeadingHierarchy(root: Element): void {
  const doc = root.ownerDocument;
  const headings = Array.from(root.querySelectorAll('h1, h2, h3, h4, h5, h6'));
  if (headings.length === 0) return;

  const minLevel = headings.reduce((min, h) => Math.min(min, Number(h.tagName.slice(1))), 6);
  if (minLevel === 2) return;

  const shift = 2 - minLevel;
  for (const h of headings) {
    const cur = Number(h.tagName.slice(1));
    const next = Math.max(2, Math.min(6, cur + shift));
    if (next === cur) continue;
    const replacement = doc.createElement(`h${next}`);
    for (const attr of Array.from(h.attributes)) {
      replacement.setAttribute(attr.name, attr.value);
    }
    while (h.firstChild) replacement.appendChild(h.firstChild);
    h.replaceWith(replacement);
  }
}

function extractMetadataFromDoc(doc: Document, finalUrl: string): {
  siteName: string;
  author?: string;
  publishedTime?: string;
  canonicalUrl: string;
} {
  let hostname = '';
  try {
    hostname = new URL(finalUrl).hostname.replace(/^www\./i, '');
  } catch {
    hostname = '';
  }

  const canonicalHref = doc.querySelector('link[rel="canonical" i]')?.getAttribute('href');
  const canonicalUrl = resolveCanonicalUrl(finalUrl, canonicalHref);

  const siteName =
    (doc.querySelector('meta[property="og:site_name"]')?.getAttribute('content') || '').trim() ||
    (doc.querySelector('meta[name="application-name"]')?.getAttribute('content') || '').trim() ||
    hostname ||
    'web';

  // Explicit author metadata beats Readability's DOM guess: `article:author` and
  // `twitter:creator` are often profile URLs/handles (X, Medium, …) that would
  // otherwise leak into the byline as-is.
  const metadataAuthors = [
    parseAuthorMetadata(doc.querySelector('meta[name="author"]')?.getAttribute('content')),
    parseAuthorMetadata(doc.querySelector('meta[property="article:author"]')?.getAttribute('content')),
    parseAuthorMetadata(doc.querySelector('meta[name="twitter:creator"]')?.getAttribute('content')),
  ].filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  const author = composeAuthor({
    name: metadataAuthors.find((entry) => entry.name)?.name,
    handle: metadataAuthors.find((entry) => entry.handle)?.handle,
  });

  const pubCandidates = [
    doc.querySelector('meta[property="article:published_time"]')?.getAttribute('content'),
    doc.querySelector('meta[name="pubdate"]')?.getAttribute('content'),
    doc.querySelector('meta[name="publishdate"]')?.getAttribute('content'),
    doc.querySelector('meta[name="date"]')?.getAttribute('content'),
    doc.querySelector('time[datetime]')?.getAttribute('datetime'),
  ];
  let publishedTime: string | undefined;
  for (const c of pubCandidates) {
    publishedTime = parseExplicitAbsoluteDate(c);
    if (publishedTime) break;
  }

  return { siteName, author, publishedTime, canonicalUrl };
}

function hasSubstantialParagraph(root: Element): boolean {
  const blocks = root.querySelectorAll('p, li, blockquote, pre, dd, div');
  for (const el of blocks) {
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length >= 20) return true;
  }
  return false;
}

export function extractArticleFromSnapshot(
  snapshotHtml: string,
  options: ExtractOptions
): ExtractedArticle {
  const minCjkChars = options.minCjkChars ?? 120;
  const minOtherChars = options.minOtherChars ?? 250;

  const virtualConsole = createQuietVirtualConsole();
  const dom = new JSDOM(snapshotHtml, { url: options.finalUrl, virtualConsole });
  const doc = dom.window.document;

  const docMeta = extractMetadataFromDoc(doc, options.finalUrl);
  promoteNoscriptInlinedImages(doc);

  let title = '';
  let author = docMeta.author;
  let siteName = docMeta.siteName;
  let publishedTime = docMeta.publishedTime;
  let contentRoot: Element | null = null;

  const siteRule = trySiteRuleExtract(doc, options.finalUrl);
  if (siteRule) {
    title = siteRule.title;
    author = siteRule.author || author;
    siteName = siteRule.siteName || siteName;
    publishedTime = siteRule.publishedTime || publishedTime;
    contentRoot = siteRule.contentElement;
  } else {
    const clonedDoc = doc.cloneNode(true) as Document;
    replaceEmbedsWithPlaceholders(clonedDoc, options.finalUrl);
    const reader = new Readability(clonedDoc);
    const parsed = reader.parse();
    if (!parsed || !parsed.content) {
      throw new PipelineError('empty-content', 'Readability failed to extract main article content');
    }
    title = (parsed.title || doc.title || '').replace(/\s+/g, ' ').trim();
    author = author || (parsed.byline || '').replace(/\s+/g, ' ').trim() || undefined;
    siteName = (parsed.siteName || '').replace(/\s+/g, ' ').trim() || siteName;
    if (!publishedTime && parsed.publishedTime) {
      publishedTime = parseExplicitAbsoluteDate(parsed.publishedTime);
    }

    const containerDom = new JSDOM(`<!DOCTYPE html><body>${parsed.content}</body>`, {
      url: options.finalUrl,
      virtualConsole,
    });
    contentRoot = containerDom.window.document.body;
  }

  // Unwrap quoted post titles (`X 上的 <account>：“<title>” / X`).
  title = pickQuotedTitleSegment(title, siteName, options.finalUrl);
  // Strip publisher site-name wrappers (`Foo - Wikipedia`, `GitHub - org/repo: Foo`).
  title = stripSiteNameFromTitle(title, siteName, options.finalUrl);
  if (!title) {
    // Last resort: some pages (no <title>, no og:title) still expose a description.
    const description = (doc.querySelector('meta[property="og:description"]')?.getAttribute('content') || '')
      .replace(/\s+/g, ' ')
      .trim();
    title = description.length > 200 ? `${description.slice(0, 200).trimEnd()}…` : description;
  }

  if (!title) {
    throw new PipelineError('empty-content', 'Extracted article has no title');
  }

  normalizeCodeLineNumberTables(contentRoot);
  unwrapSingleColumnLayoutTables(contentRoot);
  sanitizeArticleDom(contentRoot, options.finalUrl);
  normalizeHeadingHierarchy(contentRoot);

  for (const el of Array.from(contentRoot.querySelectorAll('p, div, span, section')).reverse()) {
    if (!el.textContent?.trim() && !el.querySelector('img, svg, hr, br, pre, table')) {
      el.remove();
    }
  }

  const plainText = (contentRoot.textContent || '').replace(/\s+/g, ' ').trim();
  const { lang, isCjk, visibleChars } = detectTextLanguage(plainText);
  const minThreshold = isCjk ? minCjkChars : minOtherChars;

  if (!hasSubstantialParagraph(contentRoot) || visibleChars < minThreshold) {
    throw new PipelineError(
      'empty-content',
      `Extracted content too short (${visibleChars} visible chars, min=${minThreshold}, lang=${lang})`
    );
  }

  if (
    visibleChars < 400 &&
    /(404 not found|page not found|页面不存在|找不到该页面|该文章不存在|此内容已被删除)/i.test(
      `${title} ${plainText}`
    )
  ) {
    throw new PipelineError('empty-content', `Soft-404 content detected (title="${title}")`);
  }

  return {
    title,
    author,
    siteName,
    publishedTime,
    canonicalUrl: docMeta.canonicalUrl,
    lang,
    bodyHtml: contentRoot.innerHTML.trim(),
    textLength: visibleChars,
  };
}
