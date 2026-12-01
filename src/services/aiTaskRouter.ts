import {
  GeminiModelOption,
  LogLevel,
  ProviderRoutingMode,
} from '../types/subtitle';
import {
  LiveProviderRateLimits,
  estimateTextTokens,
  recordApiQuotaUsage,
} from '../utils/quotaTracker';
import {
  OpenAiChatMessage,
  TranslatedItemOutput,
  parseJsonArrayFromLlmText,
} from '../utils/llmJsonParser';
import {
  clearKeyHealth,
  getKeyStatus,
  isExplicitDailyRpdText,
  markKeyStatus,
} from '../utils/keyHealthStore';
import {
  computeEarliestRunnableWaitMs,
  everyKeyTerminalOnModel,
  hasActiveKeyModelLease,
  releaseKeyModelLease,
  sortKeyIndicesForModelSweep,
  tryAcquireKeyModelLease,
  type EarliestRunnableWaitDeps,
} from '../utils/modelFirstKeySweep';
import {
  GEMINI_FAST_FREE_MODELS as GEMINI_FAST_MODELS,
  GEMINI_GENERAL_TEXT_MODELS,
  GEMINI_QUALITY_TRANSLATE_MODELS,
  GEMINI_VISION_OCR_MODELS,
  GROQ_TEXT_MODELS,
  GROQ_VISION_MODELS,
  GROQ_VISION_OCR_MODELS,
  buildGeminiQualityModelChain,
  buildGeminiVisionModelChain,
} from '../config/aiModels';

// ============================================================================
// Verified $0 Free-Tier Split-Bucket 2-Platform Model Roster (Gemini + Groq)
// ============================================================================

export type AiTaskProfile = 'burmese_translate' | 'vision_ocr' | 'general_text';
export type AiProviderId = 'gemini' | 'groq';

export {
  GEMINI_QUALITY_TRANSLATE_MODELS,
  GEMINI_VISION_OCR_MODELS,
  GEMINI_GENERAL_TEXT_MODELS,
  GEMINI_FAST_MODELS,
  GROQ_VISION_OCR_MODELS,
  GROQ_VISION_MODELS,
  GROQ_TEXT_MODELS,
};

export const CLIENT_AI_TIMEOUT_MS = 58_000;
export const CLIENT_VISION_TIMEOUT_MS = 33_000;
export const CLIENT_STT_TIMEOUT_MS = 60_000;
export const SERVER_AI_TIMEOUT_MS = 45_000;
export const SERVER_VISION_TIMEOUT_MS = 30_000;

const KEY_COOLDOWN_MS = 60_000;
const KEY_ROTATION_DELAY_MS = 250;
const SERVER_503_BACKOFF_MS = 800;
const DIFFERENT_KEY_PACING_MS = 250;
const MAX_SHORT_COOLDOWN_WAIT_MS = 20_000;
const CLIENT_RPM_WINDOW_MS = 60_000;
const CLIENT_RPD_EXHAUSTED_TTL_MS = 30 * 60 * 1000; // 30m cache for RPD-exhausted (key, model) pairs

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function abortableSleep(
  ms: number,
  shouldAbort?: () => boolean,
  externalSignal?: AbortSignal
): Promise<void> {
  if (ms <= 0) return;
  const endAt = Date.now() + ms;
  while (Date.now() < endAt) {
    if (shouldAbort?.() || externalSignal?.aborted) {
      throw new Error('PIPELINE_PAUSED_BY_USER');
    }
    await sleep(Math.min(200, Math.max(40, endAt - Date.now())));
  }
}

export interface FetchTimeoutResult {
  response: Response | null;
  timedOut: boolean;
  networkError?: string;
}

/**
 * Strict AbortController fetch wrapper merging:
 * 1. Hard client timeout (35s for AI translate/chat/vision/glossary, 60s for Audio STT)
 * 2. Optional external AbortSignal
 * 3. Optional `shouldAbort()` polling every 200ms so Pause/Cancel aborts in-flight HTTP immediately
 */
export async function fetchWithAbortTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number = CLIENT_AI_TIMEOUT_MS,
  shouldAbort?: () => boolean,
  externalSignal?: AbortSignal
): Promise<FetchTimeoutResult> {
  if (shouldAbort?.() || externalSignal?.aborted) {
    throw new Error('PIPELINE_PAUSED_BY_USER');
  }

  const controller = new AbortController();
  let timedOut = false;
  let abortedByUser = false;

  const onExternalAbort = () => {
    abortedByUser = true;
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new Error('PIPELINE_PAUSED_BY_USER');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timeoutHandle = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(3000, timeoutMs));

  const abortPollHandle = shouldAbort
    ? globalThis.setInterval(() => {
        if (shouldAbort()) {
          abortedByUser = true;
          controller.abort();
        }
      }, 200)
    : null;

  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
    });
    return { response, timedOut: false };
  } catch (err) {
    if (abortedByUser || shouldAbort?.() || externalSignal?.aborted) {
      throw new Error('PIPELINE_PAUSED_BY_USER');
    }
    if (timedOut || (err instanceof Error && err.name === 'AbortError')) {
      return {
        response: null,
        timedOut: true,
        networkError: `Client request timed out after ${Math.round(timeoutMs / 1000)}s.`,
      };
    }
    return {
      response: null,
      timedOut: false,
      networkError: err instanceof Error ? err.message : String(err),
    };
  } finally {
    globalThis.clearTimeout(timeoutHandle);
    if (abortPollHandle !== null) {
      globalThis.clearInterval(abortPollHandle);
    }
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

// ============================================================================
// BYOK Key Loaders & Persistent Per-Key Round-Robin Health Registry
// ============================================================================

function maskKeyShort(key: string): string {
  const t = (key || '').trim();
  if (t.length <= 10) return '••••';
  return `${t.slice(0, 6)}•••${t.slice(-4)}`;
}

export function loadGeminiKeysOrdered(): string[] {
  const ordered: string[] = [];
  const add = (k?: unknown) => {
    if (typeof k !== 'string') return;
    const trimmed = k.trim();
    if (trimmed && !ordered.includes(trimmed)) {
      ordered.push(trimmed);
    }
  };
  try {
    add(localStorage.getItem('gemini_api_key'));
    const rawPool = localStorage.getItem('gemini_api_key_pool_v1');
    if (rawPool) {
      const parsed = JSON.parse(rawPool);
      if (Array.isArray(parsed)) {
        for (const k of parsed) add(k);
      }
    }
  } catch {
    // ignore storage errors
  }
  return ordered;
}

export function loadGroqKeysOrdered(): string[] {
  const ordered: string[] = [];
  const add = (k?: unknown) => {
    if (typeof k !== 'string') return;
    const trimmed = k.trim();
    if (trimmed && !ordered.includes(trimmed)) {
      ordered.push(trimmed);
    }
  };
  try {
    add(localStorage.getItem('groq_api_key'));
    const rawPool = localStorage.getItem('groq_api_key_pool_v1');
    if (rawPool) {
      const parsed = JSON.parse(rawPool);
      if (Array.isArray(parsed)) {
        for (const k of parsed) add(k);
      }
    }
  } catch {
    // ignore storage errors
  }
  return ordered;
}

export function loadKeysForProvider(provider: AiProviderId): string[] {
  if (provider === 'gemini') return loadGeminiKeysOrdered();
  return loadGroqKeysOrdered();
}

export function loadSavedRoutingMode(): ProviderRoutingMode {
  try {
    const raw = (localStorage.getItem('subtitle_provider_routing_mode_v1') || '').trim();
    if (raw === 'gemini_first' || raw === 'groq_openrouter_first' || raw === 'smart_balanced') {
      return raw;
    }
  } catch {
    // ignore
  }
  return 'smart_balanced';
}

function persistHealthyKey(provider: AiProviderId, apiKey: string): void {
  const clean = apiKey.trim();
  if (!clean) return;
  try {
    if (provider === 'gemini') {
      localStorage.setItem('gemini_api_key', clean);
    } else {
      localStorage.setItem('groq_api_key', clean);
    }
  } catch {
    // ignore
  }
}

const keyLastUsedAt = new Map<string, number>();
const keyCooldownUntil = new Map<string, number>();
const deadKeySet = new Set<string>();
const inFlightKeySet = new Set<string>();
const providerRrCursor: Record<AiProviderId, number> = {
  gemini: 0,
  groq: 0,
};
const lastSuccessKeyByProfile = new Map<string, { provider: AiProviderId; apiKey: string }>();

function makeKeyId(provider: AiProviderId, apiKey: string): string {
  return `${provider}:${apiKey}`;
}

function makeCooldownKey(provider: AiProviderId, apiKey: string, modelName = '*'): string {
  return `${provider}:${apiKey}:${(modelName || '*').trim() || '*'}`;
}

function getRouterKeyCooldownUntil(
  provider: AiProviderId,
  apiKey: string,
  modelName = '*'
): number {
  const wildcard = keyCooldownUntil.get(makeCooldownKey(provider, apiKey, '*')) ?? 0;
  const cleanModel = (modelName || '*').trim() || '*';
  if (cleanModel === '*') {
    return wildcard;
  }
  const perModel = keyCooldownUntil.get(makeCooldownKey(provider, apiKey, cleanModel)) ?? 0;
  return Math.max(wildcard, perModel);
}

function getMinRemainingCooldownWaitMs(
  provider: AiProviderId,
  apiKey: string,
  models: readonly string[],
  now: number
): number {
  const targets = models.length > 0 ? models : ['*'];
  let minWait = Number.POSITIVE_INFINITY;
  for (const m of targets) {
    const waitMs = Math.max(0, getRouterKeyCooldownUntil(provider, apiKey, m) - now);
    if (waitMs < minWait) minWait = waitMs;
  }
  return Number.isFinite(minWait) ? minWait : 0;
}

const clientKeyModelTimestamps = new Map<string, number[]>();
const clientKeyModelRpdUntil = new Map<string, number>();

export function getClientRpmPolicy(
  provider: AiProviderId,
  modelName: string
): { maxRpm: number; minIntervalMs: number; bucket: string } {
  const m = (modelName || '').toLowerCase();
  if (provider === 'gemini') {
    if (m.includes('hydrogen') || m.includes('pro')) {
      // Official Gemini Pro/Hydrogen Free Tier: 5 RPM -> Safe Cap: 4 RPM, 15s same-key spacing
      return { maxRpm: 4, minIntervalMs: 15_500, bucket: 'gemini-flagship' };
    }
    if (m.includes('3.8')) {
      // Stage 3 Translation Flash bucket (isolated from Stage 2B Vision)
      return { maxRpm: 8, minIntervalMs: 7_500, bucket: 'gemini-translate-flash' };
    }
    if (m.includes('3.6')) {
      // Stage 2B Vision / General Flash bucket
      return { maxRpm: 8, minIntervalMs: 7_500, bucket: 'gemini-vision-flash' };
    }
    if (m.includes('lite')) {
      return { maxRpm: 12, minIntervalMs: 5_000, bucket: 'gemini-vision-lite' };
    }
    return { maxRpm: 8, minIntervalMs: 7_500, bucket: 'gemini-flash' };
  }
  // Groq Free Tier: 20-30 RPM -> Safe Cap: 12 RPM, 5s same-key spacing (isolated whisper vs qwen)
  return {
    maxRpm: 12,
    minIntervalMs: 5_000,
    bucket: m.includes('qwen') ? 'groq-vision-text' : 'groq-free',
  };
}

function makeClientRpmBucketId(
  provider: AiProviderId,
  apiKey: string,
  modelName: string
): string {
  const { bucket } = getClientRpmPolicy(provider, modelName);
  return `${provider}:${apiKey}:${bucket}`;
}

function pruneClientRpmTimestamps(bucketId: string, now: number = Date.now()): number[] {
  const cutoff = now - CLIENT_RPM_WINDOW_MS;
  const existing = clientKeyModelTimestamps.get(bucketId) ?? [];
  const active = existing.filter((ts) => ts > cutoff);
  if (active.length !== existing.length) {
    clientKeyModelTimestamps.set(bucketId, active);
  }
  return active;
}

export function getClientKeyRpmWaitMs(
  provider: AiProviderId,
  apiKey: string,
  modelName: string,
  now: number = Date.now()
): number {
  const policy = getClientRpmPolicy(provider, modelName);
  const bucketId = makeClientRpmBucketId(provider, apiKey, modelName);
  const active = pruneClientRpmTimestamps(bucketId, now);
  if (active.length === 0) return 0;

  let waitMs = 0;
  const lastAt = active[active.length - 1];
  const spacingWait = lastAt + policy.minIntervalMs - now;
  if (spacingWait > waitMs) waitMs = spacingWait;

  if (active.length >= policy.maxRpm) {
    const oldest = active[0];
    const windowWait = oldest + CLIENT_RPM_WINDOW_MS - now + 250;
    if (windowWait > waitMs) waitMs = windowWait;
  }
  return Math.max(0, Math.ceil(waitMs));
}

export function recordClientKeyCall(
  provider: AiProviderId,
  apiKey: string,
  modelName: string,
  now: number = Date.now()
): void {
  const bucketId = makeClientRpmBucketId(provider, apiKey, modelName);
  const active = pruneClientRpmTimestamps(bucketId, now);
  active.push(now);
  clientKeyModelTimestamps.set(bucketId, active);
}

export function getRecentClientKeyCallCount(
  provider: AiProviderId,
  apiKey: string,
  modelName: string,
  now: number = Date.now()
): number {
  const bucketId = makeClientRpmBucketId(provider, apiKey, modelName);
  return pruneClientRpmTimestamps(bucketId, now).length;
}

export function markClientKeyModelDailyExhausted(
  provider: AiProviderId,
  apiKey: string,
  modelName: string,
  ttlMs: number = CLIENT_RPD_EXHAUSTED_TTL_MS
): void {
  clientKeyModelRpdUntil.set(`${provider}:${apiKey}:${modelName}`, Date.now() + ttlMs);
  markKeyStatus({
    provider,
    apiKey,
    model: modelName,
    status: 'rpd_exhausted',
    ...(ttlMs !== CLIENT_RPD_EXHAUSTED_TTL_MS ? { ttlMs } : {}),
  });
}

export function isClientKeyModelDailyExhausted(
  provider: AiProviderId,
  apiKey: string,
  modelName: string
): boolean {
  const persisted = getKeyStatus(provider, apiKey, modelName);
  if (persisted?.status === 'rpd_exhausted') {
    return true;
  }
  const id = `${provider}:${apiKey}:${modelName}`;
  const exp = clientKeyModelRpdUntil.get(id);
  if (exp === undefined) return false;
  if (Date.now() >= exp) {
    clientKeyModelRpdUntil.delete(id);
    return false;
  }
  return true;
}

async function waitWithRpmCountdown(params: {
  waitMs: number;
  label: string;
  providerLabel: string;
  progressPercent?: number;
  onLog?: (message: string, level?: LogLevel) => void;
  onProgress?: (percent: number, subText: string) => void;
  shouldAbort?: () => boolean;
  signal?: AbortSignal;
}): Promise<void> {
  const { waitMs, label, providerLabel, progressPercent = 50, onLog, onProgress, shouldAbort, signal } = params;
  if (waitMs <= 0) return;
  if (waitMs < 1000) {
    await abortableSleep(waitMs, shouldAbort, signal);
    return;
  }
  const waitSec = Math.ceil(waitMs / 1000);
  onLog?.(
    `[Zero-RPM Guard] ${providerLabel} RPM ကာကွယ်ရန် ${waitSec}s ခေတ္တစောင့်နေသည် (${label})...`,
    'info'
  );
  for (let sec = waitSec; sec > 0; sec--) {
    if (shouldAbort?.() || signal?.aborted) {
      throw new Error('PIPELINE_PAUSED_BY_USER');
    }
    onProgress?.(
      progressPercent,
      `🛡️ ${providerLabel} RPM ကာကွယ်စောင့်ဆိုင်းနေသည် (${sec}s) · ${label}...`
    );
    await abortableSleep(1000, shouldAbort, signal);
  }
}

/**
 * Returns safe Vision OCR sheet concurrency strictly bounded by distinct healthy keys
 * across Gemini Vision (`gemini-3.6-flash` / `gemini-3.5-flash-lite`) or Groq Vision fallback (`qwen/qwen3.8-27b`).
 */
export function getVisionConcurrencyCapacity(): number {
  const now = Date.now();
  const countHealthyFor = (provider: AiProviderId, keys: string[], models: readonly string[]) => {
    let count = 0;
    for (const key of keys) {
      const id = makeKeyId(provider, key);
      if (deadKeySet.has(id)) continue;
      const allModelsBlocked = models.every((m) => {
        if (getRouterKeyCooldownUntil(provider, key, m) > now) return true;
        const persisted = getKeyStatus(provider, key, m, now);
        return Boolean(persisted) || isClientKeyModelDailyExhausted(provider, key, m);
      });
      if (!allModelsBlocked) count++;
    }
    return count;
  };

  const healthyGeminiVision = countHealthyFor(
    'gemini',
    loadGeminiKeysOrdered(),
    GEMINI_VISION_OCR_MODELS
  );
  if (healthyGeminiVision > 0) {
    return Math.max(1, Math.min(2, healthyGeminiVision));
  }
  const healthyGroqVision = countHealthyFor(
    'groq',
    loadGroqKeysOrdered(),
    GROQ_VISION_OCR_MODELS
  );
  return Math.max(1, Math.min(2, healthyGroqVision));
}

/**
 * Returns safe Gemini Burmese Translation batch concurrency strictly bounded by distinct healthy Gemini Keys:
 * - 1 healthy key -> 1 sequential worker (zero burst risk)
 * - 2+ healthy keys -> 2 parallel workers (each locked to a distinct key via inFlightKeySet)
 */
export function getGeminiTranslateWorkerCount(
  activeModel: GeminiModelOption = GEMINI_QUALITY_TRANSLATE_MODELS[0]
): number {
  const keys = loadGeminiKeysOrdered();
  const now = Date.now();
  let healthyCount = 0;
  for (const key of keys) {
    const id = makeKeyId('gemini', key);
    if (deadKeySet.has(id)) continue;
    const persisted = getKeyStatus('gemini', key, activeModel, now);
    if (persisted?.status === 'dead_key' || persisted?.status === 'rpd_exhausted') {
      continue;
    }
    if (isClientKeyModelDailyExhausted('gemini', key, activeModel)) continue;
    healthyCount++;
  }
  if (healthyCount <= 1) return 1;
  if (healthyCount <= 5) return 2;
  if (healthyCount <= 7) return 3;
  return 4;
}

/** @deprecated Use getGeminiTranslateWorkerCount */
export function getGeminiConcurrencyCapacity(): number {
  return getGeminiTranslateWorkerCount(GEMINI_QUALITY_TRANSLATE_MODELS[0]);
}

const modelSweepDeps: EarliestRunnableWaitDeps = {
  isRouterDeadKey: (provider, apiKey) => deadKeySet.has(makeKeyId(provider, apiKey)),
  getRouterCooldownUntil: getRouterKeyCooldownUntil,
  getRpmWaitMs: getClientKeyRpmWaitMs,
  getLastUsedAtMs: (provider, apiKey) => getRouterKeyLastUsedAt(provider, apiKey),
};

export function isGeminiRpmRateLimitMessage(msg: string): boolean {
  return (
    msg.includes('PINNED_KEY_RPM_LIMIT') ||
    msg.includes('RPM_RATE_LIMIT') ||
    msg.includes('· RPM_RATE_LIMIT')
  );
}

export function markRouterKeyCooldown(
  provider: AiProviderId,
  apiKey: string,
  cooldownMs: number = KEY_COOLDOWN_MS,
  modelName: string = '*'
): void {
  keyCooldownUntil.set(
    makeCooldownKey(provider, apiKey, modelName),
    Date.now() + Math.max(5000, cooldownMs)
  );
}

function clearRouterKeyCooldowns(provider: AiProviderId, apiKey: string): void {
  const prefix = `${provider}:${apiKey}:`;
  for (const k of Array.from(keyCooldownUntil.keys())) {
    if (k.startsWith(prefix)) {
      keyCooldownUntil.delete(k);
    }
  }
}

export function markRouterKeyDead(provider: AiProviderId, apiKey: string): void {
  deadKeySet.add(makeKeyId(provider, apiKey));
}

export function markRouterKeyUsed(provider: AiProviderId, apiKey: string): void {
  keyLastUsedAt.set(makeKeyId(provider, apiKey), Date.now());
}

export function getRouterKeyLastUsedAt(provider: AiProviderId, apiKey: string): number {
  return keyLastUsedAt.get(makeKeyId(provider, apiKey)) ?? 0;
}

/**
 * Clears all stale in-memory client & server key cooldowns, dead flags, and RPD caches.
 * Called on Resume or whenever the user updates/adds/verifies API keys.
 */
export function resetAllRouterCooldowns(syncServer = true, provider?: AiProviderId): void {
  if (provider) {
    const prefix = `${provider}:`;
    for (const k of Array.from(keyCooldownUntil.keys())) {
      if (k.startsWith(prefix)) keyCooldownUntil.delete(k);
    }
    for (const k of Array.from(deadKeySet.keys())) {
      if (k.startsWith(prefix)) deadKeySet.delete(k);
    }
    for (const k of Array.from(clientKeyModelRpdUntil.keys())) {
      if (k.startsWith(prefix)) clientKeyModelRpdUntil.delete(k);
    }
    clearKeyHealth(provider);
  } else {
    keyCooldownUntil.clear();
    deadKeySet.clear();
    clientKeyModelRpdUntil.clear();
    clearKeyHealth();
  }
  if (syncServer && typeof fetch === 'function') {
    void fetch('/api/quota/reset-cooldowns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(provider ? { provider } : {}),
    }).catch(() => {
      // non-blocking best-effort server cache reset
    });
  }
}

