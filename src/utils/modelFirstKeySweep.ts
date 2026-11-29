import type { QuotaProvider } from './quotaTracker';
import { getKeyStatus, type KeyHealthStatus } from './keyHealthStore';

const keyModelLeaseSet = new Set<string>();

export function makeKeyModelLeaseId(
  provider: QuotaProvider,
  apiKey: string,
  model: string
): string {
  const m = (model || '*').trim() || '*';
  return `${provider}:${apiKey}:${m}`;
}

export function hasActiveKeyModelLease(
  provider: QuotaProvider,
  apiKey: string,
  model: string
): boolean {
  return keyModelLeaseSet.has(makeKeyModelLeaseId(provider, apiKey, model));
}

export function tryAcquireKeyModelLease(
  provider: QuotaProvider,
  apiKey: string,
  model: string
): boolean {
  const id = makeKeyModelLeaseId(provider, apiKey, model);
  if (keyModelLeaseSet.has(id)) {
    return false;
  }
  keyModelLeaseSet.add(id);
  return true;
}

export function releaseKeyModelLease(
  provider: QuotaProvider,
  apiKey: string,
  model: string
): void {
  keyModelLeaseSet.delete(makeKeyModelLeaseId(provider, apiKey, model));
}

export function isKeyTerminalForModel(
  provider: QuotaProvider,
  apiKey: string,
  model: string,
  isRouterDeadKey: (provider: QuotaProvider, apiKey: string) => boolean,
  now: number = Date.now()
): boolean {
  if (isRouterDeadKey(provider, apiKey)) return true;
  const persisted = getKeyStatus(provider, apiKey, model, now);
  if (persisted?.status === 'dead_key') return true;
  if (persisted?.status === 'rpd_exhausted') return true;
  const wildcard = getKeyStatus(provider, apiKey, '*', now);
  if (wildcard?.status === 'dead_key') return true;
  return false;
}

export function everyKeyTerminalOnModel(
  provider: QuotaProvider,
  keys: string[],
  model: string,
  isRouterDeadKey: (provider: QuotaProvider, apiKey: string) => boolean,
  deadIndices?: Set<number>,
  now: number = Date.now()
): boolean {
  if (keys.length === 0) return true;
  for (let i = 0; i < keys.length; i++) {
    if (deadIndices?.has(i)) continue;
    if (!isKeyTerminalForModel(provider, keys[i], model, isRouterDeadKey, now)) {
      return false;
    }
  }
  return true;
}

export function hasAnyNonTerminalKeyOnModel(
  provider: QuotaProvider,
  keys: string[],
  model: string,
  isRouterDeadKey: (provider: QuotaProvider, apiKey: string) => boolean,
  deadIndices?: Set<number>,
  now: number = Date.now()
): boolean {
  for (let i = 0; i < keys.length; i++) {
    if (deadIndices?.has(i)) continue;
    if (!isKeyTerminalForModel(provider, keys[i], model, isRouterDeadKey, now)) {
      return true;
    }
  }
  return false;
}

export interface EarliestRunnableWaitDeps {
  isRouterDeadKey: (provider: QuotaProvider, apiKey: string) => boolean;
  getRouterCooldownUntil: (provider: QuotaProvider, apiKey: string, model: string) => number;
  getRpmWaitMs: (provider: QuotaProvider, apiKey: string, model: string, now: number) => number;
  /** 0 = never used. Sweep prefers the least-recently-used healthy key. */
  getLastUsedAtMs?: (provider: QuotaProvider, apiKey: string) => number;
}

export function computeEarliestRunnableWaitMs(
  provider: QuotaProvider,
  keys: string[],
  model: string,
  deps: EarliestRunnableWaitDeps,
  deadIndices?: Set<number>,
  now: number = Date.now()
): { minWaitMs: number; hasCandidate: boolean } {
  let minWaitMs = Number.POSITIVE_INFINITY;
  let hasCandidate = false;

  for (let i = 0; i < keys.length; i++) {
    if (deadIndices?.has(i)) continue;
    const apiKey = keys[i];
    if (isKeyTerminalForModel(provider, apiKey, model, deps.isRouterDeadKey, now)) {
      continue;
    }
    hasCandidate = true;

    let keyWait = 0;
  if (hasActiveKeyModelLease(provider, apiKey, model)) {
      keyWait = Math.max(keyWait, 500);
    }

    const persisted = getKeyStatus(provider, apiKey, model, now);
    if (persisted) {
      const st: KeyHealthStatus = persisted.status;
      if (st === 'rpm_cooldown' || st === 'busy_503') {
        keyWait = Math.max(keyWait, Math.max(0, persisted.expiresAtMs - now));
      }
    }

    const routerUntil = deps.getRouterCooldownUntil(provider, apiKey, model);
    if (routerUntil > now) {
      keyWait = Math.max(keyWait, routerUntil - now);
    }

    const rpmWait = deps.getRpmWaitMs(provider, apiKey, model, now);
    if (rpmWait > 0) {
      keyWait = Math.max(keyWait, rpmWait);
    }

    if (keyWait <= 0) {
      return { minWaitMs: 0, hasCandidate: true };
    }
    if (keyWait < minWaitMs) {
      minWaitMs = keyWait;
    }
  }

  return {
    hasCandidate,
    minWaitMs: Number.isFinite(minWaitMs) ? Math.max(0, Math.ceil(minWaitMs)) : 0,
  };
}

export function sortKeyIndicesForModelSweep(
  provider: QuotaProvider,
  keys: string[],
  model: string,
  startKeyIdx: number,
  deps: EarliestRunnableWaitDeps,
  now: number = Date.now()
): number[] {
  const ordered: number[] = [];
  for (let kOffset = 0; kOffset < keys.length; kOffset++) {
    ordered.push((startKeyIdx + kOffset) % keys.length);
  }
  const n = keys.length;
  ordered.sort((a, b) => {
    const leaseA = hasActiveKeyModelLease(provider, keys[a], model) ? 1 : 0;
    const leaseB = hasActiveKeyModelLease(provider, keys[b], model) ? 1 : 0;
    if (leaseA !== leaseB) return leaseA - leaseB;
    const usedA = deps.getLastUsedAtMs?.(provider, keys[a]) ?? 0;
    const usedB = deps.getLastUsedAtMs?.(provider, keys[b]) ?? 0;
    if (usedA !== usedB) return usedA - usedB;
    const distA = (a - startKeyIdx + n) % n;
    const distB = (b - startKeyIdx + n) % n;
    return distA - distB;
  });
  return ordered;
}