import type { DuduConfig } from './config.js';
import type { CaptureResponse } from './types.js';

export interface CaptureClient {
  capture(url: string): Promise<CaptureResponse>;
  reset(): Promise<void>;
  health(): Promise<{ ok: boolean; detail?: unknown }>;
}

export class HttpCaptureClient implements CaptureClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly maxRedirects: number;

  constructor(config: DuduConfig) {
    this.baseUrl = config.sandboxUrl;
    this.token = config.sandboxToken;
    this.timeoutMs = config.captureTimeoutMs;
    this.maxBytes = config.captureMaxBytes;
    this.maxRedirects = config.captureMaxRedirects;
  }

  async capture(url: string): Promise<CaptureResponse> {
    try {
      const res = await fetch(`${this.baseUrl}/capture`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-dudu-token': this.token,
        },
        body: JSON.stringify({
          url,
          timeoutMs: this.timeoutMs,
          maxBytes: this.maxBytes,
          maxRedirects: this.maxRedirects,
        }),
        signal: AbortSignal.timeout(this.timeoutMs + 15_000),
      });

      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return {
          ok: false,
          errorCode: 'internal-error',
          errorDetail: `Capture sandbox returned non-JSON HTTP ${res.status}: ${text.slice(0, 200)}`,
        };
      }

      if (!res.ok) {
        const obj = parsed as Record<string, unknown>;
        return {
          ok: false,
          errorCode: 'internal-error',
          errorDetail: String(obj.errorDetail || obj.detail || obj.error || `HTTP ${res.status}`),
        };
      }

      return parsed as CaptureResponse;
    } catch (err) {
      return {
        ok: false,
        errorCode: 'internal-error',
        errorDetail: `Capture sandbox request failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async reset(): Promise<void> {
    const res = await fetch(`${this.baseUrl}/reset`, {
      method: 'POST',
      headers: { 'x-dudu-token': this.token },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Sandbox reset failed with HTTP ${res.status}`);
    }
  }

  async health(): Promise<{ ok: boolean; detail?: unknown }> {
    try {
      const res = await fetch(`${this.baseUrl}/health`, {
        method: 'GET',
        headers: { 'x-dudu-token': this.token },
        signal: AbortSignal.timeout(5_000),
      });
      const data = await res.json().catch(() => null);
      return { ok: res.ok, detail: data };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }
}
