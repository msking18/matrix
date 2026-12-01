/**
 * @fileoverview Shared HTTP stream opener and UTF-8 SSE / NDJSON line parsers
 * with cooperative `AbortSignal` cancellation for LLM adapters.
 */

import type { ProviderId } from '../../../shared-types/src/index.ts';
import { GatewayHttpError, type FetchLike } from './adapter-utils.ts';

/** Parsed SSE frame containing optional event type and decoded JSON payload. */
export interface SseJsonEvent {
  event?: string;
  data: unknown;
}

function toAbortError(signal?: AbortSignal, fallback?: unknown): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  if (fallback instanceof Error && fallback.name === 'AbortError') return fallback;
  const err = new Error(typeof signal?.reason === 'string' ? signal.reason : 'Stream aborted');
  err.name = 'AbortError';
  return err;
}

function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  try { return { ok: true, value: JSON.parse(raw) as unknown }; } catch { return { ok: false }; }
}

const DEFAULT_HEADERS_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_TIMEOUT_MS = 90_000;

function formatNetworkErr(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const c = (err as Error & { cause?: unknown }).cause;
  if (!c) return err.message;
  const code = typeof (c as { code?: unknown }).code === 'string' ? (c as { code: string }).code : '';
  const cMsg = c instanceof Error ? c.message : String(c);
  const detail = [code, cMsg].filter(Boolean).join(': ');
  return detail && detail !== err.message ? `${err.message} (${detail})` : err.message;
}

/** Issues a streaming HTTP request and validates status and response body. */
export async function openStreamResponse(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  provider: ProviderId,
  signal?: AbortSignal,
  headersTimeoutMs = DEFAULT_HEADERS_TIMEOUT_MS,
): Promise<{ body: ReadableStream<Uint8Array>; headers: Headers }> {
  const effSignal = init.signal ?? signal;
  if (effSignal?.aborted) throw toAbortError(effSignal);

  const timeoutCtrl = new AbortController();
  const timeoutErr = new GatewayHttpError(`${provider} stream request timed out after ${headersTimeoutMs}ms waiting for response headers`, 504, { retryable: true, provider });
  const timer = headersTimeoutMs > 0 ? setTimeout(() => timeoutCtrl.abort(timeoutErr), headersTimeoutMs) : undefined;
  timer?.unref?.();
  const combinedSignal = effSignal && typeof AbortSignal.any === 'function' ? AbortSignal.any([effSignal, timeoutCtrl.signal]) : effSignal ?? timeoutCtrl.signal;

  let response: Response;
  try {
    response = await fetchFn(url, { ...init, signal: combinedSignal });
  } catch (err) {
    if (timeoutCtrl.signal.aborted && !effSignal?.aborted) throw timeoutErr;
    if (effSignal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw toAbortError(effSignal, err);
    throw new GatewayHttpError(`${provider} stream network error: ${formatNetworkErr(err)}`, 504, { retryable: true, provider });
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new GatewayHttpError(`${provider} HTTP ${response.status}: ${bodyText || response.statusText}`, response.status, { provider, bodyText });
  }
  if (!response.body) throw new GatewayHttpError(`${provider} stream response missing body`, 502, { retryable: true, provider });
  return { body: response.body, headers: response.headers };
}

function readChunkWithAbort(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal, idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS) {
  if (!signal && idleTimeoutMs <= 0) return reader.read();
  if (signal?.aborted) return Promise.reject(toAbortError(signal));
  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => finish(() => { void reader.cancel().catch(() => {}); reject(toAbortError(signal)); });
    const timer = idleTimeoutMs > 0 ? setTimeout(() => finish(() => {
      void reader.cancel().catch(() => {});
      reject(new GatewayHttpError(`stream timed out after ${idleTimeoutMs}ms with no data`, 504, { retryable: true }));
    }), idleTimeoutMs) : undefined;
    timer?.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    reader.read().then((res) => finish(() => resolve(res)), (err) => finish(() => reject(err)));
  });
}

async function* readTextLines(body: ReadableStream<Uint8Array>, signal?: AbortSignal, idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS): AsyncGenerator<string> {
  if (signal?.aborted) throw toAbortError(signal);
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let completed = false;
  try {
    while (true) {
      const { value, done } = await readChunkWithAbort(reader, signal, idleTimeoutMs);
      if (signal?.aborted) throw toAbortError(signal);
      if (done) { completed = true; break; }
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n');
      buffer = parts.pop() ?? '';
      for (const line of parts) yield line.replace(/\r$/, '');
    }
    buffer += decoder.decode();
    if (buffer.length > 0) for (const line of buffer.split('\n')) yield line.replace(/\r$/, '');
  } finally {
    if (!completed) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function flushSseEvent(event: string | undefined, dataLines: string[]): SseJsonEvent | undefined {
  if (dataLines.length === 0) return undefined;
  const payload = dataLines.join('\n').trim();
  if (!payload || payload === '[DONE]') return undefined;
  const parsed = tryParseJson(payload);
  return parsed.ok ? { ...(event ? { event } : {}), data: parsed.value } : undefined;
}

/** Incrementally parses UTF-8 Server-Sent Events into `{ event?, data }` JSON frames. */
export async function* parseSseJsonLines(body: ReadableStream<Uint8Array>, signal?: AbortSignal, idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS): AsyncGenerator<SseJsonEvent> {
  let currentEvent: string | undefined;
  let dataLines: string[] = [];
  const flush = () => {
    const evt = flushSseEvent(currentEvent, dataLines);
    currentEvent = undefined;
    dataLines = [];
    return evt;
  };
  for await (const line of readTextLines(body, signal, idleTimeoutMs)) {
    if (line === '') { const evt = flush(); if (evt) yield evt; continue; }
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      const evt = flush();
      if (evt) yield evt;
      currentEvent = line.slice(6).trim() || undefined;
    } else if (line.startsWith('data:')) {
      const raw = line.slice(5);
      const val = raw.startsWith(' ') ? raw.slice(1) : raw;
      if (dataLines.length > 0) {
        const joined = dataLines.join('\n').trim();
        if (joined === '[DONE]' || tryParseJson(joined).ok) { const evt = flush(); if (evt) yield evt; }
      }
      dataLines.push(val);
    }
  }
  const trailing = flush();
  if (trailing) yield trailing;
}

/** Incrementally parses UTF-8 newline-delimited JSON (NDJSON) objects safely. */
export async function* parseNdjsonLines(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<unknown> {
  for await (const line of readTextLines(body, signal)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = tryParseJson(trimmed);
    if (parsed.ok) yield parsed.value;
  }
}