/**
 * Picks the next healthy key for a provider using true Round-Robin cursor rotation,
 * skipping dead (401/403) and cooling-down (429/402/503/timeout) keys for that model bucket.
 */
function pickNextHealthyKey(
  provider: AiProviderId,
  keys: string[],
  excludeKeys: Set<string>,
  advanceCursor: boolean,
  modelName: string = '*'
): { key: string; index: number } | null {
  if (keys.length === 0) return null;
  const now = Date.now();
  const start = providerRrCursor[provider] % keys.length;

  for (let offset = 0; offset < keys.length; offset++) {
    const idx = (start + offset) % keys.length;
    const candidate = keys[idx];
    if (excludeKeys.has(candidate)) continue;
    const id = makeKeyId(provider, candidate);
    if (deadKeySet.has(id)) continue;
    if (hasActiveKeyModelLease(provider, candidate, modelName)) continue;
    const persisted = getKeyStatus(provider, candidate, modelName, now);
    if (persisted?.status === 'dead_key' || persisted?.status === 'rpd_exhausted') continue;
    if (isClientKeyModelDailyExhausted(provider, candidate, modelName)) continue;
    if (getRouterKeyCooldownUntil(provider, candidate, modelName) > now) continue;
    if (persisted?.status === 'rpm_cooldown' || persisted?.status === 'busy_503') continue;
    if (advanceCursor) {
      providerRrCursor[provider] = (idx + 1) % keys.length;
    }
    return { key: candidate, index: idx };
  }
  return null;
}

function findSoonestCoolingProviderKey(
  providers: AiProviderId[],
  modelsByProvider?: Partial<Record<AiProviderId, readonly string[]>>
): { provider: AiProviderId; key: string; waitMs: number } | null {
  const now = Date.now();
  let best: { provider: AiProviderId; key: string; waitMs: number } | null = null;
  for (const provider of providers) {
    const keys = loadKeysForProvider(provider);
    const models = modelsByProvider?.[provider] || ['*'];
    for (const key of keys) {
      const id = makeKeyId(provider, key);
      if (deadKeySet.has(id)) continue;
      const waitMs = getMinRemainingCooldownWaitMs(provider, key, models, now);
      if (!best || waitMs < best.waitMs) {
        best = { provider, key, waitMs };
      }
    }
  }
  return best;
}

export function resolveProviderOrder(
  profile: AiTaskProfile,
  routingMode: ProviderRoutingMode = loadSavedRoutingMode()
): AiProviderId[] {
  if (profile === 'vision_ocr') {
    // Stage 2B — Vision OCR: Gemini Vision (3.6-flash -> 3.5-flash-lite) -> Groq Qwen Vision (qwen/qwen3.8-27b)
    return ['gemini', 'groq'];
  }
  if (profile === 'burmese_translate') {
    // Stage 3 — Burmese Writer: Gemini Dedicated (['gemini-4-hydrogen', 'gemini-3.8-flash'])
    return ['gemini'];
  }
  // general_text (Glossary & Chatbot): offload to Groq first unless user locked gemini_first
  if (routingMode === 'gemini_first') {
    return ['gemini', 'groq'];
  }
  return ['groq', 'gemini'];
}

/**
 * Smart Batch Pacing:
 * - If rotating to a DIFFERENT healthy key than the previous batch -> lightweight 250ms pacing!
 * - Only waits the user's `sameKeyCooldownSeconds` (minus elapsed time since `lastUsedAt`)
 *   when wrapping back around to the exact same API key.
 */
export async function applySmartInterBatchPacing(params: {
  profile: AiTaskProfile;
  sameKeyCooldownSeconds: number;
  nextLabel: string;
  progressPercent: number;
  onLog?: (message: string, level?: LogLevel) => void;
  onProgress?: (percent: number, subText: string) => void;
  shouldAbort?: () => boolean;
  signal?: AbortSignal;
}): Promise<void> {
  const {
    profile,
    sameKeyCooldownSeconds,
    nextLabel,
    progressPercent,
    onLog,
    onProgress,
    shouldAbort,
    signal,
  } = params;

  const lastUsed = lastSuccessKeyByProfile.get(profile);
  const sameKeyMs = Math.max(0, Math.min(60, Math.round(sameKeyCooldownSeconds))) * 1000;
  if (sameKeyMs <= 0) return;

  const peekModelForProfile =
    profile === 'burmese_translate'
      ? GEMINI_QUALITY_TRANSLATE_MODELS[0]
      : profile === 'vision_ocr'
      ? GEMINI_VISION_OCR_MODELS[0]
      : '*';

  // Peek at which key will likely handle the next batch
  const order = resolveProviderOrder(profile);
  let nextCandidate: { provider: AiProviderId; key: string } | null = null;
  for (const prov of order) {
    const keys = loadKeysForProvider(prov);
    const peek = pickNextHealthyKey(
      prov,
      keys,
      new Set(),
      false,
      prov === 'groq' && profile === 'vision_ocr'
        ? GROQ_VISION_OCR_MODELS[0]
        : peekModelForProfile
    );
    if (peek) {
      nextCandidate = { provider: prov, key: peek.key };
      break;
    }
  }

  const isDifferentKey =
    Boolean(lastUsed && nextCandidate) &&
    (lastUsed!.provider !== nextCandidate!.provider || lastUsed!.apiKey !== nextCandidate!.key);

  if (isDifferentKey) {
    onProgress?.(
      progressPercent,
      `⚡ Key Rotation Pacing → ${nextLabel} (${providerDisplayName(nextCandidate!.provider)})...`
    );
    await abortableSleep(DIFFERENT_KEY_PACING_MS, shouldAbort, signal);
    return;
  }

  const refProvider = nextCandidate?.provider ?? lastUsed?.provider;
  const refKey = nextCandidate?.key ?? lastUsed?.apiKey;
  const elapsedMs =
    refProvider && refKey ? Date.now() - getRouterKeyLastUsedAt(refProvider, refKey) : 0;
  const waitMs = Math.max(0, sameKeyMs - elapsedMs);

  if (waitMs < 1000) {
    if (waitMs > 0) {
      await abortableSleep(waitMs, shouldAbort, signal);
    }
    return;
  }

  const waitSec = Math.ceil(waitMs / 1000);
  onLog?.(
    `[Smart Cooldown] Same key wrap-around detected — pacing ${waitSec}s before ${nextLabel} to protect 1-min RPM quota...`,
    'info'
  );
  for (let secLeft = waitSec; secLeft > 0; secLeft--) {
    if (shouldAbort?.() || signal?.aborted) {
      throw new Error('PIPELINE_PAUSED_BY_USER');
    }
    onProgress?.(
      progressPercent,
      `⏳ Quota-Saver Cooldown: ${secLeft}s ကျန် (${nextLabel} မပို့မီ)...`
    );
    await abortableSleep(1000, shouldAbort, signal);
  }
}

