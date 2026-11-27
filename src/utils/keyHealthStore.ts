import { QuotaProvider, getKeyFingerprint } from './quotaTracker';

export type KeyHealthStatus =
  | 'rpm_cooldown'
  | 'rpd_exhausted'
  | 'busy_503'
  | 'dead_key';

export interface KeyHealthEntry {
  provider: QuotaProvider;
  keyFingerprint: string;
  model: string;
  status: KeyHealthStatus;
  expiresAtMs: number;
  updatedAtMs: number;
  detail?: string;
}

export interface KeyModelHealthSnapshot {
  model: string;
  status: KeyHealthStatus | 'ready';
  remainingSec: number;
  detail?: string;
}

export interface KeyPoolItemHealthSnapshot {
  keyFingerprint: string;
  overallStatus: KeyHealthStatus | 'ready';
  soonestCooldownSec: number;
  models: Record<string, KeyModelHealthSnapshot>;
}

export interface PoolHealthSnapshot {
  provider: QuotaProvider;
  totalKeys: number;
  readyKeys: number;
  coolingKeys: number;
  rpdExhaustedKeys: number;
  busyKeys: number;
  deadKeys: number;
  soonestTransientWaitSec: number;
  soonestRpdWaitSec: number;
  keys: KeyPoolItemHealthSnapshot[];
}

export function formatRemainingDurationLabel(seconds: number): string {
  const sec = Math.max(0, Math.ceil(seconds));
  if (sec >= 3600) {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return `${h}h ${m}m`;
  }
  if (sec >= 60) {
    const m = Math.floor(sec / 60);
    const remS = sec % 60;
    return remS > 0 ? `${m}m ${remS}s` : `${m}m`;
  }
  return `${sec}s`;
}

interface KeyHealthStorePayload {
  version: 1;
  entries: Record<string, KeyHealthEntry>;
}

const KEY_HEALTH_STORAGE_KEY = 'mm_sub_key_health_v1';
const DEFAULT_RPM_COOLDOWN_MS = 65_000;
const MIN_RPM_COOLDOWN_MS = 15_000;
const MAX_RPM_COOLDOWN_MS = 180_000;
const BUSY_503_COOLDOWN_MS = 20_000;
const MIN_RPD_COOLDOWN_MS = 12 * 60 * 60 * 1000; // 12 hours minimum
const DEAD_KEY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (cleared on key edit/reset)

function makeEntryStorageKey(
  provider: QuotaProvider,
  keyFingerprint: string,
  model: string
): string {
  return `${provider}|${keyFingerprint}|${model || '*'}`;
}

function getPacificTimeParts(ms: number): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date(ms));
    const num = (type: string, fallback: number): number => {
      const val = Number(parts.find((p) => p.type === type)?.value);
      return Number.isFinite(val) ? val : fallback;
    };
    return {
      year: num('year', 2026),
      month: num('month', 1),
      day: num('day', 1),
      hour: num('hour', 0) % 24,
      minute: num('minute', 0),
      second: num('second', 0),
    };
  } catch {
    // Fallback to fixed PST (UTC-8) if Intl timezone data is unavailable
    const pst = new Date(ms - 8 * 60 * 60 * 1000);
    return {
      year: pst.getUTCFullYear(),
      month: pst.getUTCMonth() + 1,
      day: pst.getUTCDate(),
      hour: pst.getUTCHours(),
      minute: pst.getUTCMinutes(),
      second: pst.getUTCSeconds(),
    };
  }
}

/**
 * Computes the next Google Gemini Daily RPD reset timestamp (Midnight Pacific Time,
 * `America/Los_Angeles` 00:00 — handling both PST UTC-8 and PDT UTC-7), floored at +12 hours.
 */
export function computeNextPacificMidnightOr12hExpiryMs(now: number = Date.now()): number {
  const ptNow = getPacificTimeParts(now);
  // Start with PST (UTC-8) guess for next local Pacific midnight, then correct DST (±1h) & sub-hour offset
  let candidateUtcMs = Date.UTC(ptNow.year, ptNow.month - 1, ptNow.day + 1, 8, 0, 0, 0);
  const check = getPacificTimeParts(candidateUtcMs);
  if (check.hour === 1) {
    candidateUtcMs -= 60 * 60 * 1000; // PDT (UTC-7): midnight PT is 07:00 UTC
  } else if (check.hour === 23) {
    candidateUtcMs += 60 * 60 * 1000; // PST transition: midnight PT is 08:00 UTC
  }
  const verify = getPacificTimeParts(candidateUtcMs);
  candidateUtcMs -= (verify.minute * 60 + verify.second) * 1000;
  return Math.max(candidateUtcMs, now + MIN_RPD_COOLDOWN_MS);
}

