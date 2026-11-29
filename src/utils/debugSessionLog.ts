const DEBUG_SESSION_ID = 'e8d88a';
const INGEST_URL = 'http://127.0.0.1:7932/ingest/7f8c9617-193f-418a-b038-f10bb769562c';

export interface DebugSessionLogPayload {
  location: string;
  message: string;
  data?: Record<string, unknown>;
  hypothesisId?: string;
  runId?: string;
}

/** Dual-write debug NDJSON (ingest + local Express fallback for browser STT). */
export function debugSessionLog(payload: DebugSessionLogPayload): void {
  const body = {
    sessionId: DEBUG_SESSION_ID,
    timestamp: Date.now(),
    ...payload,
  };
  fetch(INGEST_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Debug-Session-Id': DEBUG_SESSION_ID,
    },
    body: JSON.stringify(body),
  }).catch(() => {});
  const jsonBody = JSON.stringify(body);
  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    try {
      navigator.sendBeacon(
        '/api/debug/session-log',
        new Blob([jsonBody], { type: 'application/json' })
      );
    } catch {
      // fall through to fetch
    }
  }
  fetch('/api/debug/session-log', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Debug-Session-Id': DEBUG_SESSION_ID,
    },
    body: jsonBody,
    keepalive: true,
  }).catch(() => {});
}