function providerDisplayName(provider: AiProviderId): string {
  return provider === 'gemini' ? 'Gemini' : 'Groq';
}

function extractRetryHintSeconds(msg: string, liveRateLimits?: LiveProviderRateLimits): number | undefined {
  if (
    typeof liveRateLimits?.retryAfterSeconds === 'number' &&
    Number.isFinite(liveRateLimits.retryAfterSeconds) &&
    liveRateLimits.retryAfterSeconds > 0
  ) {
    return Math.ceil(liveRateLimits.retryAfterSeconds);
  }
  const m =
    msg.match(/retry\s*(?:in|after)\s*([\d.]+)\s*s/i) ||
    msg.match(/try\s+again\s+in\s+(?:(\d+)m)?([\d.]+)s/i);
  if (m) {
    if (m.length >= 3 && m[2]) {
      const mins = m[1] ? parseInt(m[1], 10) : 0;
      const secs = parseFloat(m[2]);
      const total = mins * 60 + secs;
      if (Number.isFinite(total) && total > 0) return Math.ceil(total);
    } else if (m[1]) {
      const secs = parseFloat(m[1]);
      if (Number.isFinite(secs) && secs > 0) return Math.ceil(secs);
    }
  }
  return undefined;
}

function parseJsonBodySafe<T>(
  rawText: string
): T & { error?: string; isGatewayHtml?: boolean; upstreamStatus?: number } {
  const trimmed = (rawText || '').trim();
  const lowerHead = trimmed.slice(0, 500).toLowerCase();
  if (
    lowerHead.startsWith('<!doctype') ||
    lowerHead.startsWith('<html') ||
    lowerHead.includes('<title>starting server') ||
    lowerHead.includes('502 bad gateway') ||
    lowerHead.includes('503 service') ||
    lowerHead.includes('504 gateway')
  ) {
    const isStartingServer = lowerHead.includes('starting server');
    return {
      isGatewayHtml: true,
      error: isStartingServer
        ? 'GATEWAY_HTML_ERROR: App preview server is temporarily restarting ("Starting Server...").'
        : 'GATEWAY_HTML_ERROR: Proxy gateway timeout or temporary HTML error page.',
    } as T & { error?: string; isGatewayHtml?: boolean; upstreamStatus?: number };
  }
  try {
    return JSON.parse(trimmed) as T & {
      error?: string;
      isGatewayHtml?: boolean;
      upstreamStatus?: number;
    };
  } catch {
    return { error: trimmed.slice(0, 260) } as T & {
      error?: string;
      isGatewayHtml?: boolean;
      upstreamStatus?: number;
    };
  }
}

interface ProviderAttemptOutcome<T> {
  ok: boolean;
  data?: T;
  modelUsed?: string;
  status: number;
  error?: string;
  isRateLimit: boolean;
  isAuthOrCredit: boolean;
  isTimeout: boolean;
  isTransient: boolean;
  retryAfterSec?: number;
}

function classifyHttpFailure(
  status: number,
  errMsg: string,
  timedOut: boolean
): {
  isRateLimit: boolean;
  isAuthOrCredit: boolean;
  isTimeout: boolean;
  isTransient: boolean;
} {
  const lower = (errMsg || '').toLowerCase();
  const isTimeout =
    timedOut ||
    status === 504 ||
    errMsg.includes('SERVER_TIMEOUT') ||
    lower.includes('timed out') ||
    lower.includes('timeout');
  const isNegatedQuota =
    lower.includes('quota ပြည့်ခြင်းမဟုတ်') ||
    lower.includes('not quota') ||
    lower.includes('not a quota');
  const isServerOverload =
    status === 503 ||
    errMsg.includes('503') ||
    errMsg.includes('UNAVAILABLE') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('service unavailable') ||
    isNegatedQuota;
  const isExplicit429 = status === 429 || errMsg.includes('RESOURCE_EXHAUSTED');
  const isRateLimit =
    isExplicit429 ||
    (!isServerOverload &&
      (lower.includes('rate_limit') ||
        lower.includes('rate limit') ||
        lower.includes('too many requests') ||
        isGeminiRpmRateLimitMessage(errMsg)));
  const isAuthError =
    status === 401 ||
    status === 403 ||
    errMsg.includes('API_KEY_INVALID') ||
    lower.includes('api key not valid') ||
    errMsg.includes('PERMISSION_DENIED');
  const isCreditLimit = status === 402;
  const isTransient =
    isTimeout ||
    isServerOverload ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 404 ||
    errMsg.includes('GATEWAY_HTML_ERROR') ||
    lower.includes('malformed json') ||
    lower.includes('empty content');

  return { isRateLimit, isAuthOrCredit: isAuthError || isCreditLimit, isTimeout, isTransient };
}

function findSoonestTransientWaitMs(
  provider: AiProviderId,
  keys: string[],
  models: readonly string[],
  deadIndices: Set<number>
): { hasNonExhaustedCandidate: boolean; minWaitMs: number } {
  const now = Date.now();
  let hasNonExhaustedCandidate = false;
  let minWaitMs = Number.POSITIVE_INFINITY;

  for (let i = 0; i < keys.length; i++) {
    if (deadIndices.has(i)) continue;
    const key = keys[i];
    if (deadKeySet.has(makeKeyId(provider, key))) continue;

    for (const model of models) {
      const persisted = getKeyStatus(provider, key, model, now);
      if (persisted?.status === 'dead_key') {
        break;
      }
      if (
        persisted?.status === 'rpd_exhausted' ||
        isClientKeyModelDailyExhausted(provider, key, model)
      ) {
        continue;
      }
      hasNonExhaustedCandidate = true;
      const inMemCooldownUntil = getRouterKeyCooldownUntil(provider, key, model);
      if (!persisted && inMemCooldownUntil <= now) {
        minWaitMs = 0;
        continue;
      }
      const remMs = Math.max(
        0,
        (persisted ? persisted.expiresAtMs : now) - now,
        inMemCooldownUntil - now
      );
      if (remMs < minWaitMs) {
        minWaitMs = remMs;
      }
    }
  }

  return {
    hasNonExhaustedCandidate,
    minWaitMs: Number.isFinite(minWaitMs) ? minWaitMs : 0,
  };
}

/**
 * Core Unified Multi-Provider Executor:
 * Iterates provider tiers -> Model outer / Key inner (Key-First, Model-Second) ->
 * respects keyHealthStore cooldowns/RPD -> fails over across providers.
 */
async function executeAcrossProviders<T>(params: {
  profile: AiTaskProfile;
  label: string;
  providerOrder?: AiProviderId[];
  getModelsForProvider?: (provider: AiProviderId) => string[];
  progressPercent?: number;
  onLog?: (message: string, level?: LogLevel) => void;
  onProgress?: (percent: number, subText: string) => void;
  shouldAbort?: () => boolean;
  signal?: AbortSignal;
  attemptProvider: (
    provider: AiProviderId,
    apiKey: string,
    keyIndex: number,
    poolSize: number,
    modelName: string
  ) => Promise<ProviderAttemptOutcome<T>>;
}): Promise<{ data: T; providerUsed: AiProviderId; modelUsed: string; keyUsed: string }> {
  const {
    profile,
    label,
    progressPercent = 0,
    onLog,
    onProgress,
    shouldAbort,
    signal,
    attemptProvider,
  } = params;

  const order = params.providerOrder ?? resolveProviderOrder(profile);
  const configuredProviders = order.filter((p) => loadKeysForProvider(p).length > 0);

  if (configuredProviders.length === 0) {
    throw new Error(
      'မိမိကိုယ်ပိုင် API Key (Gemini သို့မဟုတ် Groq) အနည်းဆုံး တစ်ခု ထည့်သွင်းရန် လိုအပ်ပါသည် — Settings (AI Key & စနစ်) တွင် ထည့်သွင်းပေးပါ။'
    );
  }

  let lastError = 'All configured AI providers failed.';
  let sawTimeoutOrMalformed = false;

  const runPass = async (
    passNumber: number
  ): Promise<{ data: T; providerUsed: AiProviderId; modelUsed: string; keyUsed: string } | null> => {
    for (let pIdx = 0; pIdx < configuredProviders.length; pIdx++) {
      const provider = configuredProviders[pIdx];
      const keys = loadKeysForProvider(provider);
      const modelsRaw = params.getModelsForProvider
        ? params.getModelsForProvider(provider)
        : ['*'];
      const candidateModels = modelsRaw.length > 0 ? modelsRaw : ['*'];

      let tierHadAttempt = false;
      for (const candidateModel of candidateModels) {
        const triedKeysThisModel = new Set<string>();
        let modelWaitPasses = 0;

        modelRetryLoop: while (modelWaitPasses < 24) {
          if (shouldAbort?.() || signal?.aborted) {
            throw new Error('PIPELINE_PAUSED_BY_USER');
          }

          const picked = pickNextHealthyKey(
            provider,
            keys,
            triedKeysThisModel,
            true,
            candidateModel
          );
          if (!picked) {
            if (
              !everyKeyTerminalOnModel(
                provider,
                keys,
                candidateModel,
                modelSweepDeps.isRouterDeadKey
              )
            ) {
              const waitPlan = computeEarliestRunnableWaitMs(
                provider,
                keys,
                candidateModel,
                modelSweepDeps
              );
              if (waitPlan.hasCandidate && waitPlan.minWaitMs <= 90_000) {
                if (waitPlan.minWaitMs > 0) {
                  await waitWithRpmCountdown({
                    waitMs: waitPlan.minWaitMs + 300,
                    label,
                    providerLabel: `${providerDisplayName(provider)} ${candidateModel} (RPM slot)`,
                    progressPercent,
                    onLog,
                    onProgress,
                    shouldAbort,
                    signal,
                  });
                }
                triedKeysThisModel.clear();
                modelWaitPasses++;
                continue modelRetryLoop;
              }
            }
            break modelRetryLoop;
          }

          const { key: activeKey, index: keyIdx } = picked;
          triedKeysThisModel.add(activeKey);

          const persisted = getKeyStatus(provider, activeKey, candidateModel);
          if (persisted?.status === 'dead_key') {
            markRouterKeyDead(provider, activeKey);
            continue modelRetryLoop;
          }
          if (
            persisted?.status === 'rpd_exhausted' ||
            isClientKeyModelDailyExhausted(provider, activeKey, candidateModel)
          ) {
            continue modelRetryLoop;
          }

          tierHadAttempt = true;
          markRouterKeyUsed(provider, activeKey);

          const providerName = providerDisplayName(provider);
          const keyBadge = `${providerName} Key #${keyIdx + 1}/${keys.length}`;

          if (passNumber > 1 || pIdx > 0 || triedKeysThisModel.size > 1) {
            onProgress?.(
              progressPercent,
              `${label} · ${keyBadge}${pIdx > 0 ? ' (Fallback)' : ''}...`
            );
          }

          const outcome = await attemptProvider(
            provider,
            activeKey,
            keyIdx,
            keys.length,
            candidateModel
          );

          if (outcome.ok && outcome.data !== undefined) {
            persistHealthyKey(provider, activeKey);
            lastSuccessKeyByProfile.set(profile, { provider, apiKey: activeKey });
            return {
              data: outcome.data,
              providerUsed: provider,
              modelUsed: outcome.modelUsed || candidateModel || providerName,
              keyUsed: activeKey,
            };
          }

          const errText = outcome.error || `${providerName} HTTP ${outcome.status}`;
          lastError = `${providerName} (${maskKeyShort(activeKey)}): ${errText}`;
          if (outcome.isTimeout || errText.toLowerCase().includes('malformed json')) {
            sawTimeoutOrMalformed = true;
          }

          if (outcome.status === 402) {
            markKeyStatus({
              provider,
              apiKey: activeKey,
              model: candidateModel,
              status: 'rpd_exhausted',
              ttlMs: 6 * 60 * 60 * 1000,
              detail: errText,
            });
            markRouterKeyCooldown(provider, activeKey, 6 * 60 * 60 * 1000, candidateModel);
          } else if (outcome.isAuthOrCredit) {
            markKeyStatus({
              provider,
              apiKey: activeKey,
              model: '*',
              status: 'dead_key',
              detail: errText,
            });
            markRouterKeyDead(provider, activeKey);
            onLog?.(
              `[AI Router] ${keyBadge} rejected (HTTP ${outcome.status}) on ${label}. Rotating immediately...`,
              'warn'
            );
          } else if (outcome.isRateLimit) {
            const forceRpmOnly = isGeminiRpmRateLimitMessage(errText);
            const isDaily =
              !forceRpmOnly && isExplicitDailyRpdText(errText, outcome.retryAfterSec);
            if (isDaily) {
              markKeyStatus({
                provider,
                apiKey: activeKey,
                model: candidateModel,
                status: 'rpd_exhausted',
                retryAfterSec: outcome.retryAfterSec,
                detail: errText,
              });
            } else {
              const entry = markKeyStatus({
                provider,
                apiKey: activeKey,
                model: candidateModel,
                status: 'rpm_cooldown',
                retryAfterSec: outcome.retryAfterSec,
                detail: errText,
              });
              const coolMs = entry ? Math.max(15_000, entry.expiresAtMs - Date.now()) : 65_000;
              markRouterKeyCooldown(provider, activeKey, coolMs, candidateModel);
            }
            onLog?.(
              `[AI Router] ${keyBadge} hit HTTP 429 rate limit on ${label} (${candidateModel}). Rotating...`,
              'warn'
            );
          } else if (outcome.status === 503 || outcome.status === 504 || outcome.isTimeout) {
            markKeyStatus({
              provider,
              apiKey: activeKey,
              model: candidateModel,
              status: 'busy_503',
              detail: errText,
            });
            markRouterKeyCooldown(provider, activeKey, 20_000, candidateModel);
            onLog?.(
              `[AI Router] ${keyBadge} hit ${outcome.isTimeout ? 'timeout (504)' : 'HTTP 503'} on ${label}. Cooling 20s & rotating...`,
              'warn'
            );
          } else if (outcome.isTransient) {
            const coolMs = outcome.status === 404 || outcome.status === 400 ? 10_000 : 20_000;
            markRouterKeyCooldown(provider, activeKey, coolMs, candidateModel);
            onLog?.(
              `[AI Router] ${keyBadge} hit HTTP ${outcome.status} on ${label}. Rotating...`,
              'warn'
            );
          } else {
            markRouterKeyCooldown(provider, activeKey, 15_000, candidateModel);
            onLog?.(`[AI Router] ${keyBadge} failed on ${label}: ${errText.slice(0, 160)}`, 'warn');
          }

          const hasMoreHealthyInModel = Boolean(
            pickNextHealthyKey(provider, keys, triedKeysThisModel, false, candidateModel)
          );
          if (hasMoreHealthyInModel) {
            onProgress?.(
              progressPercent,
              `🔄 ${label} · Rotating to next ${providerName} key...`
            );
            await abortableSleep(KEY_ROTATION_DELAY_MS, shouldAbort, signal);
            continue;
          }
        }
      }

      if (pIdx < configuredProviders.length - 1) {
        const nextProv = configuredProviders[pIdx + 1];
        onLog?.(
          `[AI Router] ${providerDisplayName(provider)} pool ${tierHadAttempt ? 'exhausted/cooling' : 'cooling'} on ${label} -> Failing over to ${providerDisplayName(nextProv)}...`,
          'warn'
        );
        onProgress?.(
          progressPercent,
          `⚡ ${label} · ${providerDisplayName(provider)} → ${providerDisplayName(nextProv)} fallback...`
        );
        await abortableSleep(KEY_ROTATION_DELAY_MS, shouldAbort, signal);
      }
    }
    return null;
  };

  // Pass 1 across all healthy keys & provider tiers
  const firstPass = await runPass(1);
  if (firstPass) return firstPass;

  // Pass 2: if every key across all tiers is cooling down, wait if the soonest key unlocks within <= 35s (Burmese) or <= 20s
  const maxShortWaitMs =
    profile === 'burmese_translate' ? 35_000 : MAX_SHORT_COOLDOWN_WAIT_MS;
  const modelsByProvider: Partial<Record<AiProviderId, readonly string[]>> | undefined =
    params.getModelsForProvider
      ? Object.fromEntries(configuredProviders.map((p) => [p, params.getModelsForProvider!(p)]))
      : undefined;
  const soonest = findSoonestCoolingProviderKey(configuredProviders, modelsByProvider);
  if (soonest && soonest.waitMs > 0 && soonest.waitMs <= maxShortWaitMs) {
    const waitSec = Math.ceil(soonest.waitMs / 1000);
    onLog?.(
      `[AI Router] All providers briefly cooling on ${label}. Waiting ${waitSec}s for ${providerDisplayName(
        soonest.provider
      )} cooldown to expire...`,
      'warn'
    );
    for (let s = waitSec; s > 0; s--) {
      if (shouldAbort?.() || signal?.aborted) {
        throw new Error('PIPELINE_PAUSED_BY_USER');
      }
      onProgress?.(
        progressPercent,
        `⏳ ${label} · All keys cooling (${s}s left for ${providerDisplayName(soonest.provider)})...`
      );
      await abortableSleep(1000, shouldAbort, signal);
    }
    clearRouterKeyCooldowns(soonest.provider, soonest.key);
    const secondPass = await runPass(2);
    if (secondPass) return secondPass;
  }

  const prefix = sawTimeoutOrMalformed ? 'AI_ROUTER_TIMEOUT_OR_JSON: ' : '';
  throw new Error(`${prefix}${label} failed across all providers — ${lastError}`);
}