export function computeNextUtcMidnightOr12hExpiryMs(now: number = Date.now()): number {
  return computeNextPacificMidnightOr12hExpiryMs(now);
}

export function isExplicitDailyRpdText(
  msg: string,
  retryAfterSec?: number
): boolean {
  if (typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > 180) {
    return true;
  }
  const lower = (msg || '').toLowerCase();
  const isQuotaOr429 =
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    lower.includes('quota') ||
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('ratelimitreached');

  if (
    lower.includes('per day') ||
    lower.includes('per-day') ||
    lower.includes('per_day') ||
    lower.includes('perday') ||
    lower.includes('daily') ||
    lower.includes('requestsperday')
  ) {
    return true;
  }

  return (
    isQuotaOr429 &&
    (lower.includes('limit: 0') ||
      lower.includes('limit:0') ||
      /"quotaValue"\s*:\s*"0"/.test(msg) ||
      lower.includes('free_tier_requests, limit: 0'))
  );
}

function loadStore(now: number = Date.now()): KeyHealthStorePayload {
  const empty: KeyHealthStorePayload = { version: 1, entries: {} };
  if (typeof localStorage === 'undefined') {
    return empty;
  }
  try {
    const raw = localStorage.getItem(KEY_HEALTH_STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<KeyHealthStorePayload>;
    if (!parsed || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') {
      return empty;
    }

    const activeEntries: Record<string, KeyHealthEntry> = {};
    let pruned = false;
    for (const [k, entry] of Object.entries(parsed.entries)) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof entry.expiresAtMs === 'number' &&
        entry.expiresAtMs > now
      ) {
        activeEntries[k] = entry;
      } else {
        pruned = true;
      }
    }

    const result: KeyHealthStorePayload = { version: 1, entries: activeEntries };
    if (pruned) {
      saveStore(result);
    }
    return result;
  } catch {
    return empty;
  }
}

function saveStore(store: KeyHealthStorePayload): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(KEY_HEALTH_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore storage quota errors
  }
}

export interface MarkKeyStatusInput {
  provider: QuotaProvider;
  apiKey: string;
  model: string;
  status: KeyHealthStatus;
  retryAfterSec?: number;
  ttlMs?: number;
  detail?: string;
}

export function markKeyStatus(input: MarkKeyStatusInput): KeyHealthEntry | null {
  const cleanKey = (input.apiKey || '').trim();
  if (!cleanKey) return null;

  const now = Date.now();
  const fp = getKeyFingerprint(input.provider, cleanKey);
  const targetModel = input.status === 'dead_key' ? '*' : (input.model || '*').trim() || '*';

  let expiresAtMs: number;
  if (typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0) {
    expiresAtMs = now + input.ttlMs;
  } else if (input.status === 'rpm_cooldown') {
    const clampedMs =
      typeof input.retryAfterSec === 'number' &&
      Number.isFinite(input.retryAfterSec) &&
      input.retryAfterSec > 0
        ? Math.min(
            MAX_RPM_COOLDOWN_MS,
            Math.max(MIN_RPM_COOLDOWN_MS, Math.ceil(input.retryAfterSec) * 1000)
          )
        : DEFAULT_RPM_COOLDOWN_MS;
    expiresAtMs = now + clampedMs;
  } else if (input.status === 'rpd_exhausted') {
    expiresAtMs = computeNextPacificMidnightOr12hExpiryMs(now);
  } else if (input.status === 'busy_503') {
    expiresAtMs = now + BUSY_503_COOLDOWN_MS;
  } else {
    expiresAtMs = now + DEAD_KEY_TTL_MS;
  }

  const entry: KeyHealthEntry = {
    provider: input.provider,
    keyFingerprint: fp,
    model: targetModel,
    status: input.status,
    expiresAtMs,
    updatedAtMs: now,
    detail: input.detail ? String(input.detail).slice(0, 180) : undefined,
  };

  const store = loadStore(now);
  store.entries[makeEntryStorageKey(input.provider, fp, targetModel)] = entry;
  saveStore(store);
  return entry;
}

export function getKeyStatus(
  provider: QuotaProvider,
  apiKey: string,
  model: string,
  now: number = Date.now()
): KeyHealthEntry | null {
  const cleanKey = (apiKey || '').trim();
  if (!cleanKey) return null;

  const fp = getKeyFingerprint(provider, cleanKey);
  const store = loadStore(now);

  // Key-wide dead_key ('*') takes precedence across all models
  const wildcardEntry = store.entries[makeEntryStorageKey(provider, fp, '*')];
  if (wildcardEntry && wildcardEntry.expiresAtMs > now) {
    return wildcardEntry;
  }

  const cleanModel = (model || '*').trim() || '*';
  const modelEntry = store.entries[makeEntryStorageKey(provider, fp, cleanModel)];
  if (modelEntry && modelEntry.expiresAtMs > now) {
    return modelEntry;
  }

  return null;
}

