export type QuotaProvider = 'gemini' | 'groq' | 'github';

export type ApiKeyLiveStatus = 'ready' | 'cooldown_429' | 'invalid_key' | 'unknown';

export type UsageCategory = 'stt' | 'translate' | 'other';

export interface LiveProviderRateLimits {
  limitRequests?: number;
  remainingRequests?: number;
  resetRequests?: string;
  limitTokens?: number;
  remainingTokens?: number;
  resetTokens?: string;
  limitAudioSeconds?: number;
  remainingAudioSeconds?: number;
  resetAudioSeconds?: string;
  retryAfterSeconds?: number;
  fetchedAt?: string;
}

export interface KeyQuotaStats {
  dateKey: string; // YYYY-MM-DD (local day)
  dailyRequests: number;
  sttRequests: number;
  translateRequests: number;
  otherRequests: number;
  exactInputTokens: number;
  exactOutputTokens: number;
  exactTotalTokens: number;
  hasExactTokens: boolean;
  dailyEstimatedTokens: number;
  dailyAudioSeconds: number;
  recentTimestamps: number[]; // epoch ms within last 60s
  rateLimitHits: number;
  status: ApiKeyLiveStatus;
  cooldownUntilMs?: number;
  lastErrorSummary?: string;
  lastModelUsed?: string;
  lastUsedAt?: string;
  lastVerifiedAt?: string;
  freeTierEligible?: boolean;
  freeTierDetail?: string;
  modelStatuses?: Record<string, string>;
  liveRateLimits?: LiveProviderRateLimits;
}

export interface UserQuotaTargets {
  geminiDailyRequests?: number; // Optional personal goal/cap set by user (undefined = no fake bar)
  groqDailyAudioMinutes: number; // Groq Free Tier official daily Whisper audio limit = 480 min (8 hours)
  groqDailyRequests: number; // Groq Free Tier official daily Whisper request limit = 2000
}

interface QuotaStorePayload {
  version: 2;
  dateKey: string;
  keys: Record<string, KeyQuotaStats>;
}

const LEGACY_V1_USAGE_KEY = 'subtitle_api_quota_usage_v1';
const LEGACY_V1_LIMITS_KEY = 'subtitle_api_quota_limits_v1';

const STORAGE_USAGE_KEY = 'subtitle_api_usage_v2';
const STORAGE_TARGETS_KEY = 'subtitle_api_targets_v2';

export const QUOTA_UPDATED_EVENT = 'subtitle-quota-usage-updated';

// Official Groq Whisper Free Tier limits (only used as fallback reference when live headers are absent)
export const OFFICIAL_GROQ_WHISPER_FREE_LIMITS = {
  dailyAudioMinutes: 480, // 28,800 audio seconds / day (8 hours)
  hourlyAudioMinutes: 120, // 7,200 audio seconds / hour (2 hours)
  dailyRequests: 2000,
  rpm: 20,
};

let legacyPurged = false;
function purgeLegacyBrokenV1Storage(): void {
  if (legacyPurged || typeof localStorage === 'undefined') return;
  legacyPurged = true;
  try {
    localStorage.removeItem(LEGACY_V1_USAGE_KEY);
    localStorage.removeItem(LEGACY_V1_LIMITS_KEY);
  } catch {
    // ignore storage access errors
  }
}