// ============================================================================
// Task Profile 1: Burmese Subtitle Translation (`burmese_translate`)
// Stage 3 — Burmese Writer (Gemini Dedicated, 100% Gemini Quota)
// Locked Chain: ['gemini-4-hydrogen', 'gemini-3.8-flash']
// Strictly Key-First, Model-Second with per-model rateLimitedKeyIndices scope
// and ZERO silent fallback to flash-lite, Groq, or OpenRouter.
// ============================================================================

export async function executeBurmeseTranslateTask(params: {
  geminiModel: GeminiModelOption;
  systemInstruction: string;
  promptContent: string;
  sourceLang: 'zh' | 'en';
  singleLanguageOnly?: boolean;
  label: string;
  progressPercent?: number;
  routingMode?: ProviderRoutingMode;
  geminiOnlyIfConfigured?: boolean;
  onLog?: (message: string, level?: LogLevel) => void;
  onProgress?: (percent: number, subText: string) => void;
  shouldAbort?: () => boolean;
  signal?: AbortSignal;
}): Promise<{
  items: TranslatedItemOutput[];
  providerUsed: AiProviderId;
  modelUsed: string;
  keyUsed: string;
}> {
  const {
    geminiModel,
    systemInstruction,
    promptContent,
    sourceLang,
    singleLanguageOnly,
    label,
    onLog,
    shouldAbort,
    signal,
  } = params;

  const geminiKeys = loadGeminiKeysOrdered();
  const lockedGeminiChain: readonly GeminiModelOption[] =
    buildGeminiQualityModelChain(geminiModel);

  if (geminiKeys.length === 0) {
    throw new Error(
      `STAGE_POOL_EXHAUSTED [Gemini Burmese Writer (${lockedGeminiChain.join(' -> ')})]: မြန်မာစာ ဘာသာပြန်ရန် Gemini API Key ထည့်သွင်းထားခြင်း မရှိပါ။ Gemini API Key (AIza...) ထည့်သွင်းပြီး Resume နှိပ်ပါ။ (No Gemini API key configured for Stage 3 Burmese Writer. Add a Gemini API key and click Resume.)`
    );
  }

  const estInputTokens =
    estimateTextTokens(systemInstruction) + estimateTextTokens(promptContent);

  const startKeyIdx = providerRrCursor.gemini % geminiKeys.length;

  const deadGeminiKeyIndices = new Set<number>();
  let sawQuotaExhausted = false;
  let sawServerOverload = false;
  let sawTimeout = false;
  let sawNonQuotaError = false;
  let sawExplicitDailyRpdOnly = false;
  let minTransientRetrySec: number | undefined;
  let lastError = 'All Gemini keys and models exhausted.';
  let consecutiveHydrogenTransient = 0;
  const transientSweepsPerModel = new Map<number, number>();

  for (let pass = 1; pass <= 2; pass++) {
    if (pass === 2) {
      if (!sawQuotaExhausted && !sawServerOverload && !sawTimeout && sawNonQuotaError) {
        break;
      }
      const { hasNonExhaustedCandidate, minWaitMs } = findSoonestTransientWaitMs(
        'gemini',
        geminiKeys,
        lockedGeminiChain,
        deadGeminiKeyIndices
      );
      if (!hasNonExhaustedCandidate || minWaitMs > 90_000) {
        break;
      }
      if (minWaitMs > 0) {
        await waitWithRpmCountdown({
          waitMs: minWaitMs + 400,
          label,
          providerLabel: 'Gemini API (Transient Cooldown Auto-Retry)',
          progressPercent: params.progressPercent,
          onLog,
          onProgress: params.onProgress,
          shouldAbort,
          signal,
        });
      }
    }

  let mIdx = 0;
  modelSweepLoop: while (mIdx < lockedGeminiChain.length) {
    const candidateModel = lockedGeminiChain[mIdx];
    const rateLimitedKeyIndices = new Set<number>();
    let leaveHydrogenThisBatch = false;
    let sweepAttemptedCount = 0;
    let sweepTransientNonRpmCount = 0;
    let sweepRpmCooldownCount = 0;

    const orderedGeminiIndices = sortKeyIndicesForModelSweep(
      'gemini',
      geminiKeys,
      candidateModel,
      startKeyIdx,
      modelSweepDeps
    );

    for (let orderPos = 0; orderPos < orderedGeminiIndices.length; orderPos++) {
      if (shouldAbort?.() || signal?.aborted) {
        throw new Error('PIPELINE_PAUSED_BY_USER');
      }

      const keyIdx = orderedGeminiIndices[orderPos];
      if (deadGeminiKeyIndices.has(keyIdx) || rateLimitedKeyIndices.has(keyIdx)) {
        continue;
      }

      const apiKey = geminiKeys[keyIdx];
      const keyId = makeKeyId('gemini', apiKey);
      if (deadKeySet.has(keyId)) {
        deadGeminiKeyIndices.add(keyIdx);
        continue;
      }

      const persisted = getKeyStatus('gemini', apiKey, candidateModel);
      if (persisted?.status === 'dead_key') {
        deadKeySet.add(keyId);
        deadGeminiKeyIndices.add(keyIdx);
        continue;
      }
      if (
        persisted?.status === 'rpd_exhausted' ||
        isClientKeyModelDailyExhausted('gemini', apiKey, candidateModel)
      ) {
        sawQuotaExhausted = true;
        rateLimitedKeyIndices.add(keyIdx);
        continue;
      }
      if (persisted?.status === 'busy_503') {
        sawServerOverload = true;
        rateLimitedKeyIndices.add(keyIdx);
        continue;
      }
      if (persisted?.status === 'rpm_cooldown') {
        sawQuotaExhausted = true;
        rateLimitedKeyIndices.add(keyIdx);
        continue;
      }

      if (!tryAcquireKeyModelLease('gemini', apiKey, candidateModel)) {
        continue;
      }

      // Zero-RPM-Hit Pre-Flight Guard (Hydrogen: 4 RPM / 15.5s same-key, Flash: 8 RPM / 7.5s same-key)
      const rpmWaitMs = getClientKeyRpmWaitMs('gemini', apiKey, candidateModel);
      if (rpmWaitMs > 0) {
        await waitWithRpmCountdown({
          waitMs: rpmWaitMs,
          label,
          providerLabel: `Gemini Key #${keyIdx + 1} (${candidateModel})`,
          progressPercent: params.progressPercent,
          onLog,
          onProgress: params.onProgress,
          shouldAbort,
          signal,
        });
      }

      recordClientKeyCall('gemini', apiKey, candidateModel);
      onLog?.(
        `[Stage 3] Key #${keyIdx + 1}/${geminiKeys.length} (…${apiKey.slice(-4)}) -> ${candidateModel}`,
        'info'
      );

      let fetchOutcome: FetchTimeoutResult;
      try {
        fetchOutcome = await fetchWithAbortTimeout(
          '/api/gemini/translate',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: candidateModel,
              systemInstruction,
              promptContent,
              sourceLang,
              singleLanguageOnly: singleLanguageOnly || undefined,
              geminiApiKey: apiKey,
              pinnedApiKey: apiKey,
              timeoutMs: SERVER_AI_TIMEOUT_MS,
              maxModelAttempts: 1,
            }),
          },
          CLIENT_AI_TIMEOUT_MS,
          shouldAbort,
          signal
        );
      } finally {
        releaseKeyModelLease('gemini', apiKey, candidateModel);
      }
      const { response, timedOut, networkError } = fetchOutcome;

      markRouterKeyUsed('gemini', apiKey);
      sweepAttemptedCount += 1;

      if (timedOut || !response) {
        sawTimeout = true;
        sweepTransientNonRpmCount += 1;
        lastError = networkError || `Gemini (${candidateModel}) translate timed out.`;
        rateLimitedKeyIndices.add(keyIdx);
        if (candidateModel === 'gemini-4-hydrogen') {
          consecutiveHydrogenTransient += 1;
          if (consecutiveHydrogenTransient >= 3) {
            onLog?.(
              '[Stage 3] gemini-4-hydrogen hit 3 consecutive transient errors (timeout/network/5xx) — temporarily falling back to gemini-3.8-flash for this batch',
              'warn'
            );
            leaveHydrogenThisBatch = true;
            break;
          }
        }
        if (orderPos < orderedGeminiIndices.length - 1) {
          onLog?.(
            `[Gemini Pool] Key #${keyIdx + 1}/${geminiKeys.length} timed out on ${candidateModel} (${label}). Rotating to next Gemini key...`,
            'warn'
          );
          await abortableSleep(SERVER_503_BACKOFF_MS, shouldAbort, signal);
        }
        continue;
      }

      const rawText = await response.text();
      const payload = parseJsonBodySafe<{
        items?: TranslatedItemOutput[];
        modelUsed?: string;
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          totalTokenCount?: number;
        };
      }>(rawText);

      if (response.ok && Array.isArray(payload.items)) {
        const usedModel = payload.modelUsed || candidateModel;
        persistHealthyKey('gemini', apiKey);
        providerRrCursor.gemini = (keyIdx + 1) % geminiKeys.length;
        lastSuccessKeyByProfile.set('burmese_translate', {
          provider: 'gemini',
          apiKey,
        });
        recordApiQuotaUsage({
          provider: 'gemini',
          apiKey,
          category: 'translate',
          modelUsed: usedModel,
          usageMetadata: payload.usageMetadata,
          estimatedTokens: estInputTokens + estimateTextTokens(JSON.stringify(payload.items)),
        });
        return {
          items: payload.items,
          providerUsed: 'gemini',
          modelUsed: usedModel,
          keyUsed: apiKey,
        };
      }

      const effectiveStatus =
        typeof payload.upstreamStatus === 'number' ? payload.upstreamStatus : response.status;
      const errMsg = payload.error || `Gemini Translate HTTP ${effectiveStatus}`;
      lastError = errMsg;
      const flags = classifyHttpFailure(effectiveStatus, errMsg, false);
      const retrySec = extractRetryHintSeconds(errMsg);
      const isServer503 =
        effectiveStatus === 503 ||
        errMsg.includes('503') ||
        errMsg.includes('UNAVAILABLE') ||
        errMsg.toLowerCase().includes('high demand') ||
        errMsg.toLowerCase().includes('overloaded');
      const isTransientUpstream5xx =
        !flags.isRateLimit &&
        !flags.isAuthOrCredit &&
        (isServer503 ||
          flags.isTimeout ||
          effectiveStatus === 500 ||
          effectiveStatus === 502 ||
          effectiveStatus === 504 ||
          Boolean(payload.isGatewayHtml) ||
          errMsg.includes('GATEWAY_HTML_ERROR'));

      // Guardrail #3: Do NOT reset consecutiveHydrogenTransient on 429 RPM/RPD so mixed 429+5xx sweeps
      // still trigger fast batch-only fallback to gemini-3.8-flash without persisting 5xx in keyHealthStore.
      if (candidateModel === 'gemini-4-hydrogen') {
        if (
          isTransientUpstream5xx ||
          (!flags.isRateLimit && !flags.isAuthOrCredit && effectiveStatus >= 400)
        ) {
          consecutiveHydrogenTransient += 1;
        }
      }

      if (effectiveStatus === 402) {
        sawQuotaExhausted = true;
        rateLimitedKeyIndices.add(keyIdx);
        markKeyStatus({
          provider: 'gemini',
          apiKey,
          model: candidateModel,
          status: 'rpd_exhausted',
          ttlMs: 6 * 60 * 60 * 1000,
          detail: errMsg,
        });
        markRouterKeyCooldown('gemini', apiKey, 6 * 60 * 60 * 1000, candidateModel);
        recordApiQuotaUsage({
          provider: 'gemini',
          apiKey,
          category: 'translate',
          modelUsed: candidateModel,
          estimatedTokens: estInputTokens,
          isRateLimitHit: true,
          retryAfterSeconds: 3600,
          errorSummary: `Gemini Credit/Quota Limit (HTTP 402 · ${candidateModel})`,
        });
      } else if (flags.isAuthOrCredit || errMsg.toLowerCase().includes('free tier is not available')) {
        deadGeminiKeyIndices.add(keyIdx);
        markRouterKeyDead('gemini', apiKey);
        markKeyStatus({
          provider: 'gemini',
          apiKey,
          model: '*',
          status: 'dead_key',
          detail: errMsg,
        });
        recordApiQuotaUsage({
          provider: 'gemini',
          apiKey,
          category: 'translate',
          modelUsed: candidateModel,
          isInvalidKey: true,
          errorSummary: errMsg.toLowerCase().includes('free tier is not available')
            ? 'Free Tier သုံးခွင့်မရှိသော Project (HTTP 403)'
            : `Gemini Key မမှန်ပါ (HTTP ${effectiveStatus})`,
        });
      } else if (isServer503 && !flags.isRateLimit) {
        sawServerOverload = true;
        sweepTransientNonRpmCount += 1;
        rateLimitedKeyIndices.add(keyIdx);
        if (candidateModel === 'gemini-4-hydrogen' && consecutiveHydrogenTransient >= 3) {
          onLog?.(
            '[Stage 3] gemini-4-hydrogen hit 3 consecutive transient errors (timeout/network/5xx) — temporarily falling back to gemini-3.8-flash for this batch',
            'warn'
          );
          leaveHydrogenThisBatch = true;
          break;
        }
        onLog?.(
          `[Gemini Server Busy 503] Key #${keyIdx + 1}/${geminiKeys.length} တွင် Google Server ခေတ္တကျပ်နေသည် (${candidateModel} — Quota ပြည့်ခြင်းမဟုတ်ပါ)။ 0.8s စောင့်ပြီး နောက် Key ဖြင့် စမ်းပါမည်...`,
          'warn'
        );
        await abortableSleep(SERVER_503_BACKOFF_MS, shouldAbort, signal);
        continue;
      } else if (flags.isRateLimit) {
        sawQuotaExhausted = true;
        rateLimitedKeyIndices.add(keyIdx);
        const forceRpmOnly = isGeminiRpmRateLimitMessage(errMsg);
        const isExplicitDailyRpd =
          !forceRpmOnly && isExplicitDailyRpdText(errMsg, retrySec);
        if (isExplicitDailyRpd) {
          sawExplicitDailyRpdOnly = true;
          markClientKeyModelDailyExhausted('gemini', apiKey, candidateModel);
        } else {
          sweepRpmCooldownCount += 1;
          const entry = markKeyStatus({
            provider: 'gemini',
            apiKey,
            model: candidateModel,
            status: 'rpm_cooldown',
            retryAfterSec: retrySec,
            detail: errMsg,
          });
          const coolMs = entry ? Math.max(15_000, entry.expiresAtMs - Date.now()) : 65_000;
          markRouterKeyCooldown('gemini', apiKey, coolMs, candidateModel);
          const coolSec = Math.ceil(coolMs / 1000);
          minTransientRetrySec =
            minTransientRetrySec === undefined ? coolSec : Math.min(minTransientRetrySec, coolSec);
        }
        recordApiQuotaUsage({
          provider: 'gemini',
          apiKey,
          category: 'translate',
          modelUsed: candidateModel,
          estimatedTokens: estInputTokens,
          isRateLimitHit: true,
          retryAfterSeconds: retrySec,
          errorSummary: isExplicitDailyRpd
            ? `Gemini RPD နေ့စဉ် Quota ပြည့် (${candidateModel})`
            : `Gemini HTTP 429 Rate Limit (${candidateModel})`,
        });
      } else if (isTransientUpstream5xx) {
        if (flags.isTimeout) {
          sawTimeout = true;
        } else {
          sawServerOverload = true;
        }
        sweepTransientNonRpmCount += 1;
        rateLimitedKeyIndices.add(keyIdx);
        if (candidateModel === 'gemini-4-hydrogen' && consecutiveHydrogenTransient >= 3) {
          onLog?.(
            '[Stage 3] gemini-4-hydrogen hit 3 consecutive transient errors (timeout/network/5xx) — temporarily falling back to gemini-3.8-flash for this batch',
            'warn'
          );
          leaveHydrogenThisBatch = true;
          break;
        }
        if (orderPos < orderedGeminiIndices.length - 1) {
          onLog?.(
            `[Gemini Pool] Key #${keyIdx + 1}/${geminiKeys.length} hit HTTP ${effectiveStatus} on ${candidateModel} (${label}). Rotating to next Gemini key...`,
            'warn'
          );
          await abortableSleep(SERVER_503_BACKOFF_MS, shouldAbort, signal);
        }
        continue;
      } else {
        sawNonQuotaError = true;
        sweepTransientNonRpmCount += 1;
        rateLimitedKeyIndices.add(keyIdx);
        if (candidateModel === 'gemini-4-hydrogen' && consecutiveHydrogenTransient >= 3) {
          onLog?.(
            '[Stage 3] gemini-4-hydrogen hit 3 consecutive HTTP/transient errors — temporarily falling back to gemini-3.8-flash for this batch',
            'warn'
          );
          leaveHydrogenThisBatch = true;
          break;
        }
      }

      if (orderPos < orderedGeminiIndices.length - 1) {
        onLog?.(
          `[Gemini Pool] Key #${keyIdx + 1}/${geminiKeys.length} hit HTTP ${effectiveStatus} on ${candidateModel} (${label}). Rotating to next Gemini key...`,
          'warn'
        );
        await abortableSleep(KEY_ROTATION_DELAY_MS, shouldAbort, signal);
      }
    }

    if (leaveHydrogenThisBatch) {
      mIdx++;
      continue;
    }

    if (deadGeminiKeyIndices.size >= geminiKeys.length) {
      break modelSweepLoop;
    }

    if (
      everyKeyTerminalOnModel(
        'gemini',
        geminiKeys,
        candidateModel,
        modelSweepDeps.isRouterDeadKey,
        deadGeminiKeyIndices
      )
    ) {
      mIdx++;
      await abortableSleep(KEY_ROTATION_DELAY_MS, shouldAbort, signal);
      continue;
    }

    const modelSweepAttempts = (transientSweepsPerModel.get(mIdx) ?? 0) + 1;
    transientSweepsPerModel.set(mIdx, modelSweepAttempts);

    // Hard Anti-Infinite-Loop Guard: if full sweep completed with 0 successes due to transient 5xx/400/timeout
    // (either no RPM cooldowns, or >=3 transient errors / majority non-429 failures), advance mIdx++ for this batch only.
    if (
      sweepAttemptedCount > 0 &&
      sweepTransientNonRpmCount > 0 &&
      (sweepRpmCooldownCount === 0 ||
        sweepTransientNonRpmCount >= 3 ||
        sweepTransientNonRpmCount >= Math.ceil(sweepAttemptedCount / 2))
    ) {
      mIdx++;
      if (mIdx < lockedGeminiChain.length) {
        const nextModel = lockedGeminiChain[mIdx];
        onLog?.(
          `[Gemini Pool · Guard] Full sweep on ${candidateModel} finished with ${sweepTransientNonRpmCount} transient/HTTP error(s) — advancing to ${nextModel} for this batch.`,
          'warn'
        );
        await abortableSleep(KEY_ROTATION_DELAY_MS, shouldAbort, signal);
      }
      continue;
    }

    const waitPlan = computeEarliestRunnableWaitMs(
      'gemini',
      geminiKeys,
      candidateModel,
      modelSweepDeps,
      deadGeminiKeyIndices
    );
    if (
      waitPlan.hasCandidate &&
      waitPlan.minWaitMs > 0 &&
      waitPlan.minWaitMs <= 120_000 &&
      modelSweepAttempts < 3
    ) {
      onLog?.(
        `[Gemini Pool · Option A] ${candidateModel} · တိုတောင်းဆုံး RPM slot ${Math.ceil(
          waitPlan.minWaitMs / 1000
        )}s စောင့်နေသည် (Model #2 သို့ မကျော်ပါ) — ${label}`,
        'warn'
      );
      await waitWithRpmCountdown({
        waitMs: waitPlan.minWaitMs + 300,
        label,
        providerLabel: `Gemini ${candidateModel} (RPM slot)`,
        progressPercent: params.progressPercent,
        onLog,
        onProgress: params.onProgress,
        shouldAbort,
        signal,
      });
      continue modelSweepLoop;
    }

    mIdx++;
    if (mIdx < lockedGeminiChain.length) {
      const nextModel = lockedGeminiChain[mIdx];
      onLog?.(
        `[Gemini Pool] Model ${candidateModel} — key အားလုံး RPD/dead ဖြစ်သွားပါပြီ။ ${nextModel} သို့ ကူးပြောင်းမည်...`,
        'warn'
      );
      await abortableSleep(KEY_ROTATION_DELAY_MS, shouldAbort, signal);
    }
  }
  }

  if (deadGeminiKeyIndices.size >= geminiKeys.length) {
    throw new Error(
      `ထည့်သွင်းထားသော Gemini API Key အားလုံးသည် Free Tier သုံးခွင့်မရှိသော Project (HTTP 403) သို့မဟုတ် Key မှားယွင်းနေပါသည်။ API Key Monitor တွင် "Key အားလုံး Free Tier စစ်မည်" နှိပ်၍ စစ်ဆေးပါ။ [${lastError.slice(0, 180)}]`
    );
  }
  if ((sawServerOverload || sawTimeout) && !sawQuotaExhausted) {
    throw new Error(
      `Google Gemini Server ခေတ္တဝန်အားများနေပါသည် (HTTP 503 High Demand / Timeout — Quota ပြည့်ခြင်းမဟုတ်ပါ)။ စက္ကန့်အနည်းငယ်စောင့်ပြီး Resume ပြန်နှိပ်ပါ။`
    );
  }
  if (!sawQuotaExhausted && sawNonQuotaError) {
    throw new Error(
      `Google Gemini (${lockedGeminiChain.join(' -> ')}) ${label} တွင် Request/Response အမှားဖြစ်ပွားပါသည် (Quota ပြည့်ခြင်းမဟုတ်ပါ)။ [${lastError.slice(0, 180)}]`
    );
  }
  const everyKeyTerminalOnChain = lockedGeminiChain.every((modelName) =>
    everyKeyTerminalOnModel(
      'gemini',
      geminiKeys,
      modelName,
      modelSweepDeps.isRouterDeadKey,
      deadGeminiKeyIndices
    )
  );

  if (sawQuotaExhausted && !everyKeyTerminalOnChain) {
    const retryHintSec = minTransientRetrySec ?? 60;
    throw new Error(
      `STAGE_POOL_EXHAUSTED [Gemini Burmese Writer (${lockedGeminiChain.join(' -> ')}) · 1-Min RPM]: ${label} အတွက် Gemini API Key များတွင် ၁ မိနစ် RPM နှုန်းထား ခေတ္တပြည့်သွားပါသည် (နေ့စဉ် RPD ကုန်ခြင်းမဟုတ်ပါ)။ ~${retryHintSec}s စောင့်ပြီး Resume ပြန်နှိပ်ပါ (သို့) Gemini Key ထပ်ထည့်ပါ။ [${lastError.slice(0, 180)}]`
    );
  }

  if (everyKeyTerminalOnChain && (sawExplicitDailyRpdOnly || sawQuotaExhausted)) {
    throw new Error(
      `STAGE_POOL_EXHAUSTED [Gemini Burmese Writer (${lockedGeminiChain.join(' -> ')})]: ${label} အတွက် Gemini API Key အားလုံး (${lockedGeminiChain.join(' နှင့် ')}) တွင် နေ့စဉ် RPD/Quota ပြည့်သွားပါပြီ။ Gemini API Key အသစ်ထပ်ထည့်ပါ သို့မဟုတ် ခေတ္တစောင့်ပြီး Resume နှိပ်ပါ။ (All Gemini API keys exhausted across ${lockedGeminiChain.join(' -> ')}. Add a new Gemini API key or wait briefly and click Resume.) [${lastError.slice(0, 180)}]`
    );
  }

  throw new Error(
    `Google Gemini (${lockedGeminiChain.join(' -> ')}) ${label} တွင် Request/Response အမှားဖြစ်ပွားပါသည် (Quota ပြည့်ခြင်းမဟုတ်ပါ)။ [${lastError.slice(0, 180)}]`
  );
}