export function clearKeyHealth(provider?: QuotaProvider, apiKey?: string): void {
  const now = Date.now();
  if (!provider) {
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem(KEY_HEALTH_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
    return;
  }

  const store = loadStore(now);
  const targetFp = apiKey && apiKey.trim() ? getKeyFingerprint(provider, apiKey.trim()) : null;

  for (const [storageKey, entry] of Object.entries(store.entries)) {
    if (entry.provider !== provider) continue;
    if (targetFp && entry.keyFingerprint !== targetFp) continue;
    delete store.entries[storageKey];
  }
  saveStore(store);
}

export function getPoolHealthSnapshot(
  provider: QuotaProvider,
  keys: string[],
  models: readonly string[],
  now: number = Date.now()
): PoolHealthSnapshot {
  const uniqueKeys = Array.from(new Set(keys.map((k) => k.trim()).filter(Boolean)));
  const modelList = models.length > 0 ? [...models] : ['*'];

  let readyKeys = 0;
  let coolingKeys = 0;
  let rpdExhaustedKeys = 0;
  let busyKeys = 0;
  let deadKeys = 0;
  let soonestTransientWaitSec = 0;
  let soonestRpdWaitSec = 0;

  const keySnapshots: KeyPoolItemHealthSnapshot[] = uniqueKeys.map((key) => {
    const fp = getKeyFingerprint(provider, key);
    const modelMap: Record<string, KeyModelHealthSnapshot> = {};

    let hasReadyModel = false;
    let isDead = false;
    let hasRpm = false;
    let hasBusy = false;
    let hasRpd = false;
    let soonestCooldownSec = 0;
    let keySoonestRpdSec = 0;

    for (const model of modelList) {
      const entry = getKeyStatus(provider, key, model, now);
      if (!entry) {
        hasReadyModel = true;
        modelMap[model] = { model, status: 'ready', remainingSec: 0 };
        continue;
      }

      const remainingSec = Math.max(1, Math.ceil((entry.expiresAtMs - now) / 1000));
      modelMap[model] = {
        model,
        status: entry.status,
        remainingSec,
        detail: entry.detail,
      };

      if (entry.status === 'dead_key') {
        isDead = true;
      } else if (entry.status === 'rpd_exhausted') {
        hasRpd = true;
        keySoonestRpdSec =
          keySoonestRpdSec === 0 ? remainingSec : Math.min(keySoonestRpdSec, remainingSec);
      } else if (entry.status === 'busy_503') {
        hasBusy = true;
        soonestCooldownSec =
          soonestCooldownSec === 0 ? remainingSec : Math.min(soonestCooldownSec, remainingSec);
      } else if (entry.status === 'rpm_cooldown') {
        hasRpm = true;
        soonestCooldownSec =
          soonestCooldownSec === 0 ? remainingSec : Math.min(soonestCooldownSec, remainingSec);
      }
    }

    let overallStatus: KeyHealthStatus | 'ready' = 'ready';
    if (isDead) {
      overallStatus = 'dead_key';
      deadKeys++;
    } else if (hasReadyModel) {
      overallStatus = 'ready';
      readyKeys++;
    } else if (hasRpm) {
      overallStatus = 'rpm_cooldown';
      coolingKeys++;
      if (soonestCooldownSec > 0) {
        soonestTransientWaitSec =
          soonestTransientWaitSec === 0
            ? soonestCooldownSec
            : Math.min(soonestTransientWaitSec, soonestCooldownSec);
      }
    } else if (hasBusy) {
      overallStatus = 'busy_503';
      busyKeys++;
      if (soonestCooldownSec > 0) {
        soonestTransientWaitSec =
          soonestTransientWaitSec === 0
            ? soonestCooldownSec
            : Math.min(soonestTransientWaitSec, soonestCooldownSec);
      }
    } else if (hasRpd) {
      overallStatus = 'rpd_exhausted';
      rpdExhaustedKeys++;
      if (keySoonestRpdSec > 0) {
        soonestRpdWaitSec =
          soonestRpdWaitSec === 0 ? keySoonestRpdSec : Math.min(soonestRpdWaitSec, keySoonestRpdSec);
      }
    } else {
      readyKeys++;
    }

    return {
      keyFingerprint: fp,
      overallStatus,
      soonestCooldownSec,
      models: modelMap,
    };
  });

  return {
    provider,
    totalKeys: uniqueKeys.length,
    readyKeys,
    coolingKeys,
    rpdExhaustedKeys,
    busyKeys,
    deadKeys,
    soonestTransientWaitSec,
    soonestRpdWaitSec,
    keys: keySnapshots,
  };
}
