export interface StreamProgressEvent {
  type?: 'progress' | 'result' | 'error';
  stage?: string;
  message?: string;
  waitSec?: number;
  model?: string;
}

export interface ApiErrorPayload {
  status?: number;
  code?: string;
  error?: string;
  errorMm?: string;
  detail?: string;
  rateLimitUrl?: string;
  [key: string]: unknown;
}

export class StructuredApiError extends Error {
  public readonly status: number;
  public readonly payload: ApiErrorPayload;

  constructor(message: string, status: number, payload: ApiErrorPayload = {}) {
    super(message);
    this.name = 'StructuredApiError';
    this.status = status;
    this.payload = payload;
  }
}

export function extractApiErrorPayload(err: unknown): ApiErrorPayload | undefined {
  if (err instanceof StructuredApiError) {
    return err.payload;
  }
  if (err && typeof err === 'object' && 'payload' in err) {
    const p = (err as { payload?: ApiErrorPayload }).payload;
    if (p && typeof p === 'object') return p;
  }
  return undefined;
}

export function extractRateLimitUrl(
  payload?: ApiErrorPayload,
  messageText?: string
): string | undefined {
  if (payload?.rateLimitUrl && typeof payload.rateLimitUrl === 'string') {
    return payload.rateLimitUrl;
  }
  const combined = `${payload?.error || ''} ${payload?.errorMm || ''} ${payload?.detail || ''} ${messageText || ''}`;
  if (combined.includes('ai.dev/rate-limit')) {
    return 'https://ai.dev/rate-limit';
  }
  if (
    payload?.code === 'DAILY_QUOTA_EXCEEDED' ||
    payload?.code === 'QUOTA_EXCEEDED'
  ) {
    return 'https://ai.dev/rate-limit';
  }
  return undefined;
}

/**
 * Fetch wrapper supporting server NDJSON live progress streams (e.g. Free Tier 429 countdowns)
 * as well as standard JSON responses.
 */
export async function fetchWithProgress<T = Record<string, unknown>>(
  url: string,
  init: RequestInit = {},
  onProgress?: (message: string, event: StreamProgressEvent) => void
): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has('x-progress-stream')) {
    headers.set('x-progress-stream', '1');
  }

  const res = await fetch(url, {
    ...init,
    headers,
  });

  const contentType = (res.headers.get('content-type') || '').toLowerCase();

  if (contentType.includes('ndjson') && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let resultData: T | undefined;
    let hasResult = false;

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      const evtType = parsed.type;
      if (evtType === 'progress') {
        if (parsed.stage === 'heartbeat') {
          return;
        }
        const msg = typeof parsed.message === 'string' ? parsed.message : '';
        if (msg) {
          onProgress?.(msg, parsed as StreamProgressEvent);
        }
        return;
      }

      if (evtType === 'error') {
        const errPayload = (parsed.error && typeof parsed.error === 'object'
          ? parsed.error
          : { error: String(parsed.error || 'Request failed') }) as ApiErrorPayload;
        const status = Number(parsed.status) || Number(errPayload.status) || 500;
        throw new StructuredApiError(
          String(errPayload.error || 'Request failed'),
          status,
          errPayload
        );
      }

      if (evtType === 'result') {
        const status = Number(parsed.status) || 200;
        if (status >= 400) {
          const errPayload = (parsed.data && typeof parsed.data === 'object'
            ? parsed.data
            : {}) as ApiErrorPayload;
          throw new StructuredApiError(
            String(errPayload.error || `Request failed (${status})`),
            status,
            errPayload
          );
        }
        resultData = parsed.data as T;
        hasResult = true;
      }
    };

    const abortHandler = () => {
      reader.cancel().catch(() => {});
    };
    init.signal?.addEventListener('abort', abortHandler, { once: true });

    try {
      while (true) {
        if (init.signal?.aborted) {
          throw new DOMException('Request aborted', 'AbortError');
        }
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          processLine(line);
        }
      }

      buffer += decoder.decode();
      if (buffer.trim()) {
        processLine(buffer);
      }

      if (init.signal?.aborted) {
        throw new DOMException('Request aborted', 'AbortError');
      }

      if (!hasResult) {
        throw new StructuredApiError(
          'Server stream ended unexpectedly without a final response.',
          502,
          { code: 'STREAM_INCOMPLETE' }
        );
      }

      return resultData as T;
    } finally {
      init.signal?.removeEventListener('abort', abortHandler);
      reader.releaseLock();
    }
  }

  // Standard JSON response fallback
  const rawText = await res.text();
  let data: Record<string, unknown> = {};
  if (rawText) {
    try {
      data = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      data = { error: rawText };
    }
  }

  if (!res.ok) {
    const errPayload = data as ApiErrorPayload;
    throw new StructuredApiError(
      String(errPayload.error || `Request failed (${res.status})`),
      res.status,
      errPayload
    );
  }

  return data as T;
}