// ============================================================================
// Task Profile 2: On-Screen Vision OCR (`vision_ocr`)
// Stage 2B — Split-Bucket Primary: Gemini Vision ('gemini-3.6-flash' -> 'gemini-3.5-flash-lite')
//            -> Automatic Fallback: Groq Qwen Vision ('qwen/qwen3.8-27b' JSON mode)
// Strictly Key-First, Model-Second with per-model health/cooldown isolation (0% Stage 3 clash)
// ============================================================================

function parseVisionOcrContentResponse(rawContent: string): {
  rawItems: Array<Record<string, unknown>>;
  sceneBeat?: string;
  validJson: boolean;
} {
  let rawItems: Array<Record<string, unknown>> = [];
  let sceneBeat: string | undefined;
  let validJson = false;

  const cleanedContent = rawContent
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const firstBrace = cleanedContent.indexOf('{');
  const lastBrace = cleanedContent.lastIndexOf('}');
  const firstBracket = cleanedContent.indexOf('[');
  if (
    firstBrace !== -1 &&
    lastBrace > firstBrace &&
    (firstBracket === -1 || firstBrace < firstBracket)
  ) {
    try {
      const parsedObj = JSON.parse(
        cleanedContent.slice(firstBrace, lastBrace + 1)
      ) as Record<string, unknown>;
      if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
        const candidateCaptions =
          parsedObj.captions ?? parsedObj.items ?? parsedObj.subtitles;
        if (Array.isArray(candidateCaptions)) {
          rawItems = candidateCaptions.filter(
            (it): it is Record<string, unknown> => Boolean(it && typeof it === 'object')
          );
          validJson = true;
        } else if ('sceneBeat' in parsedObj || 'captions' in parsedObj) {
          rawItems = [];
          validJson = true;
        }
        if (
          typeof parsedObj.sceneBeat === 'string' &&
          parsedObj.sceneBeat.trim().length > 0
        ) {
          sceneBeat = parsedObj.sceneBeat.trim().replace(/\s+/g, ' ');
        }
      }
    } catch {
      // Fall through to resilient array & regex fallback below
    }
  }

  if (!validJson) {
    try {
      rawItems = parseJsonArrayFromLlmText<Record<string, unknown>>(rawContent);
      validJson = true;
    } catch {
      if (rawContent.trim() === '[]' || rawContent.includes('[]')) {
        rawItems = [];
        validJson = true;
      }
    }
    if (!sceneBeat) {
      const beatMatch = cleanedContent.match(/"sceneBeat"\s*:\s*"([^"]+)"/i);
      if (beatMatch?.[1]?.trim()) {
        sceneBeat = beatMatch[1].trim().replace(/\s+/g, ' ');
      }
    }
  }

  return { rawItems, sceneBeat, validJson };
}

