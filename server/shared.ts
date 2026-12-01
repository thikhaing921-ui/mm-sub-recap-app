import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import {
  detectNativeFfmpegCapabilities,
  ensurePadaukFontDir,
} from '../companion-template.ts';
import {
  GEMINI_FAST_FREE_MODELS,
  GEMINI_GENERAL_TEXT_MODELS,
  GEMINI_QUALITY_TRANSLATE_MODELS,
  STAGE3_GEMINI_TRANSLATE_MODELS,
  GEMINI_VISION_OCR_MODELS,
  GROQ_TEXT_MODELS as GROQ_TEXT_FREE_MODELS,
  GROQ_VISION_OCR_MODELS as GROQ_VISION_FREE_MODELS,
  resolveSupportedGeminiModel,
  resolveSupportedGeminiTranslationModel,
  resolveSupportedStage3GeminiTranslationModel,
} from '../src/config/aiModels.ts';
import { computeNextPacificMidnightOr12hExpiryMs } from '../src/utils/keyHealthStore.ts';

export { detectNativeFfmpegCapabilities, ensurePadaukFontDir };

export const execFileAsync = promisify(execFile);

/**
 * Extracts the tail of FFmpeg/child-process stderr (last 1,500 chars) so real failure
 * reasons are never hidden behind leading `ffmpeg version / libavutil` banners.
 */