export function getTodayDateKey(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getKeyFingerprint(provider: QuotaProvider, apiKey: string): string {
  const trimmed = (apiKey || '').trim();
  if (!trimmed) return `${provider}:none`;
  let hash = 2166136261;
  for (let i = 0; i < trimmed.length; i++) {
    hash ^= trimmed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const hashHex = (hash >>> 0).toString(16).padStart(8, '0');
  return `${provider}:${trimmed.slice(0, 4)}_${trimmed.slice(-4)}_${hashHex}`;
}

export function createEmptyKeyStats(dateKey = getTodayDateKey()): KeyQuotaStats {
  return {
    dateKey,
    dailyRequests: 0,
    sttRequests: 0,
    translateRequests: 0,
    otherRequests: 0,
    exactInputTokens: 0,
    exactOutputTokens: 0,
    exactTotalTokens: 0,
    hasExactTokens: false,
    dailyEstimatedTokens: 0,
    dailyAudioSeconds: 0,
    recentTimestamps: [],
    rateLimitHits: 0,
    status: 'unknown',
  };
}

function loadRawStore(): QuotaStorePayload {
  purgeLegacyBrokenV1Storage();
  const today = getTodayDateKey();
  try {
    const raw = localStorage.getItem(STORAGE_USAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as QuotaStorePayload;
      if (
        parsed &&
        parsed.version === 2 &&
        parsed.dateKey === today &&
        parsed.keys &&
        typeof parsed.keys === 'object'
      ) {
        return parsed;
      }
    }
  } catch {
    // ignore corrupted storage
  }
  return { version: 2, dateKey: today, keys: {} };
}

function saveRawStore(store: QuotaStorePayload): void {
  try {
    localStorage.setItem(STORAGE_USAGE_KEY, JSON.stringify(store));
  } catch {
    // ignore storage quota errors
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(QUOTA_UPDATED_EVENT));
  }
}

export function loadUserQuotaTargets(): UserQuotaTargets {
  purgeLegacyBrokenV1Storage();
  try {
    const raw = localStorage.getItem(STORAGE_TARGETS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<UserQuotaTargets>;
      return {
        geminiDailyRequests:
          typeof parsed.geminiDailyRequests === 'number' && parsed.geminiDailyRequests >= 5
            ? Math.round(parsed.geminiDailyRequests)
            : undefined,
        groqDailyAudioMinutes:
          typeof parsed.groqDailyAudioMinutes === 'number' && parsed.groqDailyAudioMinutes >= 10
            ? Math.round(parsed.groqDailyAudioMinutes)
            : OFFICIAL_GROQ_WHISPER_FREE_LIMITS.dailyAudioMinutes,
        groqDailyRequests:
          typeof parsed.groqDailyRequests === 'number' && parsed.groqDailyRequests >= 10
            ? Math.round(parsed.groqDailyRequests)
            : OFFICIAL_GROQ_WHISPER_FREE_LIMITS.dailyRequests,
      };
    }
  } catch {
    // ignore
  }
  return {
    geminiDailyRequests: undefined,
    groqDailyAudioMinutes: OFFICIAL_GROQ_WHISPER_FREE_LIMITS.dailyAudioMinutes,
    groqDailyRequests: OFFICIAL_GROQ_WHISPER_FREE_LIMITS.dailyRequests,
  };
}

export function saveUserQuotaTargets(targets: UserQuotaTargets): void {
  try {
    localStorage.setItem(STORAGE_TARGETS_KEY, JSON.stringify(targets));
  } catch {
    // ignore
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(QUOTA_UPDATED_EVENT));
  }
}

export function getKeyQuotaStats(provider: QuotaProvider, apiKey: string): KeyQuotaStats {
  const today = getTodayDateKey();
  const fp = getKeyFingerprint(provider, apiKey);
  const store = loadRawStore();
  const existing = store.keys[fp];
  if (!existing || existing.dateKey !== today) {
    return createEmptyKeyStats(today);
  }
  const now = Date.now();
  const cutoff = now - 60_000;
  let resolvedStatus = existing.status;
  let cooldownUntilMs = existing.cooldownUntilMs;

  // Automatically clear expired 429 cooldown state
  if (resolvedStatus === 'cooldown_429' && cooldownUntilMs && cooldownUntilMs <= now) {
    resolvedStatus = 'ready';
    cooldownUntilMs = undefined;
  }

  return {
    ...existing,
    status: resolvedStatus,
    cooldownUntilMs,
    recentTimestamps: (existing.recentTimestamps || []).filter((ts) => ts >= cutoff),
  };
}

export interface RecordQuotaUsageInput {
  provider: QuotaProvider;
  apiKey: string;
  category?: UsageCategory;
  modelUsed?: string;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
  estimatedTokens?: number;
  audioSeconds?: number;
  isRateLimitHit?: boolean;
  isInvalidKey?: boolean;
  retryAfterSeconds?: number;
  errorSummary?: string;
  liveRateLimits?: LiveProviderRateLimits;
}