interface VisionPayloadResponse {
  content?: string;
  modelUsed?: string;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
  rateLimits?: LiveProviderRateLimits;
  error?: string;
  isGatewayHtml?: boolean;
  upstreamStatus?: number;
}

async function postJsonWithGatewayRetry(params: {
  url: string;
  bodyBuilder: (useReducedDetail: boolean) => string;
  label: string;
  progressPercent?: number;
  onLog?: (message: string, level?: LogLevel) => void;
  onProgress?: (percent: number, subText: string) => void;
  shouldAbort?: () => boolean;
  signal?: AbortSignal;
}): Promise<{
  response: Response | null;
  timedOut: boolean;
  networkError?: string;
  payload: VisionPayloadResponse;
}> {
  const GATEWAY_RETRY_DELAYS_MS = [4_000, 6_000, 8_000];
  let response: Response | null = null;
  let timedOut = false;
  let networkError: string | undefined;
  let payload: VisionPayloadResponse = {};
  let useReducedDetail = false;

  for (let gwAttempt = 0; gwAttempt <= GATEWAY_RETRY_DELAYS_MS.length; gwAttempt++) {
    const res = await fetchWithAbortTimeout(
      params.url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: params.bodyBuilder(useReducedDetail),
      },
      CLIENT_VISION_TIMEOUT_MS,
      params.shouldAbort,
      params.signal
    );
    response = res.response;
    timedOut = res.timedOut;
    networkError = res.networkError;

    if (timedOut || !response) {
      break;
    }

    const rawText = await response.text();
    payload = parseJsonBodySafe<VisionPayloadResponse>(rawText);

    if (
      !useReducedDetail &&
      (response.status === 413 || payload.upstreamStatus === 413)
    ) {
      useReducedDetail = true;
      continue;
    }

    if (payload.isGatewayHtml) {
      if (gwAttempt < GATEWAY_RETRY_DELAYS_MS.length) {
        const waitMs = GATEWAY_RETRY_DELAYS_MS[gwAttempt];
        const waitSec = Math.round(waitMs / 1000);
        params.onLog?.(
          `[Server Restart Guard] App Server ခေတ္တပြန်စနေသည် ("Starting Server...") — ${waitSec}s စောင့်ပြီး အလိုအလျောက် ပြန်ချိတ်ဆက်မည် (${gwAttempt + 1}/${GATEWAY_RETRY_DELAYS_MS.length})...`,
          'warn'
        );
        params.onProgress?.(
          params.progressPercent ?? 50,
          `🔄 App Server ခေတ္တပြန်စနေသည် — ${waitSec}s အကြာတွင် အလိုအလျောက် ပြန်ချိတ်ဆက်မည် (${params.label})...`
        );
        await abortableSleep(waitMs, params.shouldAbort, params.signal);
        continue;
      }
      throw new Error(
        `GATEWAY_HTML_ERROR: App Server ခေတ္တပြန်စနေပါသည် ("Starting Server..." — Quota ပြည့်ခြင်း မဟုတ်ပါ)။ စက္ကန့်အနည်းငယ်စောင့်ပြီး Resume ပြန်နှိပ်ပါ။`
      );
    }
    break;
  }

  return { response, timedOut, networkError, payload };
}

interface VisionTierOutcome {
  succeeded?: {
    rawItems: Array<Record<string, unknown>>;
    sceneBeat?: string;
    providerUsed: AiProviderId;
    modelUsed: string;
    keyUsed: string;
  };
  deadIndices: Set<number>;
  sawQuotaExhausted: boolean;
  sawServerOverload: boolean;
  sawTimeout: boolean;
  sawAuthOrPermissionError: boolean;
  lastError?: string;
}

