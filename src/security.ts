import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';

export function constantTimeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) {
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

export function extractHeaderToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim();
  }
  const apiKey = req.headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    return apiKey.trim();
  }
  return null;
}

export function isAuthorizedRequest(req: IncomingMessage, expectedToken: string): boolean {
  if (!expectedToken) return false;
  const presented = extractHeaderToken(req);
  if (!presented) return false;
  return constantTimeEquals(presented, expectedToken);
}

export function validateHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) return null;
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (!parsed.hostname) return null;
  return parsed.toString();
}

export function resolveInsideRoot(rootDir: string, relativePath: string): string {
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(absRoot, relativePath);
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + path.sep)) {
    throw new Error(`Path escapes root directory: ${relativePath}`);
  }
  return absTarget;
}