export function recordApiQuotaUsage(input: RecordQuotaUsageInput): void {
  if (!input.apiKey || !input.apiKey.trim()) return;
  const today = getTodayDateKey();
  const now = Date.now();
  const cutoff = now - 60_000;
  const fp = getKeyFingerprint(input.provider, input.apiKey);

  const store = loadRawStore();
  const current =
    store.keys[fp] && store.keys[fp].dateKey === today
      ? store.keys[fp]
      : createEmptyKeyStats(today);

  const nextRecent = [...(current.recentTimestamps || []).filter((ts) => ts >= cutoff), now];

  const exactIn = Math.max(0, Math.round(input.usageMetadata?.promptTokenCount || 0));
  const exactOut = Math.max(0, Math.round(input.usageMetadata?.candidatesTokenCount || 0));
  const exactTotal = Math.max(
    0,
    Math.round(input.usageMetadata?.totalTokenCount || exactIn + exactOut)
  );
  const gotExact = exactTotal > 0;

  let nextStatus: ApiKeyLiveStatus = current.status;
  let nextCooldownUntil = current.cooldownUntilMs;
  let nextErrorSummary = current.lastErrorSummary;

  if (input.isInvalidKey) {
    nextStatus = 'invalid_key';
    nextCooldownUntil = undefined;
    nextErrorSummary = input.errorSummary || 'API Key မမှန်ပါ (401/403)';
  } else if (input.isRateLimitHit) {
    nextStatus = 'cooldown_429';
    const waitSec =
      typeof input.retryAfterSeconds === 'number' && input.retryAfterSeconds > 0
        ? Math.min(3600, Math.ceil(input.retryAfterSeconds))
        : 60;
    nextCooldownUntil = now + waitSec * 1000;
    nextErrorSummary = input.errorSummary || 'HTTP 429 Rate Limit';
  } else {
    nextStatus = 'ready';
    nextCooldownUntil = undefined;
    nextErrorSummary = undefined;
  }

  // Only merge valid server-reported live rate limits (never accept NaN or missing pairs)
  let mergedLiveLimits = current.liveRateLimits;
  if (input.liveRateLimits) {
    const incoming = input.liveRateLimits;
    const validReqPair =
      typeof incoming.limitRequests === 'number' &&
      incoming.limitRequests > 0 &&
      typeof incoming.remainingRequests === 'number' &&
      incoming.remainingRequests >= 0;
    const validTokenPair =
      typeof incoming.limitTokens === 'number' &&
      incoming.limitTokens > 0 &&
      typeof incoming.remainingTokens === 'number' &&
      incoming.remainingTokens >= 0;
    const validAudioPair =
      typeof incoming.limitAudioSeconds === 'number' &&
      incoming.limitAudioSeconds > 0 &&
      typeof incoming.remainingAudioSeconds === 'number' &&
      incoming.remainingAudioSeconds >= 0;

    if (validReqPair || validTokenPair || validAudioPair) {
      mergedLiveLimits = {
        ...current.liveRateLimits,
        ...(validReqPair
          ? {
              limitRequests: incoming.limitRequests,
              remainingRequests: Math.min(incoming.limitRequests!, incoming.remainingRequests!),
              resetRequests: incoming.resetRequests,
            }
          : {}),
        ...(validTokenPair
          ? {
              limitTokens: incoming.limitTokens,
              remainingTokens: Math.min(incoming.limitTokens!, incoming.remainingTokens!),
              resetTokens: incoming.resetTokens,
            }
          : {}),
        ...(validAudioPair
          ? {
              limitAudioSeconds: incoming.limitAudioSeconds,
              remainingAudioSeconds: Math.min(
                incoming.limitAudioSeconds!,
                incoming.remainingAudioSeconds!
              ),
              resetAudioSeconds: incoming.resetAudioSeconds,
            }
          : {}),
        fetchedAt: incoming.fetchedAt || new Date(now).toISOString(),
      };
    }
  }

  const category = input.category || 'other';
  const countAsCompleted = !input.isInvalidKey;

  const updated: KeyQuotaStats = {
    ...current,
    dateKey: today,
    dailyRequests: current.dailyRequests + (countAsCompleted ? 1 : 0),
    sttRequests: current.sttRequests + (countAsCompleted && category === 'stt' ? 1 : 0),
    translateRequests:
      current.translateRequests + (countAsCompleted && category === 'translate' ? 1 : 0),
    otherRequests: current.otherRequests + (countAsCompleted && category === 'other' ? 1 : 0),
    exactInputTokens: current.exactInputTokens + exactIn,
    exactOutputTokens: current.exactOutputTokens + exactOut,
    exactTotalTokens: current.exactTotalTokens + exactTotal,
    hasExactTokens: current.hasExactTokens || gotExact,
    dailyEstimatedTokens:
      current.dailyEstimatedTokens +
      (gotExact ? exactTotal : Math.max(0, Math.round(input.estimatedTokens || 0))),
    dailyAudioSeconds:
      current.dailyAudioSeconds + Math.max(0, Math.round(input.audioSeconds || 0)),
    recentTimestamps: nextRecent,
    rateLimitHits: current.rateLimitHits + (input.isRateLimitHit ? 1 : 0),
    status: nextStatus,
    cooldownUntilMs: nextCooldownUntil,
    lastErrorSummary: nextErrorSummary,
    lastModelUsed: input.modelUsed || current.lastModelUsed,
    lastUsedAt: new Date(now).toISOString(),
    liveRateLimits: mergedLiveLimits,
  };

  store.keys[fp] = updated;
  saveRawStore(store);
}

