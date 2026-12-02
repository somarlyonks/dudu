import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { ARTICLE_STRICT_CSP, renderReadingHtml } from '../src/render/html.js';
import { decodeImageDataUri, transcodeImageToSafeDataUri } from '../src/render/images.js';
import { PipelineError, type ExtractedArticle } from '../src/types.js';

test('transcodeImageToSafeDataUri rotates EXIF, strips EXIF, composites transparent alpha onto white', async () => {
  const transparentPng = await sharp({
    create: { width: 20, height: 10, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .png()
    .toBuffer();

  const outUri = await transcodeImageToSafeDataUri(
    { mime: 'image/png', buffer: transparentPng },
    { maxWidth: 1200, jpegQuality: 82, forceJpeg: false }
  );
  assert.ok(outUri.startsWith('data:image/png;base64,') || outUri.startsWith('data:image/jpeg;base64,'));
  const decoded = decodeImageDataUri(outUri)!;
  const { data, info } = await sharp(decoded.buffer).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.channels, 3, 'output must be opaque RGB (no alpha channel)');
  assert.equal(data[0], 255);
  assert.equal(data[1], 255);
  assert.equal(data[2], 255);

  const orientedJpeg = await sharp({
    create: { width: 40, height: 20, channels: 3, background: { r: 10, g: 120, b: 200 } },
  })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();

  const rotUri = await transcodeImageToSafeDataUri(
    { mime: 'image/jpeg', buffer: orientedJpeg },
    { maxWidth: 1200, jpegQuality: 85, forceJpeg: true }
  );
  const rotDecoded = decodeImageDataUri(rotUri)!;
  const rotMeta = await sharp(rotDecoded.buffer).metadata();
  assert.equal(rotMeta.width, 20);
  assert.equal(rotMeta.height, 40);
  assert.equal(rotMeta.exif, undefined, 'EXIF must be stripped');
});

test('renderReadingHtml is byte-for-byte deterministic, obeys crengine CSS rules, and degrades broken images', async () => {
  const sampleWebp = await sharp({
    create: { width: 100, height: 60, channels: 3, background: { r: 30, g: 90, b: 180 } },
  })
    .webp()
    .toBuffer();
  const webpUri = `data:image/webp;base64,${sampleWebp.toString('base64')}`;

  const article: ExtractedArticle = {
    title: 'Deterministic Reader Test',
    author: 'Tester',
    siteName: 'Example Site',
    publishedTime: '2025-10-12',
    canonicalUrl: 'https://example.com/article',
    lang: 'en',
    textLength: 320,
    bodyHtml: `<p>Paragraph one.</p><img src="${webpUri}" alt="Sample diagram"><img src="data:image/png;base64,NOT_VALID_IMAGE" alt="Corrupted picture">`,
  };

  const html1 = await renderReadingHtml(article);
  const html2 = await renderReadingHtml(article);
  assert.equal(html1, html2, 'rendering must be strictly byte-for-byte deterministic');

  const headIdx = html1.indexOf('<head>');
  const cspIdx = html1.indexOf(`<meta http-equiv="Content-Security-Policy" content="${ARTICLE_STRICT_CSP}">`);
  assert.ok(cspIdx > headIdx && cspIdx < html1.indexOf('<meta charset="utf-8">'));

  assert.ok(html1.includes('<h1>Deterministic Reader Test</h1>'));
  assert.ok(html1.includes('Example Site · Tester · 2025-10-12'));
  assert.ok(html1.includes('<a href="https://example.com/article">https://example.com/article</a>'));

  assert.ok(!html1.includes('data:image/webp'));
  assert.ok(html1.includes('data:image/jpeg;base64,') || html1.includes('data:image/png;base64,'));

  assert.ok(html1.includes('[图片: Corrupted picture]'));

  const styleBlock = html1.match(/<style>([\s\S]*?)<\/style>/)?.[1] || '';
  assert.ok(!/display\s*:\s*(?:flex|grid)/i.test(styleBlock), 'no flex/grid');
  assert.ok(!/position\s*:\s*absolute/i.test(styleBlock), 'no position: absolute');
  assert.ok(!/var\s*\(--/i.test(styleBlock), 'no CSS variables');
  assert.ok(!/background(?:-color)?\s*:/i.test(styleBlock), 'no hardcoded background color');
  assert.ok(!/(?:^|[;\s])color\s*:/i.test(styleBlock), 'no hardcoded text color');
});

test('renderReadingHtml throws content-too-large when over byte budget even after degradation', async () => {
  const article: ExtractedArticle = {
    title: 'Huge Article',
    siteName: 'Site',
    canonicalUrl: 'https://example.com/huge',
    lang: 'en',
    textLength: 5000,
    bodyHtml: `<p>${'Long body text content. '.repeat(200)}</p>`,
  };

  await assert.rejects(
    () => renderReadingHtml(article, { maxBytes: 500 }),
    (err: unknown) => err instanceof PipelineError && err.code === 'content-too-large'
  );
});
