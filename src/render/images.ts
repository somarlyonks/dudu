import { JSDOM } from 'jsdom';
import sharp from 'sharp';
import { PipelineError } from '../types.js';

export interface ImagePassConfig {
  maxWidth: number;
  jpegQuality: number;
  forceJpeg: boolean;
}

interface DecodedDataUri {
  mime: string;
  buffer: Buffer;
}

export function decodeImageDataUri(uri: string): DecodedDataUri | null {
  const match = uri.match(/^data:(image\/[a-z0-9.+-]+)((?:;[^,]*)*),([\s\S]*)$/i);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const params = match[2] || '';
  const isBase64 = /;base64(?:$|;)/i.test(params);
  const payload = match[3];
  try {
    const buffer = isBase64
      ? Buffer.from(payload.replace(/\s+/g, ''), 'base64')
      : Buffer.from(decodeURIComponent(payload), 'utf8');
    if (buffer.length === 0) return null;
    return { mime, buffer };
  } catch {
    return null;
  }
}

export async function transcodeImageToSafeDataUri(
  input: DecodedDataUri,
  pass: ImagePassConfig
): Promise<string> {
  const base = sharp(input.buffer, { pages: 1, limitInputPixels: 40_000_000 });
  const meta = await base.metadata();
  if (!meta.width || !meta.height) {
    throw new Error('Image has invalid dimensions');
  }

  const pipeline = sharp(input.buffer, { pages: 1, limitInputPixels: 40_000_000 })
    .rotate()
    .flatten({ background: '#ffffff' })
    .resize({ width: pass.maxWidth, withoutEnlargement: true });

  const jpegBuf = await pipeline
    .clone()
    .jpeg({ quality: pass.jpegQuality, mozjpeg: true, progressive: false })
    .toBuffer();

  const preferPng =
    !pass.forceJpeg &&
    (input.mime === 'image/png' ||
      input.mime === 'image/gif' ||
      input.mime === 'image/svg+xml');

  if (preferPng) {
    const pngBuf = await pipeline
      .clone()
      .png({ compressionLevel: 9, palette: false })
      .toBuffer();
    if (pngBuf.length <= jpegBuf.length * 1.35 && pngBuf.length <= 512 * 1024) {
      return `data:image/png;base64,${pngBuf.toString('base64')}`;
    }
  }

  return `data:image/jpeg;base64,${jpegBuf.toString('base64')}`;
}

export async function processBodyImages(
  bodyHtml: string,
  pass: ImagePassConfig
): Promise<string> {
  if (!bodyHtml.includes('<img')) return bodyHtml;

  const dom = new JSDOM(`<!DOCTYPE html><body>${bodyHtml}</body>`);
  const doc = dom.window.document;
  const imgs = Array.from(doc.body.querySelectorAll('img'));

  const cache = new Map<string, string | null>();

  for (const img of imgs) {
    const src = (img.getAttribute('src') || '').trim();
    const alt = (img.getAttribute('alt') || '').replace(/\s+/g, ' ').trim();

    let converted: string | null = null;
    if (cache.has(src)) {
      converted = cache.get(src) ?? null;
    } else {
      const decoded = decodeImageDataUri(src);
      if (decoded) {
        try {
          converted = await transcodeImageToSafeDataUri(decoded, pass);
        } catch {
          converted = null;
        }
      }
      cache.set(src, converted);
    }

    if (converted) {
      img.setAttribute('src', converted);
      img.setAttribute('alt', alt);
    } else if (alt && alt.length >= 2) {
      const p = doc.createElement('p');
      p.textContent = `[图片: ${alt}]`;
      img.replaceWith(p);
    } else {
      img.remove();
    }
  }

  return doc.body.innerHTML.trim();
}

export function buildImageQualityPasses(initialMaxWidth: number): ImagePassConfig[] {
  const w0 = Math.max(400, initialMaxWidth);
  return [
    { maxWidth: w0, jpegQuality: 82, forceJpeg: false },
    { maxWidth: Math.min(w0, 960), jpegQuality: 72, forceJpeg: true },
    { maxWidth: Math.min(w0, 760), jpegQuality: 60, forceJpeg: true },
    { maxWidth: Math.min(w0, 600), jpegQuality: 48, forceJpeg: true },
  ];
}

export function assertWithinArticleBudget(html: string, maxBytes: number): void {
  const size = Buffer.byteLength(html, 'utf8');
  if (size > maxBytes) {
    throw new PipelineError(
      'content-too-large',
      `Rendered reading HTML (${size} bytes) still exceeds budget (${maxBytes} bytes) after image degradation`
    );
  }
}
