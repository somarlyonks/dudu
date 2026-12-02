export const ERROR_CODES = [
  'invalid-url',
  'fetch-failed',
  'blocked',
  'unsupported-content',
  'empty-content',
  'content-too-large',
  'internal-error',
  'interrupted',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export type JobStatus =
  | 'queued'
  | 'capturing'
  | 'extracting'
  | 'rendering'
  | 'published'
  | 'duplicate'
  | 'failed';

export type TerminalJobStatus = 'published' | 'duplicate' | 'failed';

export interface JobRecord {
  id: string;
  url: string;
  final_url: string | null;
  status: JobStatus;
  error_code: ErrorCode | null;
  error_detail: string | null;
  article_path: string | null;
  snapshot_path: string | null;
  content_sha256: string | null;
  content_chars: number | null;
  title: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface CaptureSuccess {
  ok: true;
  meta: {
    initialUrl: string;
    finalUrl: string;
    title: string;
    status: number;
    contentType: string;
    redirectCount: number;
    totalBytes: number;
    snapshotBytes: number;
    elapsedMs: number;
  };
  snapshotHtml: string;
}

export interface CaptureFailure {
  ok: false;
  errorCode: ErrorCode;
  errorDetail: string;
  meta?: {
    finalUrl?: string;
    status?: number | null;
    elapsedMs?: number;
  };
}

export type CaptureResponse = CaptureSuccess | CaptureFailure;

export interface ExtractedArticle {
  title: string;
  author?: string;
  siteName: string;
  publishedTime?: string;
  canonicalUrl: string;
  lang: string;
  bodyHtml: string;
  textLength: number;
}

export class PipelineError extends Error {
  readonly code: ErrorCode;
  readonly detail: string;

  constructor(code: ErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'PipelineError';
    this.code = code;
    this.detail = detail;
  }
}
