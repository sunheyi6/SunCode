/**
 * Retry helpers for transient model-stream failures.
 *
 * The opencode-go gateway occasionally drops a streaming connection mid-response
 * ("Connection error", "socket connection was closed unexpectedly", 429/5xx).
 * Those failures are transient transport problems, not task failures: retrying
 * the same request with the existing context recovers without restarting the run.
 */

/** Total model-stream attempts per turn (1 initial + MAX_STREAM_RETRIES retries). */
export const STREAM_MAX_RETRIES = 3;

/** Base delay before the first retry; doubles per attempt. */
export const STREAM_RETRY_BASE_DELAY_MS = 1_000;
export const STREAM_RETRY_MAX_DELAY_MS = 15_000;

const NON_RETRYABLE_PATTERNS: readonly RegExp[] = [
  /invalid[_\s-]?request/i,
  /context[_\s-]?length/i,
  /maximum context/i,
  /model not available/i,
  /api[_\s-]?key/i,
  /\bunauthori[sz]ed\b/i,
  /\bforbidden\b/i,
  /\bHTTP 40[0134]\b/i,
  /\b400\b.*(bad request|invalid)/i,
];

const RETRYABLE_PATTERNS: readonly RegExp[] = [
  /socket connection was closed/i,
  /connection error/i,
  /\bconnection (reset|closed|refused|aborted)\b/i,
  /other side closed/i,
  /\bsocket hang up\b/i,
  /\bECONNRESET\b/i,
  /\bECONNREFUSED\b/i,
  /\bETIMEDOUT\b/i,
  /\bEAI_AGAIN\b/i,
  /\bEPIPE\b/i,
  /\bUND_ERR/i,
  /\bfetch failed\b/i,
  /\bfailed to fetch\b/i,
  /network (error|timeout)/i,
  /\bterminated\b/i,
  /\bLLM stream error\b/i,
  /\bstream (error|closed|interrupted)\b/i,
  /\btimed? ?out\b/i,
  /\bHTTP (408|409|425|429|500|502|503|504|520|521|522|523|524|529)\b/i,
  /\b(429|500|502|503|504|520|521|522|523|524|529) (too many|internal|bad gateway|service|gateway|overloaded)/i,
  /overloaded/i,
  /rate[_\s-]?limit/i,
  /too many requests/i,
];

/** True for user-requested cancellation; never retried. */
export function isAbortLikeError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'object') {
    const named = error as { name?: unknown; code?: unknown };
    if (typeof named.name === 'string' && /^Abort/i.test(named.name)) return true;
    if (typeof named.code === 'string' && /^ABORT/i.test(named.code)) return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /已中止|\baborted\b|\bAbortError\b/i.test(message);
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    const cause = (error as { cause?: unknown }).cause;
    const causeText = cause instanceof Error ? ` ${cause.message}` : '';
    return `${error.name}: ${error.message}${typeof code === 'string' ? ` (${code})` : ''}${causeText}`;
  }
  return String(error ?? '');
}

/** Classify whether an error thrown while opening/reading a model stream is worth retrying. */
export function isRetryableModelStreamError(error: unknown): boolean {
  if (!error || isAbortLikeError(error)) return false;
  const message = errorText(error);
  if (!message.trim()) return false;
  if (NON_RETRYABLE_PATTERNS.some((pattern) => pattern.test(message))) return false;
  if (RETRYABLE_PATTERNS.some((pattern) => pattern.test(message))) return true;
  // Unknown transport-ish failure: prefer a bounded retry over crashing the whole task.
  return /error/i.test(message) && !/\b(parse|syntax|schema|validation)\b/i.test(message);
}

/** Exponential backoff with small jitter for retry number `retryNumber` (1-based). */
export function getStreamRetryDelayMs(
  retryNumber: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, retryNumber - 1);
  const base = Math.min(STREAM_RETRY_MAX_DELAY_MS, STREAM_RETRY_BASE_DELAY_MS * 2 ** exponent);
  const jitter = Math.floor(base * 0.2 * random());
  return base + jitter;
}

/** Abort-aware sleep used between stream retries. */
export function waitForStreamRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('已中止') as Error & { name: string };
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      const err = new Error('已中止') as Error & { name: string };
      err.name = 'AbortError';
      reject(err);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
