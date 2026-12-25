import { describe, expect, it } from 'vitest';
import {
  getStreamRetryDelayMs,
  isAbortLikeError,
  isRetryableModelStreamError,
  STREAM_RETRY_BASE_DELAY_MS,
  STREAM_RETRY_MAX_DELAY_MS,
} from '../../src/worker/agent/stream-retry';

describe('isRetryableModelStreamError', () => {
  it('retries transient transport failures observed with opencode-go', () => {
    for (const message of [
      'Connection error.',
      'The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()',
      'fetch failed',
      'ECONNRESET: socket hang up',
      'LLM stream error',
      'HTTP 429 Too Many Requests',
      'HTTP 502 Bad Gateway',
      'stream closed before completion',
    ]) {
      expect(isRetryableModelStreamError(new Error(message))).toBe(true);
    }
  });

  it('does not retry aborts or permanent request errors', () => {
    const abort = new Error('已中止') as Error & { name: string };
    abort.name = 'AbortError';
    expect(isRetryableModelStreamError(abort)).toBe(false);
    expect(isAbortLikeError(abort)).toBe(true);
    expect(isAbortLikeError(new DOMException('aborted', 'AbortError'))).toBe(true);

    for (const message of [
      'Model not available: opencode-go/deepseek-v4.1-flash',
      'HTTP 401 Unauthorized',
      'HTTP 400 invalid_request_error',
      'maximum context length exceeded',
      'Invalid API Key',
    ]) {
      expect(isRetryableModelStreamError(new Error(message))).toBe(false);
    }
  });

  it('reads nested error codes and causes', () => {
    const err = Object.assign(new Error('terminated'), { code: 'UND_ERR_SOCKET' });
    expect(isRetryableModelStreamError(err)).toBe(true);
    const wrapped = new Error('request failed', { cause: new Error('ECONNRESET') });
    expect(isRetryableModelStreamError(wrapped)).toBe(true);
  });
});

describe('getStreamRetryDelayMs', () => {
  it('backs off exponentially and caps at the max delay', () => {
    expect(getStreamRetryDelayMs(1, () => 0)).toBe(STREAM_RETRY_BASE_DELAY_MS);
    expect(getStreamRetryDelayMs(2, () => 0)).toBe(STREAM_RETRY_BASE_DELAY_MS * 2);
    expect(getStreamRetryDelayMs(3, () => 0)).toBe(STREAM_RETRY_BASE_DELAY_MS * 4);
    expect(getStreamRetryDelayMs(10, () => 0)).toBe(STREAM_RETRY_MAX_DELAY_MS);
  });

  it('adds bounded jitter', () => {
    const base = STREAM_RETRY_BASE_DELAY_MS;
    expect(getStreamRetryDelayMs(1, () => 1)).toBeGreaterThan(base);
    expect(getStreamRetryDelayMs(1, () => 1)).toBeLessThanOrEqual(base * 1.2);
  });
});
