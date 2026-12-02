import { PipelineError, type ExtractedArticle } from '../types.js';
import { buildImageQualityPasses, processBodyImages } from './images.js';

export const ARTICLE_STRICT_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; style-src 'unsafe-inline'; img-src data:";

export interface RenderOptions {
  maxBytes?: number;
  imageMaxWidth?: number;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const READING_STYLE = `body {
  margin: 0 auto;
  padding: 1em 1.1em;
  line-height: 1.65;
  word-wrap: break-word;
  overflow-wrap: break-word;
}
h1, h2, h3, h4, h5, h6 {
  line-height: 1.3;
  margin-top: 1.3em;
  margin-bottom: 0.5em;
}
h1 {
  margin-top: 0.2em;
  font-size: 1.55em;
}
h2 { font-size: 1.3em; }
h3 { font-size: 1.15em; }
p {
  margin: 0.8em 0;
}
hr {
  border: 0;
  border-top: 1px solid currentColor;
  opacity: 0.25;
  margin: 1.2em 0;
}
.meta {
  font-size: 0.9em;
  opacity: 0.8;
  margin: 0.35em 0;
}
a {
  word-break: break-word;
}
img {
  max-width: 100%;
  height: auto;
  display: block;
  margin: 1em auto;
}
svg {
  max-width: 100%;
  height: auto;
}
figure {
  margin: 1em 0;
  text-align: center;
}
figcaption {
  font-size: 0.88em;
  opacity: 0.8;
  margin-top: 0.4em;
}
blockquote {
  margin: 1em 0;
  padding: 0.2em 0 0.2em 1em;
  border-left: 0.2em solid currentColor;
}
pre {
  white-space: pre-wrap;
  word-wrap: break-word;
  overflow-wrap: break-word;
  padding: 0.6em 0.8em;
  border: 1px solid currentColor;
  font-family: monospace;
  font-size: 0.9em;
  line-height: 1.45;
  margin: 1em 0;
}
code {
  font-family: monospace;
  font-size: 0.92em;
}
table {
  border-collapse: collapse;
  width: 100%;
  margin: 1em 0;
  font-size: 0.92em;
}
th, td {
  border: 1px solid currentColor;
  padding: 0.35em 0.5em;
  text-align: left;
  vertical-align: top;
}
ul, ol {
  padding-left: 1.5em;
  margin: 0.8em 0;
}
li {
  margin: 0.3em 0;
}`;

function assembleReadingHtml(article: ExtractedArticle, processedBodyHtml: string): string {
  const metaParts: string[] = [article.siteName];
  if (article.author) metaParts.push(article.author);
  if (article.publishedTime) metaParts.push(article.publishedTime);

  const headMetas: string[] = [
    `<meta http-equiv="Content-Security-Policy" content="${ARTICLE_STRICT_CSP}">`,
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${escapeHtml(article.title)}</title>`,
  ];
  if (article.author) {
    headMetas.push(`<meta name="author" content="${escapeHtml(article.author)}">`);
  }
  if (article.publishedTime) {
    headMetas.push(`<meta property="article:published_time" content="${escapeHtml(article.publishedTime)}">`);
  }
  headMetas.push(`<link rel="canonical" href="${escapeHtml(article.canonicalUrl)}">`);

  const titleBlock = [
    `<h1>${escapeHtml(article.title)}</h1>`,
    `<p class="meta">${escapeHtml(metaParts.join(' · '))}</p>`,
    `<p class="meta"><a href="${escapeHtml(article.canonicalUrl)}">${escapeHtml(article.canonicalUrl)}</a></p>`,
    `<hr>`,
  ].join('\n');

  return [
    `<!DOCTYPE html>`,
    `<html lang="${escapeHtml(article.lang)}">`,
    `<head>`,
    ...headMetas,
    `<style>`,
    READING_STYLE,
    `</style>`,
    `</head>`,
    `<body>`,
    `<article>`,
    titleBlock,
    processedBodyHtml,
    `</article>`,
    `</body>`,
    `</html>`,
    ``,
  ].join('\n');
}

export async function renderReadingHtml(
  article: ExtractedArticle,
  options: RenderOptions = {}
): Promise<string> {
  const maxBytes = options.maxBytes ?? 15 * 1024 * 1024;
  const imageMaxWidth = options.imageMaxWidth ?? 1200;

  const passes = buildImageQualityPasses(imageMaxWidth);
  let lastSize = 0;

  for (const pass of passes) {
    const processedBody = await processBodyImages(article.bodyHtml, pass);
    const html = assembleReadingHtml(article, processedBody);
    lastSize = Buffer.byteLength(html, 'utf8');
    if (lastSize <= maxBytes) {
      return html;
    }
    if (!article.bodyHtml.includes('<img')) {
      break;
    }
  }

  throw new PipelineError(
    'content-too-large',
    `Rendered reading HTML (${lastSize} bytes) exceeds max limit (${maxBytes} bytes) even after image degradation`
  );
}