async function runVisionProviderTier(params: {
  provider: AiProviderId;
  keys: string[];
  models: readonly string[];
  estImageTokens: number;
  label: string;
  progressPercent?: number;
  deadIndices: Set<number>;
  onLog?: (message: string, level?: LogLevel) => void;
  onProgress?: (percent: number, subText: string) => void;
  shouldAbort?: () => boolean;
  signal?: AbortSignal;
  performCall: (
    apiKey: string,
    candidateModel: string
  ) => Promise<{
    response: Response | null;
    timedOut: boolean;
    networkError?: string;
    payload: VisionPayloadResponse;
  }>;
}): Promise<VisionTierOutcome> {
  const {
    provider,
    keys,
    models,
    estImageTokens,
    label,
    progressPercent,
    deadIndices,
    onLog,
    onProgress,
    shouldAbort,
    signal,
    performCall,
  } = params;

  const provName = providerDisplayName(provider);
  const startKeyIdx = providerRrCursor[provider] % keys.length;
  providerRrCursor[provider] = (providerRrCursor[provider] + 1) % keys.length;

  let sawQuotaExhausted = false;
  let sawServerOverload = false;
  let sawTimeout = false;
  let sawAuthOrPermissionError = false;
  let lastError: string | undefined;

  let mIdx = 0;
  visionModelLoop: while (mIdx < models.length) {
    const candidateModel = models[mIdx];
    const rateLimitedKeyIndices = new Set<number>();

    const orderedIndices = sortKeyIndicesForModelSweep(
      provider,
      keys,
      candidateModel,
      startKeyIdx,
      modelSweepDeps
    );

    for (let orderPos = 0; orderPos < orderedIndices.length; orderPos++) {
      if (shouldAbort?.() || signal?.aborted) {
        throw new Error('PIPELINE_PAUSED_BY_USER');
      }

      const keyIdx = orderedIndices[orderPos];
      if (deadIndices.has(keyIdx) || rateLimitedKeyIndices.has(keyIdx)) {
        continue;
      }

      const apiKey = keys[keyIdx];
      const keyId = makeKeyId(provider, apiKey);
      if (deadKeySet.has(keyId)) {
        deadIndices.add(keyIdx);
        continue;
      }

      const persisted = getKeyStatus(provider, apiKey, candidateModel);
      if (persisted?.status === 'dead_key') {
        deadKeySet.add(keyId);
        deadIndices.add(keyIdx);
        continue;
      }
      if (
        persisted?.status === 'rpd_exhausted' ||
        isClientKeyModelDailyExhausted(provider, apiKey, candidateModel)
      ) {
        sawQuotaExhausted = true;
        rateLimitedKeyIndices.add(keyIdx);
        continue;
      }
      if (persisted?.status === 'busy_503') {
        sawServerOverload = true;
        rateLimitedKeyIndices.add(keyIdx);
        continue;
      }
      if (
        persisted?.status === 'rpm_cooldown' ||
        getRouterKeyCooldownUntil(provider, apiKey, candidateModel) > Date.now()
      ) {
        sawQuotaExhausted = true;
        rateLimitedKeyIndices.add(keyIdx);
        continue;
      }

      if (!tryAcquireKeyModelLease(provider, apiKey, candidateModel)) {
        continue;
      }

      const rpmWaitMs = getClientKeyRpmWaitMs(provider, apiKey, candidateModel);
      if (rpmWaitMs > 0) {
        await waitWithRpmCountdown({
          waitMs: rpmWaitMs,
          label,
          providerLabel: `${provName} Vision Key #${keyIdx + 1} (${candidateModel})`,
          progressPercent,
          onLog,
          onProgress,
          shouldAbort,
          signal,
        });
      }

      recordClientKeyCall(provider, apiKey, candidateModel);

      let callOutcome: {
        response: Response | null;
        timedOut: boolean;
        networkError?: string;
        payload: VisionPayloadResponse;
      };
      try {
        callOutcome = await performCall(apiKey, candidateModel);
      } finally {
        releaseKeyModelLease(provider, apiKey, candidateModel);
      }

      markRouterKeyUsed(provider, apiKey);
      const { response, timedOut, networkError, payload } = callOutcome;

      if (timedOut || !response) {
        sawTimeout = true;
        lastError =
          networkError ||
          `${provName} Vision (${candidateModel}) timed out after ${Math.round(
            CLIENT_VISION_TIMEOUT_MS / 1000
          )}s.`;
        rateLimitedKeyIndices.add(keyIdx);
        markKeyStatus({
          provider,
          apiKey,
          model: candidateModel,
          status: 'busy_503',
          detail: lastError,
        });
        markRouterKeyCooldown(provider, apiKey, 20_000, candidateModel);
        if (orderPos < orderedIndices.length - 1) {
          onLog?.(
            `[${provName} Vision Pool] Key #${keyIdx + 1}/${keys.length} timed out on ${candidateModel} (${label}). Rotating...`,
            'warn'
          );
          await abortableSleep(KEY_ROTATION_DELAY_MS, shouldAbort, signal);
        }
        continue;
      }

      if (response.ok && typeof payload.content === 'string' && payload.content.trim()) {
        const usedModel = payload.modelUsed || candidateModel;
        const { rawItems, sceneBeat, validJson } = parseVisionOcrContentResponse(payload.content);

        if (validJson) {
          persistHealthyKey(provider, apiKey);
          lastSuccessKeyByProfile.set('vision_ocr', { provider, apiKey });
          recordApiQuotaUsage({
            provider,
            apiKey,
            category: 'other',
            modelUsed: usedModel,
            usageMetadata: payload.usageMetadata,
            estimatedTokens: estImageTokens + rawItems.length * 25 + (sceneBeat ? 30 : 0),
            liveRateLimits: payload.rateLimits,
          });
          return {
            succeeded: {
              rawItems,
              ...(sceneBeat ? { sceneBeat } : {}),
              providerUsed: provider,
              modelUsed: usedModel,
              keyUsed: apiKey,
            },
            deadIndices,
            sawQuotaExhausted,
            sawServerOverload,
            sawTimeout,
            sawAuthOrPermissionError,
          };
        }

        lastError = `${provName} Vision (${usedModel}) returned non-JSON OCR output.`;
        rateLimitedKeyIndices.add(keyIdx);
        continue;
      }

      const effectiveStatus =
        typeof payload.upstreamStatus === 'number' ? payload.upstreamStatus : response.status;
      const errMsg = payload.error || `${provName} Vision HTTP ${effectiveStatus}`;
      const lowerErr = errMsg.toLowerCase();
      lastError = errMsg;

      const flags = classifyHttpFailure(effectiveStatus, errMsg, false);
      const retrySec = extractRetryHintSeconds(errMsg, payload.rateLimits);
      const isTimeoutResp = effectiveStatus === 504 || flags.isTimeout;
      const isServer5xx =
        !isTimeoutResp &&
        (Boolean(payload.isGatewayHtml) ||
          errMsg.includes('GATEWAY_HTML_ERROR') ||
          effectiveStatus === 503 ||
          effectiveStatus === 502 ||
          effectiveStatus === 500 ||
          lowerErr.includes('high demand') ||
          lowerErr.includes('overloaded') ||
          lowerErr.includes('empty content'));
      const isTrueRateLimit =
        effectiveStatus === 429 ||
        (flags.isRateLimit && !isTimeoutResp && !isServer5xx && !flags.isAuthOrCredit);
      const isExplicitDailyRpd =
        isTrueRateLimit &&
        !isGeminiRpmRateLimitMessage(errMsg) &&
        isExplicitDailyRpdText(errMsg, retrySec);

      if (effectiveStatus === 402) {
        sawQuotaExhausted = true;
        rateLimitedKeyIndices.add(keyIdx);
        markKeyStatus({
          provider,
          apiKey,
          model: candidateModel,
          status: 'rpd_exhausted',
          ttlMs: 6 * 60 * 60 * 1000,
          detail: errMsg,
        });
        markRouterKeyCooldown(provider, apiKey, 6 * 60 * 60 * 1000, candidateModel);
        recordApiQuotaUsage({
          provider,
          apiKey,
          category: 'other',
          modelUsed: candidateModel,
          estimatedTokens: estImageTokens,
          isRateLimitHit: true,
          retryAfterSeconds: 3600,
          errorSummary: `${provName} Vision Limit (HTTP 402 · ${candidateModel})`,
          liveRateLimits: payload.rateLimits,
        });
      } else if (
        flags.isAuthOrCredit ||
        lowerErr.includes('free tier is not available')
      ) {
        sawAuthOrPermissionError = true;
        deadIndices.add(keyIdx);
        markRouterKeyDead(provider, apiKey);
        markKeyStatus({
          provider,
          apiKey,
          model: '*',
          status: 'dead_key',
          detail: errMsg,
        });
        recordApiQuotaUsage({
          provider,
          apiKey,
          category: 'other',
          modelUsed: candidateModel,
          isInvalidKey: true,
          errorSummary: lowerErr.includes('free tier is not available')
            ? 'Free Tier သုံးခွင့်မရှိသော Project (HTTP 403)'
            : `${provName} Key Auth Error (HTTP ${effectiveStatus})`,
        });
      } else if (isTimeoutResp) {
        sawTimeout = true;
        rateLimitedKeyIndices.add(keyIdx);
        markKeyStatus({
          provider,
          apiKey,
          model: candidateModel,
          status: 'busy_503',
          detail: errMsg,
        });
        markRouterKeyCooldown(provider, apiKey, 20_000, candidateModel);
      } else if (isServer5xx) {
        sawServerOverload = true;
        rateLimitedKeyIndices.add(keyIdx);
        markKeyStatus({
          provider,
          apiKey,
          model: candidateModel,
          status: 'busy_503',
          detail: errMsg,
        });
        markRouterKeyCooldown(provider, apiKey, 20_000, candidateModel);
        await abortableSleep(SERVER_503_BACKOFF_MS, shouldAbort, signal);
        continue;
      } else if (isTrueRateLimit) {
        sawQuotaExhausted = true;
        rateLimitedKeyIndices.add(keyIdx);
        if (isExplicitDailyRpd) {
          markClientKeyModelDailyExhausted(provider, apiKey, candidateModel);
        } else {
          const entry = markKeyStatus({
            provider,
            apiKey,
            model: candidateModel,
            status: 'rpm_cooldown',
            retryAfterSec: retrySec,
            detail: errMsg,
          });
          const coolMs = entry ? Math.max(15_000, entry.expiresAtMs - Date.now()) : 65_000;
          markRouterKeyCooldown(provider, apiKey, coolMs, candidateModel);
        }
        recordApiQuotaUsage({
          provider,
          apiKey,
          category: 'other',
          modelUsed: candidateModel,
          estimatedTokens: estImageTokens,
          isRateLimitHit: true,
          retryAfterSeconds: retrySec,
          errorSummary: isExplicitDailyRpd
            ? `${provName} RPD နေ့စဉ် Quota ပြည့် (${candidateModel})`
            : `${provName} Vision HTTP 429 (${candidateModel})`,
          liveRateLimits: payload.rateLimits,
        });
      } else {
        rateLimitedKeyIndices.add(keyIdx);
      }

      onLog?.(
        `[${provName} Vision Pool] Key #${keyIdx + 1}/${keys.length} failed (HTTP ${effectiveStatus}) on ${candidateModel} (${label}): ${errMsg.slice(
          0,
          200
        )}`,
        'warn'
      );

      if (orderPos < orderedIndices.length - 1) {
        await abortableSleep(KEY_ROTATION_DELAY_MS, shouldAbort, signal);
      }
    }

    if (deadIndices.size >= keys.length) {
      break visionModelLoop;
    }

    if (
      everyKeyTerminalOnModel(
        provider,
        keys,
        candidateModel,
        modelSweepDeps.isRouterDeadKey,
        deadIndices
      )
    ) {
      mIdx++;
      continue visionModelLoop;
    }

    const waitPlan = computeEarliestRunnableWaitMs(
      provider,
      keys,
      candidateModel,
      modelSweepDeps,
      deadIndices
    );
    if (waitPlan.hasCandidate && waitPlan.minWaitMs <= 120_000) {
      if (waitPlan.minWaitMs > 0) {
        await waitWithRpmCountdown({
          waitMs: waitPlan.minWaitMs + 300,
          label,
          providerLabel: `${provName} ${candidateModel} (RPM slot)`,
          progressPercent,
          onLog,
          onProgress,
          shouldAbort,
          signal,
        });
      }
      continue visionModelLoop;
    }

    mIdx++;
    if (mIdx < models.length) {
      onLog?.(
        `[${provName} Vision Pool] Model ${candidateModel} RPD/dead — switching to ${models[mIdx]}...`,
        'warn'
      );
      await abortableSleep(KEY_ROTATION_DELAY_MS, shouldAbort, signal);
    }
  }

  return {
    deadIndices,
    sawQuotaExhausted,
    sawServerOverload,
    sawTimeout,
    sawAuthOrPermissionError,
    lastError,
  };
}

export async function executeVisionOcrTask(params: {
  imageDataUrl: string;
  promptText: string;
  intervalSec: number;
  minTimestampSec: number;
  maxTimestampSec: number;
  frameCount: number;
  geminiModel?: GeminiModelOption;
  geminiApiKey?: string;
  geminiApiKeyPool?: string[];
  groqApiKey?: string;
  groqApiKeyPool?: string[];
  label: string;
  progressPercent?: number;
  onLog?: (message: string, level?: LogLevel) => void;
  onProgress?: (percent: number, subText: string) => void;
  shouldAbort?: () => boolean;
  signal?: AbortSignal;
}): Promise<{
  rawItems: Array<Record<string, unknown>>;
  sceneBeat?: string;
  providerUsed: AiProviderId;
  modelUsed: string;
  keyUsed: string;
}> {
  const {
    imageDataUrl,
    promptText,
    frameCount,
    label,
    onLog,
    onProgress,
    shouldAbort,
    signal,
  } = params;

  const geminiKeys = Array.from(
    new Set([
      ...(params.geminiApiKey?.trim() ? [params.geminiApiKey.trim()] : []),
      ...(params.geminiApiKeyPool || []).map((k) => k.trim()).filter(Boolean),
      ...loadGeminiKeysOrdered(),
    ])
  );
  const groqKeys = Array.from(
    new Set([
      ...(params.groqApiKey?.trim() ? [params.groqApiKey.trim()] : []),
      ...(params.groqApiKeyPool || []).map((k) => k.trim()).filter(Boolean),
      ...loadGroqKeysOrdered(),
    ])
  );

  const geminiVisionChain = buildGeminiVisionModelChain(params.geminiModel);
  const groqVisionChain = GROQ_VISION_OCR_MODELS;
  const estImageTokens = Math.max(450, frameCount * 140 + 300);

  if (geminiKeys.length === 0 && groqKeys.length === 0) {
    throw new Error(
      `STAGE_POOL_EXHAUSTED [Vision OCR (${geminiVisionChain.join(' -> ')} | Groq ${groqVisionChain.join(' -> ')})]: Stage 2B Vision OCR အတွက် Gemini API Key (သို့မဟုတ် Groq API Key) ထည့်သွင်းထားခြင်း မရှိပါ။ API Keys ထဲတွင် Key ထည့်သွင်းပြီး Resume နှိပ်ပါ။`
    );
  }

  const deadGeminiIndices = new Set<number>();
  const deadGroqIndices = new Set<number>();
  let sawQuotaExhausted = false;
  let sawServerOverload = false;
  let sawTimeout = false;
  let sawAuthOrPermissionError = false;
  let lastError = 'All Vision OCR providers and models exhausted.';

  for (let pass = 1; pass <= 2; pass++) {
    if (pass === 2) {
      if (!sawQuotaExhausted && !sawServerOverload && !sawTimeout) {
        break;
      }
      let bestWaitMs = Number.POSITIVE_INFINITY;
      let hasCandidate = false;

      if (geminiKeys.length > 0) {
        const gWait = findSoonestTransientWaitMs(
          'gemini',
          geminiKeys,
          geminiVisionChain,
          deadGeminiIndices
        );
        if (gWait.hasNonExhaustedCandidate) {
          hasCandidate = true;
          bestWaitMs = Math.min(bestWaitMs, gWait.minWaitMs);
        }
      }
      if (groqKeys.length > 0) {
        const qWait = findSoonestTransientWaitMs(
          'groq',
          groqKeys,
          groqVisionChain,
          deadGroqIndices
        );
        if (qWait.hasNonExhaustedCandidate) {
          hasCandidate = true;
          bestWaitMs = Math.min(bestWaitMs, qWait.minWaitMs);
        }
      }

      if (!hasCandidate || !Number.isFinite(bestWaitMs) || bestWaitMs > 75_000) {
        break;
      }
      if (bestWaitMs > 0) {
        await waitWithRpmCountdown({
          waitMs: bestWaitMs + 400,
          label,
          providerLabel: 'Vision OCR (Transient Cooldown Auto-Retry)',
          progressPercent: params.progressPercent,
          onLog,
          onProgress,
          shouldAbort,
          signal,
        });
      }
    }

    if (geminiKeys.length > 0 && deadGeminiIndices.size < geminiKeys.length) {
      const gemOutcome = await runVisionProviderTier({
        provider: 'gemini',
        keys: geminiKeys,
        models: geminiVisionChain,
        estImageTokens,
        label,
        progressPercent: params.progressPercent,
        deadIndices: deadGeminiIndices,
        onLog,
        onProgress,
        shouldAbort,
        signal,
        performCall: (apiKey, candidateModel) =>
          postJsonWithGatewayRetry({
            url: '/api/gemini/vision',
            bodyBuilder: () =>
              JSON.stringify({
                model: candidateModel,
                promptText,
                imageDataUrl,
                geminiApiKey: apiKey,
                pinnedApiKey: apiKey,
                timeoutMs: SERVER_VISION_TIMEOUT_MS,
                maxModelAttempts: 1,
              }),
            label,
            progressPercent: params.progressPercent,
            onLog,
            onProgress,
            shouldAbort,
            signal,
          }),
      });

      if (gemOutcome.succeeded) {
        return gemOutcome.succeeded;
      }
      sawQuotaExhausted = sawQuotaExhausted || gemOutcome.sawQuotaExhausted;
      sawServerOverload = sawServerOverload || gemOutcome.sawServerOverload;
      sawTimeout = sawTimeout || gemOutcome.sawTimeout;
      sawAuthOrPermissionError = sawAuthOrPermissionError || gemOutcome.sawAuthOrPermissionError;
      if (gemOutcome.lastError) {
        lastError = gemOutcome.lastError;
      }
    }

    if (groqKeys.length > 0 && deadGroqIndices.size < groqKeys.length) {
      if (pass === 1) {
        onLog?.(
          geminiKeys.length > 0
            ? `[Vision OCR Fallback] Gemini Vision (${geminiVisionChain.join(
                ' -> '
              )}) မအောင်မြင်/Quota ပြည့်သဖြင့် Groq Qwen Vision (${groqVisionChain.join(
                ' -> '
              )}) သို့ အလိုအလျောက် ပြောင်းလဲဖတ်ရှုနေပါသည် (${label})...`
            : `[Vision OCR] Groq Qwen Vision (${groqVisionChain.join(
                ' -> '
              )}) ဖြင့် ဖတ်ရှုနေပါသည် (${label})...`,
          geminiKeys.length > 0 ? 'warn' : 'info'
        );
      }

      const groqOutcome = await runVisionProviderTier({
        provider: 'groq',
        keys: groqKeys,
        models: groqVisionChain,
        estImageTokens,
        label,
        progressPercent: params.progressPercent,
        deadIndices: deadGroqIndices,
        onLog,
        onProgress,
        shouldAbort,
        signal,
        performCall: (apiKey, candidateModel) =>
          postJsonWithGatewayRetry({
            url: '/api/groq/chat',
            bodyBuilder: (useReducedDetail) => {
              const messages: OpenAiChatMessage[] = [
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: promptText },
                    {
                      type: 'image_url',
                      image_url: {
                        url: imageDataUrl,
                        detail: useReducedDetail ? 'auto' : 'high',
                      },
                    },
                  ],
                },
              ];
              return JSON.stringify({
                messages,
                mode: 'vision',
                models: [candidateModel],
                strictModels: true,
                responseFormat: 'json_object',
                temperature: 0.1,
                maxTokens: 2048,
                timeoutMs: SERVER_VISION_TIMEOUT_MS,
                maxModelAttempts: 1,
                pinnedApiKey: apiKey,
                groqApiKey: apiKey,
              });
            },
            label,
            progressPercent: params.progressPercent,
            onLog,
            onProgress,
            shouldAbort,
            signal,
          }),
      });

      if (groqOutcome.succeeded) {
        return groqOutcome.succeeded;
      }
      sawQuotaExhausted = sawQuotaExhausted || groqOutcome.sawQuotaExhausted;
      sawServerOverload = sawServerOverload || groqOutcome.sawServerOverload;
      sawTimeout = sawTimeout || groqOutcome.sawTimeout;
      sawAuthOrPermissionError = sawAuthOrPermissionError || groqOutcome.sawAuthOrPermissionError;
      if (groqOutcome.lastError) {
        lastError = groqOutcome.lastError;
      }
    }
  }

  const conciseDetail = lastError.replace(/\s+/g, ' ').slice(0, 320);
  const visionChainLabel = `Gemini: ${geminiVisionChain.join(' -> ')} | Groq: ${groqVisionChain.join(
    ' -> '
  )}`;

  if (sawAuthOrPermissionError && !sawQuotaExhausted) {
    throw new Error(
      `STAGE_POOL_EXHAUSTED [Vision OCR (${visionChainLabel})]: ${label} အတွက် Gemini / Groq API Key မှားနေသည် သို့မဟုတ် Free Tier ခွင့်ပြုချက် မပါသေးပါ (Quota ပြည့်ခြင်းမဟုတ်ပါ)။ Keys Modal တွင် စစ်ဆေးပြီး Resume နှိပ်ပါ။ [${conciseDetail}]`
    );
  }

  if ((sawServerOverload || sawTimeout) && !sawQuotaExhausted) {
    throw new Error(
      `Vision OCR Server ${
        sawTimeout
          ? 'အချိန်ကျော်သွားပါသည် (HTTP 504 Timeout'
          : 'ခေတ္တဝန်အားများနေပါသည် (HTTP 502/503'
      } — Quota ပြည့်ခြင်းမဟုတ်ပါ)။ စက္ကန့်အနည်းငယ်စောင့်ပြီး Resume ပြန်နှိပ်ပါ။ [${conciseDetail}]`
    );
  }

  if (sawQuotaExhausted) {
    throw new Error(
      `STAGE_POOL_EXHAUSTED [Vision OCR (${visionChainLabel})]: ${label} အတွက် Gemini Vision (${geminiVisionChain.join(
        ', '
      )}) နှင့် Groq Vision (${groqVisionChain.join(
        ', '
      )}) နှစ်ခုလုံးတွင် Quota ပြည့်သွားပါပြီ။ API Key အသစ်ထပ်ထည့်ပါ သို့မဟုတ် ခေတ္တစောင့်ပြီး Resume နှိပ်ပါ။ [${conciseDetail}]`
    );
  }

  throw new Error(
    `Vision OCR (${visionChainLabel}) ${label} တွင် ယာယီအမှားဖြစ်ပွားပါသည် (Quota ပြည့်ခြင်းမဟုတ်ပါ)။ ခေတ္တစောင့်ပြီး Resume ပြန်နှိပ်ပါ။ [${conciseDetail}]`
  );
}