/**
 * Updates live verification status & real provider headers without incrementing request usage counters.
 */
export function recordLiveKeyVerification(params: {
  provider: QuotaProvider;
  apiKey: string;
  status: ApiKeyLiveStatus;
  errorSummary?: string;
  freeTierEligible?: boolean;
  freeTierDetail?: string;
  modelStatuses?: Record<string, string>;
  liveRateLimits?: LiveProviderRateLimits;
}): void {
  if (!params.apiKey || !params.apiKey.trim()) return;
  const today = getTodayDateKey();
  const now = Date.now();
  const fp = getKeyFingerprint(params.provider, params.apiKey);

  const store = loadRawStore();
  const current =
    store.keys[fp] && store.keys[fp].dateKey === today
      ? store.keys[fp]
      : createEmptyKeyStats(today);

  let mergedLiveLimits = current.liveRateLimits;
  if (params.liveRateLimits) {
    const inc = params.liveRateLimits;
    const validReq =
      typeof inc.limitRequests === 'number' &&
      inc.limitRequests > 0 &&
      typeof inc.remainingRequests === 'number' &&
      inc.remainingRequests >= 0;
    const validTok =
      typeof inc.limitTokens === 'number' &&
      inc.limitTokens > 0 &&
      typeof inc.remainingTokens === 'number' &&
      inc.remainingTokens >= 0;
    const validAud =
      typeof inc.limitAudioSeconds === 'number' &&
      inc.limitAudioSeconds > 0 &&
      typeof inc.remainingAudioSeconds === 'number' &&
      inc.remainingAudioSeconds >= 0;
    if (validReq || validTok || validAud) {
      mergedLiveLimits = {
        ...current.liveRateLimits,
        ...(validReq
          ? {
              limitRequests: inc.limitRequests,
              remainingRequests: Math.min(inc.limitRequests!, inc.remainingRequests!),
              resetRequests: inc.resetRequests,
            }
          : {}),
        ...(validTok
          ? {
              limitTokens: inc.limitTokens,
              remainingTokens: Math.min(inc.limitTokens!, inc.remainingTokens!),
              resetTokens: inc.resetTokens,
            }
          : {}),
        ...(validAud
          ? {
              limitAudioSeconds: inc.limitAudioSeconds,
              remainingAudioSeconds: Math.min(inc.limitAudioSeconds!, inc.remainingAudioSeconds!),
              resetAudioSeconds: inc.resetAudioSeconds,
            }
          : {}),
        fetchedAt: inc.fetchedAt || new Date(now).toISOString(),
      };
    }
  }

  store.keys[fp] = {
    ...current,
    dateKey: today,
    status: params.status,
    cooldownUntilMs: params.status === 'cooldown_429' ? now + 60_000 : undefined,
    lastErrorSummary: params.status === 'ready' ? undefined : params.errorSummary,
    freeTierEligible:
      params.freeTierEligible !== undefined ? params.freeTierEligible : current.freeTierEligible,
    freeTierDetail:
      params.freeTierDetail !== undefined ? params.freeTierDetail : current.freeTierDetail,
    modelStatuses: params.modelStatuses ?? current.modelStatuses,
    lastVerifiedAt: new Date(now).toISOString(),
    liveRateLimits: mergedLiveLimits,
  };
  saveRawStore(store);
}

export function resetQuotaUsage(provider?: QuotaProvider, apiKey?: string): void {
  purgeLegacyBrokenV1Storage();
  const today = getTodayDateKey();
  const store = loadRawStore();

  if (provider && apiKey) {
    const fp = getKeyFingerprint(provider, apiKey);
    delete store.keys[fp];
  } else if (provider) {
    for (const k of Object.keys(store.keys)) {
      if (k.startsWith(`${provider}:`)) {
        delete store.keys[k];
      }
    }
  } else {
    store.keys = {};
    store.dateKey = today;
  }

  saveRawStore(store);
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 3.2));
}
