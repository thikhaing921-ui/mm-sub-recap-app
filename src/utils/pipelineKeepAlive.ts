type WakeLockSentinelLike = { release: () => Promise<void> };

let worker: Worker | null = null;
let wakeLock: WakeLockSentinelLike | null = null;
let holders = 0;
let nextDelayId = 1;
const delayWaiters = new Map<number, () => void>();

const WORKER_SOURCE = `
self.onmessage = (event) => {
  const data = event.data || {};
  if (data.type === 'delay') {
    const id = data.id;
    const ms = Math.max(0, Number(data.ms) || 0);
    setTimeout(() => self.postMessage({ type: 'delay', id }), ms);
  }
};
setInterval(() => self.postMessage({ type: 'tick', at: Date.now() }), 1000);
`;

function ensureWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (worker) return worker;
  try {
    const blob = new Blob([WORKER_SOURCE], { type: 'text/javascript' });
    const url = URL.createObjectURL(blob);
    const created = new Worker(url);
    URL.revokeObjectURL(url);
    created.onmessage = (event: MessageEvent<{ type?: string; id?: number }>) => {
      if (event.data?.type !== 'delay' || typeof event.data.id !== 'number') return;
      const done = delayWaiters.get(event.data.id);
      if (!done) return;
      delayWaiters.delete(event.data.id);
      done();
    };
    worker = created;
    return created;
  } catch {
    worker = null;
    return null;
  }
}

/** Delay that stays on the worker clock while a pipeline run is holding keep-alive. */
export function delayUnthrottled(ms: number): Promise<void> {
  const safeMs = Math.max(0, Math.round(ms));
  const active = holders > 0 ? ensureWorker() : null;
  if (!active) {
    return new Promise((resolve) => {
      window.setTimeout(resolve, safeMs);
    });
  }
  const id = nextDelayId++;
  return new Promise((resolve) => {
    delayWaiters.set(id, resolve);
    active.postMessage({ type: 'delay', id, ms: safeMs });
  });
}

async function requestScreenWakeLock(): Promise<void> {
  try {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
    };
    wakeLock = (await nav.wakeLock?.request('screen')) ?? null;
  } catch {
    wakeLock = null;
  }
}

export async function acquirePipelineKeepAlive(): Promise<void> {
  holders += 1;
  if (holders > 1) return;
  ensureWorker();
  await requestScreenWakeLock();
}

export async function releasePipelineKeepAlive(): Promise<void> {
  holders = Math.max(0, holders - 1);
  if (holders > 0) return;
  try {
    await wakeLock?.release();
  } catch {
    // Wake lock may already be released when the tab was hidden.
  }
  wakeLock = null;
  if (worker) {
    worker.terminate();
    worker = null;
  }
  for (const done of delayWaiters.values()) done();
  delayWaiters.clear();
}