export function formatFfmpegStderrError(err: unknown, maxChars = 1500): string {
  if (err && typeof err === 'object') {
    const rec = err as { stderr?: unknown; message?: unknown; code?: unknown };
    const stderrText = typeof rec.stderr === 'string' ? rec.stderr.trim() : '';
    if (stderrText) {
      const codePrefix =
        rec.code !== undefined && rec.code !== null ? `[exit ${String(rec.code)}] ` : '';
      return `${codePrefix}${stderrText.slice(-maxChars)}`;
    }
    const msg = typeof rec.message === 'string' ? rec.message.trim() : '';
    if (msg) {
      return msg.slice(-maxChars);
    }
  }
  return String(err || 'Unknown FFmpeg error').slice(-maxChars);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');

// ============================================================================
// Temporary Media Directory & Automatic TTL Garbage Collector (Phase 1)
// ============================================================================

export const TEMP_MEDIA_ROOT = path.join(os.tmpdir(), 'mm-subtitle-ytdlp');
fs.mkdirSync(TEMP_MEDIA_ROOT, { recursive: true });

export const RECAP_TEMP_ROOTS: readonly string[] = [
  path.join(os.tmpdir(), 'recap_uploads'),
  path.join(os.tmpdir(), 'recap_pre_tts'),
  path.join(os.tmpdir(), 'recap_jobs'),
];

export const NATIVE_MEDIA_TEMP_ROOT = path.join(os.tmpdir(), 'mm-subtitle-native-media');
fs.mkdirSync(NATIVE_MEDIA_TEMP_ROOT, { recursive: true });

export const TEMP_MEDIA_CLEANUP_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
export const TEMP_MEDIA_MAX_AGE_MS = 60 * 60 * 1000; // 60 minutes (1 hour)
export const RECAP_TEMP_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6 hours for recap upload/render jobs
export const NATIVE_MEDIA_TEMP_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6 hours for native chunked uploads & audio jobs
const TEMP_MEDIA_PRESERVED_ENTRIES = new Set(['fonts']);

export function createTempJobDir(prefix: string): { jobId: string; jobDir: string } {
  const jobId = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const jobDir = path.join(TEMP_MEDIA_ROOT, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  return { jobId, jobDir };
}

/**
 * Computes the newest modification time of a directory or file (checking immediate children
 * so active uploads/renders modifying nested files on Windows are never mistaken for stale folders).
 */
function getLatestEntryMtimeMs(entryPath: string, stat: fs.Stats): number {
  let latestMtime = stat.mtimeMs;
  if (!stat.isDirectory()) {
    return latestMtime;
  }
  try {
    const children = fs.readdirSync(entryPath);
    for (const child of children) {
      try {
        const childStat = fs.statSync(path.join(entryPath, child));
        if (childStat.mtimeMs > latestMtime) {
          latestMtime = childStat.mtimeMs;
        }
      } catch {
        // Ignore transient or locked child entry
      }
    }
  } catch {
    // Ignore unreadable directory
  }
  return latestMtime;
}

/**
 * Safely deletes temporary job folders and media files older than `maxAgeMs` inside `rootDir`,
 * preserving persistent shared caches such as `fonts` and skipping Windows locked (`EBUSY`/`EPERM`) entries.
 */
export function cleanupExpiredTempMedia(
  rootDir: string = TEMP_MEDIA_ROOT,
  maxAgeMs: number = TEMP_MEDIA_MAX_AGE_MS,
  isStartupRun: boolean = false
): number {
  let cleanedCount = 0;
  try {
    if (!fs.existsSync(rootDir)) {
      return 0;
    }
    const now = Date.now();
    const entries = fs.readdirSync(rootDir);
    for (const entry of entries) {
      if (TEMP_MEDIA_PRESERVED_ENTRIES.has(entry)) {
        continue;
      }
      const entryPath = path.join(rootDir, entry);
      try {
        const stat = fs.statSync(entryPath);
        const latestMtimeMs = getLatestEntryMtimeMs(entryPath, stat);
        if (now - latestMtimeMs > maxAgeMs) {
          fs.rmSync(entryPath, { recursive: true, force: true });
          cleanedCount++;
        }
      } catch {
        // Ignore locked (EBUSY/EPERM), active, or concurrently deleted temp entries
      }
    }
    if (cleanedCount > 0 || isStartupRun) {
      console.log(
        `[TempGC] Cleaned ${cleanedCount} expired temp item(s) older than ${Math.round(
          maxAgeMs / 60000
        )}m from ${rootDir}.`
      );
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[TempGC] Temp cleanup skipped due to error: ${msg}`);
  }
  return cleanedCount;
}

export function startTempMediaGarbageCollector(): void {
  const runSweep = (isStartupRun: boolean) => {
    cleanupExpiredTempMedia(TEMP_MEDIA_ROOT, TEMP_MEDIA_MAX_AGE_MS, isStartupRun);
    for (const recapDir of RECAP_TEMP_ROOTS) {
      cleanupExpiredTempMedia(recapDir, RECAP_TEMP_MAX_AGE_MS, isStartupRun);
    }
    cleanupExpiredTempMedia(NATIVE_MEDIA_TEMP_ROOT, NATIVE_MEDIA_TEMP_MAX_AGE_MS, isStartupRun);
  };

  runSweep(true);
  const cleanupTimer = setInterval(() => {
    runSweep(false);
  }, TEMP_MEDIA_CLEANUP_INTERVAL_MS);
  cleanupTimer.unref();
}

// ============================================================================
// Binary Resolvers (`yt-dlp` & `ffmpeg`)
// ============================================================================

let cachedYtDlpPath: string | null = null;

/**
 * Ensures a working standalone `yt-dlp` binary is available on the server.
 * Checks `.bin/yt-dlp`, `/tmp/yt-dlp`, system PATH, or automatically downloads `yt-dlp_linux`.
 */
export async function ensureYtDlpBinary(): Promise<string> {
  if (cachedYtDlpPath && fs.existsSync(cachedYtDlpPath)) {
    return cachedYtDlpPath;
  }

  const localCandidates = [
    path.join(PROJECT_ROOT, '.bin', 'yt-dlp'),
    path.join(os.tmpdir(), 'yt-dlp-standalone'),
    '/usr/local/bin/yt-dlp',
    '/usr/bin/yt-dlp',
  ];

  for (const candidate of localCandidates) {
    if (fs.existsSync(candidate)) {
      try {
        await execFileAsync(candidate, ['--version'], { timeout: 8000 });
        cachedYtDlpPath = candidate;
        return candidate;
      } catch {
        // try next candidate
      }
    }
  }

  // Download self-contained standalone binary from official GitHub release
  const targetPath = path.join(os.tmpdir(), 'yt-dlp-standalone');
  const platform = os.platform();
  const binaryAsset =
    platform === 'darwin'
      ? 'yt-dlp_macos'
      : platform === 'win32'
      ? 'yt-dlp.exe'
      : 'yt-dlp_linux';
  const downloadUrl = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${binaryAsset}`;

  await execFileAsync('curl', ['-L', '--fail', '-sS', downloadUrl, '-o', targetPath], {
    timeout: 60000,
  });
  fs.chmodSync(targetPath, 0o755);
  cachedYtDlpPath = targetPath;
  return targetPath;
}

// ============================================================================
// Gemini Client Builder, Smart Model Routing Cache & JSON Fallback Runner
// ============================================================================

export function createGeminiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

const UNSUPPORTED_MODEL_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const unsupportedModelCache = new Map<string, number>();

export interface GeminiCandidateClient {
  client: GoogleGenAI;
  keyFingerprint: string;
}

export function getGeminiKeyFingerprint(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 12);
}

export function isModelUnsupportedForKey(keyFingerprint: string, modelName: string): boolean {
  const cacheKey = `${keyFingerprint}:${modelName}`;
  const expiresAt = unsupportedModelCache.get(cacheKey);
  if (expiresAt === undefined) {
    return false;
  }
  if (Date.now() >= expiresAt) {
    unsupportedModelCache.delete(cacheKey);
    return false;
  }
  return true;
}

export function markModelUnsupportedForKey(keyFingerprint: string, modelName: string): void {
  const cacheKey = `${keyFingerprint}:${modelName}`;
  unsupportedModelCache.set(cacheKey, Date.now() + UNSUPPORTED_MODEL_TTL_MS);
}

export function isGeminiQuotaError(msg: string): boolean {
  const lower = (msg || '').toLowerCase();
  const isNegatedQuota =
    lower.includes('quota ပြည့်ခြင်းမဟုတ်') ||
    lower.includes('not quota') ||
    lower.includes('not a quota');
  if (isGeminiServerOverloadError(msg) && !msg.includes('429') && !msg.includes('RESOURCE_EXHAUSTED')) {
    return false;
  }
  return (
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    (!isNegatedQuota && lower.includes('quota')) ||
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('too many requests')
  );
}

export function isGeminiServerOverloadError(msg: string): boolean {
  const lower = (msg || '').toLowerCase();
  return (
    msg.includes('503') ||
    msg.includes('UNAVAILABLE') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('service unavailable') ||
    lower.includes('quota ပြည့်ခြင်းမဟုတ်')
  );
}

export function isRateLimitOrTransientGeminiError(msg: string): boolean {
  return isGeminiQuotaError(msg) || isGeminiServerOverloadError(msg);
}

export function isZeroQuotaModelError(msg: string): boolean {
  const lower = (msg || '').toLowerCase();
  return (
    (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || lower.includes('quota')) &&
    (lower.includes('limit: 0') ||
      lower.includes('limit:0') ||
      /"quotaValue"\s*:\s*"0"/.test(msg) ||
      lower.includes('free_tier_requests, limit: 0'))
  );
}

export function isExplicitDailyRpdError(msg: string, _retryAfterSec?: number): boolean {
  const lower = (msg || '').toLowerCase();
  if (
    lower.includes('per day') ||
    lower.includes('per-day') ||
    lower.includes('per_day') ||
    lower.includes('perday') ||
    lower.includes('daily') ||
    lower.includes('requestsperday') ||
    lower.includes('generaterequestsperday')
  ) {
    return true;
  }
  return isZeroQuotaModelError(msg);
}

export const GEMINI_ERROR_RPM = 'RPM_RATE_LIMIT' as const;
export const GEMINI_ERROR_RPD = 'RPD_EXHAUSTED' as const;

export function formatGeminiPoolExhaustedError(params: {
  chain: string[];
  kind: 'rpm' | 'rpd';
  detail: string;
  label?: string;
}): string {
  const chainLabel = params.chain.join(' -> ');
  const chainJoin = params.chain.join(' နှင့် ');
  const detail = params.detail.slice(0, 180);
  const labelSuffix = params.label ? ` · ${params.label}` : '';

  if (params.kind === 'rpd') {
    return (
      `STAGE_POOL_EXHAUSTED [Gemini Burmese Writer (${chainLabel})${labelSuffix}] · ${GEMINI_ERROR_RPD}: Gemini API Key အားလုံး (${chainJoin}) တွင် နေ့စဉ် RPD/Quota ပြည့်သွားပါပြီ။ Gemini API Key အသစ်ထပ်ထည့်ပါ သို့မဟုတ် Pacific အလိုက် နောက်တစ်ရက် Reset အထိ စောင့်ပါ။ ` +
      `(All Gemini API keys exhausted (daily RPD) across ${chainLabel}. Add a new API key or wait until daily reset.) [${detail}]`
    );
  }
  return (
    `STAGE_POOL_EXHAUSTED [Gemini Burmese Writer (${chainLabel})${labelSuffix}] · ${GEMINI_ERROR_RPM}: Gemini API Key များတွင် ၁ မိနစ် RPM နှုန်းထား ခေတ္တပြည့်သွားပါသည် (နေ့စဉ် RPD ကုန်ခြင်းမဟုတ်ပါ)။ ခေတ္တစောင့်ပြီး Resume ပြန်နှိပ်ပါ (သို့) Gemini Key ထပ်ထည့်ပါ။ ` +
    `(Transient per-minute RPM limit across ${chainLabel} — not daily RPD. Wait briefly and click Resume.) [${detail}]`
  );
}

export function isPermanentModelNotFoundError(msg: string): boolean {
  // Paid-only models with limit: 0 on free-tier keys should be cached unsupported per key immediately
  if (isZeroQuotaModelError(msg)) {
    return true;
  }
  // Never mark a model as unsupported on transient 429 rate-limit or 503 errors
  if (isRateLimitOrTransientGeminiError(msg)) {
    return false;
  }
  const lower = msg.toLowerCase();
  // Do not blacklist the model itself for optional config incompatibilities (e.g. thinking/schema)
  if (
    lower.includes('thinking') ||
    lower.includes('response_schema') ||
    lower.includes('responsemimetype')
  ) {
    return false;
  }
  return (
    msg.includes('404') ||
    msg.includes('NOT_FOUND') ||
    lower.includes('is not found') ||
    lower.includes('not supported')
  );
}

// ============================================================================
// Server-Side Zero-RPM-Hit Scheduler (Round-Robin + 60s Sliding Window + RPD/Dead Cache)
// ============================================================================

export type ServerQuotaProvider = 'gemini' | 'groq';

const SERVER_RPM_WINDOW_MS = 60_000;
const SERVER_DEAD_KEY_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

const serverRrCursor: Record<ServerQuotaProvider, number> = {
  gemini: 0,
  groq: 0,
};

const serverKeyModelCallTimestamps = new Map<string, number[]>();
const serverDeadKeys = new Map<string, number>();
const serverKeyModelRpdUntil = new Map<string, number>();

export function getServerRpmPolicy(
  provider: ServerQuotaProvider,
  modelName: string
): { maxRpm: number; minIntervalMs: number; bucket: string } {
  const m = (modelName || '').toLowerCase();
  if (provider === 'gemini') {
    if (m.includes('hydrogen') || m.includes('pro')) {
      // Official Free Tier: 5 RPM -> Safe Cap: 4 RPM, min 15s same-key spacing
      return { maxRpm: 4, minIntervalMs: 15_500, bucket: 'gemini-flagship' };
    }
    if (m.includes('3.8')) {
      // Translation Flash tier isolated from Vision 3.6 / 3.5-lite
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
  // Groq Free Tier: 20-30 RPM -> Safe Cap: 12 RPM, min 5s same-key spacing (separate whisper vs qwen buckets)
  return {
    maxRpm: 12,
    minIntervalMs: 5_000,
    bucket: m.includes('qwen') ? 'groq-vision-text' : 'groq-free',
  };
}

function makeServerRpmKey(
  provider: ServerQuotaProvider,
  keyFp: string,
  modelName: string
): string {
  const { bucket } = getServerRpmPolicy(provider, modelName);
  return `${provider}:${keyFp}:${bucket}`;
}

function pruneServerTimestamps(cacheKey: string, now: number = Date.now()): number[] {
  const cutoff = now - SERVER_RPM_WINDOW_MS;
  const existing = serverKeyModelCallTimestamps.get(cacheKey) ?? [];
  const active = existing.filter((ts) => ts > cutoff);
  if (active.length !== existing.length) {
    serverKeyModelCallTimestamps.set(cacheKey, active);
  }
  return active;
}

export function nextServerRrStartIndex(provider: ServerQuotaProvider, keyCount: number): number {
  if (keyCount <= 1) return 0;
  const start = serverRrCursor[provider] % keyCount;
  serverRrCursor[provider] = (start + 1) % keyCount;
  return start;
}

export function getServerKeyRpmWaitMs(
  provider: ServerQuotaProvider,
  keyFp: string,
  modelName: string,
  now: number = Date.now()
): number {
  const policy = getServerRpmPolicy(provider, modelName);
  const cacheKey = makeServerRpmKey(provider, keyFp, modelName);
  const active = pruneServerTimestamps(cacheKey, now);
  if (active.length === 0) return 0;

  let waitMs = 0;
  const lastCallAt = active[active.length - 1];
  const spacingRemaining = lastCallAt + policy.minIntervalMs - now;
  if (spacingRemaining > waitMs) {
    waitMs = spacingRemaining;
  }
  if (active.length >= policy.maxRpm) {
    const oldest = active[0];
    const windowRemaining = oldest + SERVER_RPM_WINDOW_MS - now + 250;
    if (windowRemaining > waitMs) {
      waitMs = windowRemaining;
    }
  }
  return Math.max(0, Math.ceil(waitMs));
}

export function recordServerKeyCall(
  provider: ServerQuotaProvider,
  keyFp: string,
  modelName: string,
  now: number = Date.now()
): void {
  const cacheKey = makeServerRpmKey(provider, keyFp, modelName);
  const active = pruneServerTimestamps(cacheKey, now);
  active.push(now);
  serverKeyModelCallTimestamps.set(cacheKey, active);
}

export function getRecentServerKeyCallCount(
  provider: ServerQuotaProvider,
  keyFp: string,
  modelName: string,
  now: number = Date.now()
): number {
  const cacheKey = makeServerRpmKey(provider, keyFp, modelName);
  return pruneServerTimestamps(cacheKey, now).length;
}

export function markServerKeyDead(provider: ServerQuotaProvider, keyFp: string): void {
  serverDeadKeys.set(`${provider}:${keyFp}`, Date.now() + SERVER_DEAD_KEY_TTL_MS);
}

export function isServerKeyDead(provider: ServerQuotaProvider, keyFp: string): boolean {
  const id = `${provider}:${keyFp}`;
  const exp = serverDeadKeys.get(id);
  if (exp === undefined) return false;
  if (Date.now() >= exp) {
    serverDeadKeys.delete(id);
    return false;
  }
  return true;
}

export function markServerKeyModelDailyExhausted(
  provider: ServerQuotaProvider,
  keyFp: string,
  modelName: string,
  ttlMs?: number
): void {
  const now = Date.now();
  const expiresAtMs =
    typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0
      ? now + ttlMs
      : computeNextPacificMidnightOr12hExpiryMs(now);
  serverKeyModelRpdUntil.set(`${provider}:${keyFp}:${modelName}`, expiresAtMs);
}

export function isServerKeyModelDailyExhausted(
  provider: ServerQuotaProvider,
  keyFp: string,
  modelName: string
): boolean {
  const id = `${provider}:${keyFp}:${modelName}`;
  const exp = serverKeyModelRpdUntil.get(id);
  if (exp === undefined) return false;
  if (Date.now() >= exp) {
    serverKeyModelRpdUntil.delete(id);
    return false;
  }
  return true;
}

export function clearServerKeyHealth(provider: ServerQuotaProvider, keyFp: string): void {
  serverDeadKeys.delete(`${provider}:${keyFp}`);
  for (const k of Array.from(serverKeyModelRpdUntil.keys())) {
    if (k.startsWith(`${provider}:${keyFp}:`)) {
      serverKeyModelRpdUntil.delete(k);
    }
  }
}

export function clearServerProviderKeyHealth(provider: ServerQuotaProvider): void {
  const prefix = `${provider}:`;
  for (const k of Array.from(serverDeadKeys.keys())) {
    if (k.startsWith(prefix)) {
      serverDeadKeys.delete(k);
    }
  }
  for (const k of Array.from(serverKeyModelRpdUntil.keys())) {
    if (k.startsWith(prefix)) {
      serverKeyModelRpdUntil.delete(k);
    }
  }
  for (const k of Array.from(serverKeyModelCallTimestamps.keys())) {
    if (k.startsWith(prefix)) {
      serverKeyModelCallTimestamps.delete(k);
    }
  }
}

export function clearAllServerKeyHealth(): void {
  serverDeadKeys.clear();
  serverKeyModelRpdUntil.clear();
  serverKeyModelCallTimestamps.clear();
  unsupportedModelCache.clear();
  stage3ModelsRejectingThinkingConfig.clear();
}

export async function sleepServerAbortable(
  ms: number,
  isAborted?: () => boolean
): Promise<void> {
  if (ms <= 0) return;
  const endAt = Date.now() + ms;
  while (Date.now() < endAt) {
    if (isAborted?.()) return;
    await new Promise((r) => setTimeout(r, Math.min(250, Math.max(40, endAt - Date.now()))));
  }
}

export {
  GEMINI_QUALITY_TRANSLATE_MODELS,
  STAGE3_GEMINI_TRANSLATE_MODELS,
  GEMINI_VISION_OCR_MODELS,
  GEMINI_GENERAL_TEXT_MODELS,
  GEMINI_FAST_FREE_MODELS,
  GROQ_VISION_FREE_MODELS,
  GROQ_TEXT_FREE_MODELS,
  resolveSupportedStage3GeminiTranslationModel,
};

const stage3ModelsRejectingThinkingConfig = new Set<string>();

export const DEFAULT_SERVER_AI_TIMEOUT_MS = 45_000;
export const DEFAULT_SERVER_VISION_TIMEOUT_MS = 30_000;
export const DEFAULT_SERVER_STT_TIMEOUT_MS = 45_000;

export function isTimeoutErrorMessage(msg: string): boolean {
  const lower = (msg || '').toLowerCase();
  return (
    msg.includes('SERVER_TIMEOUT') ||
    msg.includes('GEMINI_VISION_TIMEOUT') ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('aborterror')
  );
}

/**
 * Enforces a hard upper bound on any async SDK call (such as Gemini `generateContent` / `sendMessage`)
 * and always clears its timer handle in `finally` to prevent timer leaks.
 */
export async function withHardTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  const safeTimeoutMs = Math.max(3000, Math.min(90_000, Math.round(timeoutMs)));
  let timerHandle: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timerHandle = setTimeout(() => {
      reject(
        new Error(
          `SERVER_TIMEOUT: ${label} timed out after ${Math.round(safeTimeoutMs / 1000)}s.`
        )
      );
    }, safeTimeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timerHandle !== null) {
      clearTimeout(timerHandle);
    }
  }
}

export function buildGeminiCandidateClients(
  customApiKey?: string,
  customPool?: string[],
  pinnedApiKey?: string
): GeminiCandidateClient[] {
  const cleanPinned = (pinnedApiKey || '').trim();
  if (cleanPinned) {
    return [
      {
        client: createGeminiClient(cleanPinned),
        keyFingerprint: getGeminiKeyFingerprint(cleanPinned),
      },
    ];
  }

  const orderedKeys: string[] = [];
  const addKey = (k?: string) => {
    const trimmed = (k || '').trim();
    if (trimmed && !orderedKeys.includes(trimmed)) {
      orderedKeys.push(trimmed);
    }
  };

  addKey(customApiKey);
  if (Array.isArray(customPool)) {
    for (const k of customPool) {
      addKey(k);
    }
  }

  if (orderedKeys.length === 0) {
    throw new Error(
      'မိမိကိုယ်ပိုင် Gemini API Key ထည့်သွင်းရန် လိုအပ်ပါသည် — Settings (AI Key & စနစ်) သို့မဟုတ် Link/ဖိုင် ကဏ္ဍတွင် သင့်ကိုယ်ပိုင် Gemini API Key (AIza...) ကို ထည့်သွင်းပေးပါ။'
    );
  }
  return orderedKeys.map((k) => ({
    client: createGeminiClient(k),
    keyFingerprint: getGeminiKeyFingerprint(k),
  }));
}

export interface TranslateRequestBody {
  model?: string;
  systemInstruction?: string;
  promptContent?: string;
  sourceLang?: 'zh' | 'en';
  singleLanguageOnly?: boolean;
  geminiApiKey?: string;
  geminiApiKeyPool?: string[];
  pinnedApiKey?: string;
  timeoutMs?: number;
  maxModelAttempts?: number;
}

export function resolveSupportedModel(requestedModel?: string): string {
  return resolveSupportedGeminiModel(requestedModel);
}

export function resolveSupportedTranslationModel(requestedModel?: string): string {
  return resolveSupportedGeminiTranslationModel(requestedModel);
}

export function buildOrderedGeminiFastModels(
  preferredModel?: string,
  maxModelAttempts = GEMINI_FAST_FREE_MODELS.length,
  modelChain: readonly string[] = GEMINI_FAST_FREE_MODELS
): string[] {
  const resolved = resolveSupportedModel(preferredModel);
  const ordered = Array.from(new Set([resolved, ...modelChain]));
  const safeCap = Math.max(1, Math.min(ordered.length, Math.round(maxModelAttempts)));
  return ordered.slice(0, safeCap);
}

export function cleanAndParseJsonArray<T = unknown>(rawText: string): T[] {
  const trimmed = (rawText || '[]')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed as T[];
  } catch {
    // Attempt to extract the JSON array substring if surrounding text or truncation occurred
    const firstBracket = trimmed.indexOf('[');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBracket !== -1 && lastBrace > firstBracket) {
      const candidateSlice = trimmed.slice(firstBracket, lastBrace + 1) + ']';
      try {
        const recovered = JSON.parse(candidateSlice);
        if (Array.isArray(recovered)) return recovered as T[];
      } catch {
        // fall through
      }
    }
  }
  throw new Error('Gemini returned malformed JSON output.');
}

export interface GeminiJsonFallbackOptions {
  timeoutMs?: number;
  maxModelAttempts?: number;
  pinnedApiKey?: string;
  modelChain?: readonly string[];
  disableThinking?: boolean;
  /** 'minimal_translate' = Stage 3 zero/lowest thinking + 400 fallback cache; 'light' = Recap 512/LOW budget; 'none' = OCR 0-budget */
  thinkingMode?: 'light' | 'none' | 'minimal_translate' | 'default';
  maxOutputTokens?: number;
}

export async function generateJsonWithModelFallback(
  preferredModel: string,
  contents: string | Array<Record<string, unknown>>,
  systemInstruction: string | undefined,
  responseSchema: Record<string, unknown>,
  customApiKey?: string,
  customPool?: string[],
  options: GeminiJsonFallbackOptions = {}
) {
  const clients = buildGeminiCandidateClients(
    customApiKey,
    customPool,
    options.pinnedApiKey
  );
  const safeTimeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.max(5000, Math.min(125_000, Math.round(options.timeoutMs)))
      : DEFAULT_SERVER_AI_TIMEOUT_MS;
  const activeBucketChain =
    options.modelChain && options.modelChain.length > 0
      ? options.modelChain
      : options.thinkingMode === 'minimal_translate'
      ? STAGE3_GEMINI_TRANSLATE_MODELS
      : options.thinkingMode === 'light'
      ? GEMINI_QUALITY_TRANSLATE_MODELS
      : GEMINI_FAST_FREE_MODELS;
  const resolvedPreferred = resolveSupportedModel(preferredModel);
  const orderedChain = Array.from(
    new Set([
      ...(activeBucketChain.includes(resolvedPreferred) ? [resolvedPreferred] : []),
      ...activeBucketChain,
    ])
  );
  // When caller pins maxModelAttempts === 1 (e.g., client pinning gemini-3.8-flash), restrict
  // fullChain to that single model so RPM/404/cooldown skips cannot fall through to another model.
  const maxAttemptsCap = Math.max(
    1,
    Math.min(orderedChain.length, Math.round(options.maxModelAttempts ?? orderedChain.length))
  );
  const fullChain = maxAttemptsCap === 1 ? orderedChain.slice(0, 1) : orderedChain;
  const resolvedThinkingMode: 'light' | 'none' | 'minimal_translate' | 'default' =
    options.thinkingMode ?? (options.disableThinking !== false ? 'none' : 'default');
  const resolvedMaxOutputTokens =
    typeof options.maxOutputTokens === 'number' &&
    Number.isFinite(options.maxOutputTokens) &&
    options.maxOutputTokens > 0
      ? Math.max(256, Math.min(65536, Math.round(options.maxOutputTokens)))
      : undefined;

  let lastError: unknown = null;
  let lastRateLimitError: unknown = null;
  let sawExplicitDailyRpd = false;
  let sawServerOverload = false;
  const deadKeyIndices = new Set<number>();
  let skippedDeadKeyCount = 0;
  let skippedDailyRpdCount = 0;
  let skippedUnsupportedCount = 0;
  let skippedRpmCount = 0;
  let attemptedLiveModelsCount = 0;
  const rrStartIdx = nextServerRrStartIndex('gemini', clients.length);
  const clientPinnedKey = Boolean(options.pinnedApiKey?.trim());

  for (const candidateModel of fullChain) {
    if (attemptedLiveModelsCount >= maxAttemptsCap) {
      break;
    }
    // Strictly per-model scope: a 429 on candidateModel #1 must NEVER skip candidateModel #2 across the key pool
    const rateLimitedKeyIndices = new Set<number>();
    let countedAsLiveAttempt = false;

    // Order keys starting at Round-Robin cursor, prioritizing keys with an immediately open RPM slot (waitMs === 0)
    const orderedIndices: number[] = [];
    for (let offset = 0; offset < clients.length; offset++) {
      orderedIndices.push((rrStartIdx + offset) % clients.length);
    }
    orderedIndices.sort((a, b) => {
      const waitA = getServerKeyRpmWaitMs('gemini', clients[a].keyFingerprint, candidateModel);
      const waitB = getServerKeyRpmWaitMs('gemini', clients[b].keyFingerprint, candidateModel);
      return waitA - waitB;
    });

    for (const clientIdx of orderedIndices) {
      if (deadKeyIndices.has(clientIdx) || rateLimitedKeyIndices.has(clientIdx)) {
        continue;
      }
      const { client, keyFingerprint } = clients[clientIdx];
      if (isServerKeyDead('gemini', keyFingerprint)) {
        deadKeyIndices.add(clientIdx);
        skippedDeadKeyCount++;
        continue;
      }
      if (isModelUnsupportedForKey(keyFingerprint, candidateModel)) {
        skippedUnsupportedCount++;
        continue;
      }
      if (isServerKeyModelDailyExhausted('gemini', keyFingerprint, candidateModel)) {
        skippedDailyRpdCount++;
        continue;
      }

      // Client router with pinnedApiKey already applies RPM pacing — skip duplicate server sleep
      if (!clientPinnedKey) {
        const rpmWaitMs = getServerKeyRpmWaitMs('gemini', keyFingerprint, candidateModel);
        if (rpmWaitMs > 0) {
          if (rpmWaitMs <= 18_000) {
            await sleepServerAbortable(rpmWaitMs);
          } else {
            skippedRpmCount++;
            rateLimitedKeyIndices.add(clientIdx);
            continue;
          }
        }
      }

      const isGemini4Model = candidateModel.startsWith('gemini-4-');
      // Gemini 4 models use ThinkingLevel (MINIMAL/LOW), 3.x uses thinkingBudget: 0.
      const rawConfigVariants: Array<{
        thinking: 'budget_light' | 'level_low' | 'budget_zero' | 'minimal' | 'omitted';
        useSchema: boolean;
      }> =
        resolvedThinkingMode === 'minimal_translate'
          ? stage3ModelsRejectingThinkingConfig.has(candidateModel)
            ? [
                { thinking: 'omitted', useSchema: true },
                { thinking: 'omitted', useSchema: false },
              ]
            : isGemini4Model
            ? [
                { thinking: 'minimal', useSchema: true },
                { thinking: 'level_low', useSchema: true },
                { thinking: 'omitted', useSchema: true },
                { thinking: 'omitted', useSchema: false },
              ]
            : [
                { thinking: 'budget_zero', useSchema: true },
                { thinking: 'minimal', useSchema: true },
                { thinking: 'omitted', useSchema: true },
                { thinking: 'omitted', useSchema: false },
              ]
          : resolvedThinkingMode === 'light'
          ? isGemini4Model
            ? [
                { thinking: 'level_low', useSchema: true },
                { thinking: 'omitted', useSchema: true },
                { thinking: 'omitted', useSchema: false },
              ]
            : [
                { thinking: 'level_low', useSchema: true },
                { thinking: 'budget_light', useSchema: true },
                { thinking: 'budget_zero', useSchema: true },
                { thinking: 'minimal', useSchema: true },
                { thinking: 'omitted', useSchema: true },
                { thinking: 'omitted', useSchema: false },
              ]
          : resolvedThinkingMode === 'none'
          ? isGemini4Model
            ? [
                { thinking: 'level_low', useSchema: true },
                { thinking: 'omitted', useSchema: true },
                { thinking: 'omitted', useSchema: false },
              ]
            : [
                { thinking: 'budget_zero', useSchema: true },
                { thinking: 'minimal', useSchema: true },
                { thinking: 'omitted', useSchema: true },
                { thinking: 'omitted', useSchema: false },
              ]
          : [
              { thinking: 'omitted', useSchema: true },
              { thinking: 'omitted', useSchema: false },
            ];

      const configVariants =
        resolvedThinkingMode === 'minimal_translate'
          ? rawConfigVariants.filter(
              (v) =>
                v.thinking === 'omitted' ||
                !stage3ModelsRejectingThinkingConfig.has(`${candidateModel}:${v.thinking}`)
            )
          : rawConfigVariants;

      const requestDeadlineAt = Date.now() + safeTimeoutMs;
      for (let vIdx = 0; vIdx < configVariants.length; vIdx++) {
        if (Date.now() >= requestDeadlineAt) break;
        const remainingTimeoutMs = Math.max(3_000, requestDeadlineAt - Date.now());
        const variant = configVariants[vIdx];
        try {
          const thinkingPatch =
            variant.thinking === 'budget_light'
              ? { thinkingConfig: { thinkingBudget: 512 } }
              : variant.thinking === 'level_low'
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : variant.thinking === 'budget_zero'
              ? { thinkingConfig: { thinkingBudget: 0 } }
              : variant.thinking === 'minimal'
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } }
              : {};

          const response = await withHardTimeout(
            client.models.generateContent({
              model: candidateModel,
              contents,
              config: {
                systemInstruction: systemInstruction || undefined,
                ...(resolvedMaxOutputTokens ? { maxOutputTokens: resolvedMaxOutputTokens } : {}),
                ...(variant.useSchema
                  ? { responseMimeType: 'application/json', responseSchema }
                  : { responseMimeType: 'application/json' }),
                ...thinkingPatch,
              },
            }),
            remainingTimeoutMs,
            `Gemini JSON (${candidateModel})`
          );

          recordServerKeyCall('gemini', keyFingerprint, candidateModel);
          return {
            response,
            modelUsed: candidateModel,
            keyIndexUsed: clientIdx,
          };
        } catch (err: unknown) {
          lastError = err;
          const msg = err instanceof Error ? err.message : String(err);

          const isKeyInvalid =
            msg.includes('API_KEY_INVALID') ||
            msg.includes('API key not valid') ||
            msg.includes('403') ||
            msg.includes('PERMISSION_DENIED') ||
            msg.toLowerCase().includes('free tier is not available');

          if (isKeyInvalid) {
            deadKeyIndices.add(clientIdx);
            markServerKeyDead('gemini', keyFingerprint);
            if (deadKeyIndices.size >= clients.length) {
              throw err;
            }
            break; // try next client key
          }

          if (isPermanentModelNotFoundError(msg)) {
            // Do NOT count permanent 404/limit:0 models against live attempt cap
            markModelUnsupportedForKey(keyFingerprint, candidateModel);
            break; // try next key/model immediately
          }

          const lowerMsg = msg.toLowerCase();
          const isThinkingConfigRejected =
            variant.thinking !== 'omitted' &&
            (msg.includes('400') || msg.includes('INVALID_ARGUMENT')) &&
            (lowerMsg.includes('thinking') || lowerMsg.includes('budget'));

          if (isThinkingConfigRejected) {
            stage3ModelsRejectingThinkingConfig.add(`${candidateModel}:${variant.thinking}`);
            if (resolvedThinkingMode === 'minimal_translate') {
              stage3ModelsRejectingThinkingConfig.add(candidateModel);
            }
          }

          const isConfigRejected =
            isThinkingConfigRejected ||
            lowerMsg.includes('thinking') ||
            msg.includes('INVALID_ARGUMENT') ||
            lowerMsg.includes('response_schema') ||
            lowerMsg.includes('responsemimetype');

          if (isConfigRejected && vIdx < configVariants.length - 1) {
            continue; // try next thinking/schema variant on this same model
          }

          if (!countedAsLiveAttempt) {
            countedAsLiveAttempt = true;
            attemptedLiveModelsCount++;
          }

          if (isGeminiServerOverloadError(msg)) {
            sawServerOverload = true;
            rateLimitedKeyIndices.add(clientIdx);
            // Transient 503 High Demand: when client pinned 1 key, skip server sleep so client rotates immediately
            if (!clientPinnedKey) {
              await sleepServerAbortable(2_500);
            }
            break;
          }

          if (isGeminiQuotaError(msg)) {
            rateLimitedKeyIndices.add(clientIdx);
            lastRateLimitError = err;
            if (isExplicitDailyRpdError(msg)) {
              sawExplicitDailyRpd = true;
              markServerKeyModelDailyExhausted('gemini', keyFingerprint, candidateModel);
            }
            break; // abort variant loop — rotate to next key on this model
          }

          if (isTimeoutErrorMessage(msg)) {
            rateLimitedKeyIndices.add(clientIdx);
            if (clients.length > 1) {
              await sleepServerAbortable(1_500);
            }
            break;
          }

          throw err;
        }
      }
    }
  }
  if (lastRateLimitError) {
    const rawDetail =
      lastRateLimitError instanceof Error ? lastRateLimitError.message : String(lastRateLimitError);
    const kind: 'rpm' | 'rpd' =
      sawExplicitDailyRpd || isExplicitDailyRpdError(rawDetail) ? 'rpd' : 'rpm';
    if (clientPinnedKey) {
      const tag = kind === 'rpd' ? 'PINNED_KEY_RPD_EXHAUSTED' : 'PINNED_KEY_RPM_LIMIT';
      throw new Error(
        `${tag} [${fullChain.join(' -> ')}]: ဤ Gemini key တစ်ခုတည်း (${kind === 'rpd' ? 'နေ့စဉ် RPD' : '၁ မိနစ် RPM'}) ကန့်သတ်ချက် ပြည့်ပါသည်။ [${rawDetail.slice(0, 180)}]`
      );
    }
    throw new Error(
      formatGeminiPoolExhaustedError({
        chain: fullChain,
        kind,
        detail: rawDetail,
      })
    );
  }
  if (sawServerOverload) {
    throw new Error(
      `Google Gemini Server ခေတ္တဝန်အားများနေပါသည် (HTTP 503 High Demand — Quota ပြည့်ခြင်းမဟုတ်ပါ)။ စက္ကန့်အနည်းငယ်စောင့်ပြီး Resume ပြန်နှိပ်ပါ။`
    );
  }
  if (!lastError) {
    if (skippedDeadKeyCount > 0 && deadKeyIndices.size >= clients.length) {
      throw new Error(
        `403 API_KEY_INVALID: Provided Gemini API key(s) were previously marked invalid or lacked Free Tier access.`
      );
    }
    if (skippedDailyRpdCount > 0 || skippedRpmCount > 0) {
      const skipKind: 'rpm' | 'rpd' =
        sawExplicitDailyRpd || skippedDailyRpdCount > 0 ? 'rpd' : 'rpm';
      throw new Error(
        formatGeminiPoolExhaustedError({
          chain: fullChain,
          kind: skipKind,
          detail: 'All candidate keys are currently in server-side RPM/RPD cooldown.',
        })
      );
    }
    if (skippedUnsupportedCount > 0) {
      throw new Error(
        `404 NOT_FOUND: Model(s) [${fullChain.join(', ')}] not available for the provided API key(s).`
      );
    }
  }
  throw (
    lastError ||
    new Error('No supported Gemini model succeeded for the provided API key(s).')
  );
}