// ============================================================================
// Task Profile 3: General Text (`general_text` — Glossary Extraction & Chatbot)
// Groq (qwen/qwen3.8-27b -> openai/gpt-oss-120b -> openai/gpt-oss-20b) -> Gemini (3.6-flash -> 3.5-flash-lite)
// ============================================================================

export async function executeGeneralTextTask(params: {
  systemInstruction: string;
  message: string;
  history?: Array<{ role: 'user' | 'model'; text: string }>;
  geminiModel?: GeminiModelOption;
  preferGeminiFirst?: boolean;
  temperature?: number;
  label: string;
  onLog?: (message: string, level?: LogLevel) => void;
  onProgress?: (percent: number, subText: string) => void;
  shouldAbort?: () => boolean;
  signal?: AbortSignal;
}): Promise<{
  text: string;
  providerUsed: AiProviderId;
  modelUsed: string;
  keyUsed: string;
}> {
  const {
    systemInstruction,
    message,
    history = [],
    geminiModel = GEMINI_GENERAL_TEXT_MODELS[0],
    preferGeminiFirst = false,
    temperature = 0.35,
    label,
    onLog,
    onProgress,
    shouldAbort,
    signal,
  } = params;

  const estInputTokens =
    estimateTextTokens(systemInstruction) +
    estimateTextTokens(message) +
    history.reduce((s, h) => s + estimateTextTokens(h.text), 0);

  const providerOrder: AiProviderId[] = preferGeminiFirst
    ? ['gemini', 'groq']
    : resolveProviderOrder('general_text');

  const openAiMessages: OpenAiChatMessage[] = [
    { role: 'system', content: systemInstruction },
    ...history.map((h) => ({
      role: (h.role === 'model' ? 'assistant' : 'user') as 'assistant' | 'user',
      content: h.text,
    })),
    { role: 'user', content: message },
  ];

  const result = await executeAcrossProviders<string>({
    profile: 'general_text',
    label,
    providerOrder,
    getModelsForProvider: (provider) => {
      if (provider === 'gemini') {
        return Array.from(new Set([geminiModel, ...GEMINI_GENERAL_TEXT_MODELS])).slice(0, 3);
      }
      return [...GROQ_TEXT_MODELS];
    },
    onLog,
    onProgress,
    shouldAbort,
    signal,
    attemptProvider: async (provider, apiKey, _keyIndex, _poolSize, candidateModel) => {
      if (provider === 'gemini') {
        const activeGeminiModel = (candidateModel || geminiModel) as GeminiModelOption;
        const { response, timedOut, networkError } = await fetchWithAbortTimeout(
          '/api/gemini/chat',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: activeGeminiModel,
              systemInstruction,
              history,
              message,
              geminiApiKey: apiKey,
              pinnedApiKey: apiKey,
              timeoutMs: SERVER_AI_TIMEOUT_MS,
              maxModelAttempts: 1,
            }),
          },
          CLIENT_AI_TIMEOUT_MS,
          shouldAbort,
          signal
        );

        if (timedOut || !response) {
          return {
            ok: false,
            status: timedOut ? 504 : 502,
            error: networkError || 'Gemini chat timed out.',
            isRateLimit: false,
            isAuthOrCredit: false,
            isTimeout: timedOut,
            isTransient: true,
          };
        }

        const rawText = await response.text();
        const payload = parseJsonBodySafe<{
          reply?: string;
          modelUsed?: string;
          usageMetadata?: {
            promptTokenCount?: number;
            candidatesTokenCount?: number;
            totalTokenCount?: number;
          };
        }>(rawText);

        if (response.ok && typeof payload.reply === 'string' && payload.reply.trim()) {
          const usedModel = payload.modelUsed || activeGeminiModel;
          recordApiQuotaUsage({
            provider: 'gemini',
            apiKey,
            category: 'other',
            modelUsed: usedModel,
            usageMetadata: payload.usageMetadata,
            estimatedTokens: estInputTokens + estimateTextTokens(payload.reply),
          });
          return {
            ok: true,
            data: payload.reply.trim(),
            modelUsed: usedModel,
            status: 200,
            isRateLimit: false,
            isAuthOrCredit: false,
            isTimeout: false,
            isTransient: false,
          };
        }

        const effectiveStatus =
          typeof payload.upstreamStatus === 'number' ? payload.upstreamStatus : response.status;
        const errMsg = payload.error || `Gemini Chat HTTP ${effectiveStatus}`;
        const flags = classifyHttpFailure(effectiveStatus, errMsg, false);
        const retrySec = extractRetryHintSeconds(errMsg);
        if (flags.isRateLimit) {
          recordApiQuotaUsage({
            provider: 'gemini',
            apiKey,
            category: 'other',
            modelUsed: activeGeminiModel,
            estimatedTokens: estInputTokens,
            isRateLimitHit: true,
            retryAfterSeconds: retrySec,
            errorSummary: 'Gemini Chat HTTP 429 Rate Limit',
          });
        } else if (flags.isAuthOrCredit && effectiveStatus !== 402) {
          recordApiQuotaUsage({
            provider: 'gemini',
            apiKey,
            category: 'other',
            modelUsed: activeGeminiModel,
            isInvalidKey: true,
            errorSummary: `Gemini Key မမှန်ပါ (HTTP ${effectiveStatus})`,
          });
        }
        return {
          ok: false,
          status: effectiveStatus,
          error: errMsg,
          retryAfterSec: retrySec,
          ...flags,
        };
      }

      const activeModel =
        candidateModel && candidateModel !== '*' ? candidateModel : GROQ_TEXT_MODELS[0];

      const { response, timedOut, networkError } = await fetchWithAbortTimeout(
        '/api/groq/chat',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: openAiMessages,
            mode: 'text',
            models: [activeModel],
            strictModels: true,
            temperature,
            timeoutMs: SERVER_AI_TIMEOUT_MS,
            maxModelAttempts: 1,
            pinnedApiKey: apiKey,
            groqApiKey: apiKey,
          }),
        },
        CLIENT_AI_TIMEOUT_MS,
        shouldAbort,
        signal
      );

      if (timedOut || !response) {
        return {
          ok: false,
          status: timedOut ? 504 : 502,
          error: networkError || 'Groq chat timed out.',
          isRateLimit: false,
          isAuthOrCredit: false,
          isTimeout: timedOut,
          isTransient: true,
        };
      }

      const rawText = await response.text();
      const payload = parseJsonBodySafe<{
        content?: string;
        modelUsed?: string;
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          totalTokenCount?: number;
        };
        rateLimits?: LiveProviderRateLimits;
      }>(rawText);

      if (response.ok && typeof payload.content === 'string' && payload.content.trim()) {
        const usedModel = payload.modelUsed || activeModel;
        recordApiQuotaUsage({
          provider: 'groq',
          apiKey,
          category: 'other',
          modelUsed: usedModel,
          usageMetadata: payload.usageMetadata,
          estimatedTokens: estInputTokens + estimateTextTokens(payload.content),
          liveRateLimits: payload.rateLimits,
        });
        return {
          ok: true,
          data: payload.content.trim(),
          modelUsed: usedModel,
          status: 200,
          isRateLimit: false,
          isAuthOrCredit: false,
          isTimeout: false,
          isTransient: false,
        };
      }

      const effectiveStatus =
        typeof payload.upstreamStatus === 'number' ? payload.upstreamStatus : response.status;
      const errMsg = payload.error || `Groq HTTP ${effectiveStatus}`;
      const flags = classifyHttpFailure(effectiveStatus, errMsg, false);
      const retrySec = extractRetryHintSeconds(errMsg, payload.rateLimits);
      if (flags.isRateLimit) {
        recordApiQuotaUsage({
          provider: 'groq',
          apiKey,
          category: 'other',
          modelUsed: activeModel,
          estimatedTokens: estInputTokens,
          isRateLimitHit: true,
          retryAfterSeconds: retrySec,
          errorSummary: 'Groq HTTP 429 Rate Limit',
          liveRateLimits: payload.rateLimits,
        });
      } else if (flags.isAuthOrCredit && effectiveStatus !== 402) {
        recordApiQuotaUsage({
          provider: 'groq',
          apiKey,
          category: 'other',
          modelUsed: activeModel,
          isInvalidKey: true,
          errorSummary: `Groq Auth Error (HTTP ${effectiveStatus})`,
        });
      }
      return {
        ok: false,
        status: effectiveStatus,
        error: errMsg,
        retryAfterSec: retrySec,
        ...flags,
      };
    },
  });

  return {
    text: result.data,
    providerUsed: result.providerUsed,
    modelUsed: result.modelUsed,
    keyUsed: result.keyUsed,
  };
}