// ============================================================================
// Multi-Provider Free Model Chains & Shared OpenAI-Compatible Helpers
// (OpenRouter & Groq Text/Vision Proxy Utilities)
// ============================================================================

export function buildOrderedApiKeys(
  primaryKey?: string,
  pool?: string[],
  maxKeys = 20,
  pinnedApiKey?: string
): string[] {
  const cleanPinned = (pinnedApiKey || '').trim();
  if (cleanPinned) {
    return [cleanPinned];
  }
  const ordered: string[] = [];
  const add = (k?: unknown) => {
    if (typeof k !== 'string') return;
    const trimmed = k.trim();
    if (trimmed && !ordered.includes(trimmed) && ordered.length < maxKeys) {
      ordered.push(trimmed);
    }
  };
  add(primaryKey);
  if (Array.isArray(pool)) {
    for (const k of pool) {
      add(k);
    }
  }
  return ordered;
}

export function getProviderKeyFingerprint(provider: string, apiKey: string): string {
  return `${provider}:${getGeminiKeyFingerprint(apiKey)}`;
}

export function extractOpenAiCompatibleContent(data: unknown): {
  content: string;
  usageMetadata?: {
    promptTokenCount: number;
    candidatesTokenCount: number;
    totalTokenCount: number;
  };
} {
  const obj = (data && typeof data === 'object' ? data : {}) as {
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }>;
      };
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    };
  };

  const rawContent = obj.choices?.[0]?.message?.content;
  let content = '';
  if (typeof rawContent === 'string') {
    content = rawContent.trim();
  } else if (Array.isArray(rawContent)) {
    content = rawContent
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .join('')
      .trim();
  }

  const usageMetadata = obj.usage
    ? {
        promptTokenCount: Number(obj.usage.prompt_tokens) || 0,
        candidatesTokenCount: Number(obj.usage.completion_tokens) || 0,
        totalTokenCount:
          Number(obj.usage.total_tokens) ||
          (Number(obj.usage.prompt_tokens) || 0) + (Number(obj.usage.completion_tokens) || 0),
      }
    : undefined;

  return { content, usageMetadata };
}

