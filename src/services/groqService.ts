import { GlossaryEntry, LogLevel, SubtitleSegment, WhisperModelOption } from '../types/subtitle';
import { ExtractedAudioChunk } from './ffmpegService';
import {
  LiveProviderRateLimits,
  QuotaProvider,
  recordApiQuotaUsage,
} from '../utils/quotaTracker';
import { RawTranscriptSegment, snapSegmentsToSpeechVAD } from '../utils/audioVadSync';
import {
  computeCharBigramSimilarity,
  normalizeForSimilarity,
} from '../utils/dialogueMergeEngine';
import {
  getKeyStatus,
  isExplicitDailyRpdText,
  markKeyStatus,
} from '../utils/keyHealthStore';
import { GROQ_STT_MODELS } from '../config/aiModels';
import {
  computeEarliestRunnableWaitMs,
  everyKeyTerminalOnModel,
  hasAnyNonTerminalKeyOnModel,
} from '../utils/modelFirstKeySweep';

export const GROQ_STT_LOCKED_CHAIN: readonly WhisperModelOption[] = GROQ_STT_MODELS;

/**
 * Builds a concise (<= 200 char) Whisper `prompt` hint so Simplified Chinese punctuation
 * and top active character/glossary names stay consistent without triggering prompt hallucination.
 */
export function buildWhisperSttPrompt(
  languageHint?: string,
  glossaryEntries?: GlossaryEntry[]
): string | undefined {
  const maxLen = 200;
  const cleanLang = (languageHint || '').trim().toLowerCase();
  const terms = Array.isArray(glossaryEntries)
    ? Array.from(
        new Set(
          glossaryEntries
            .map((e) => (e?.originalTerm || '').split(/[,/|]/)[0]?.trim() || '')
            .filter((t) => t.length >= 2 && t.length <= 24)
        )
      ).slice(0, 8)
    : [];

  if (cleanLang === 'zh') {
    const base = '以下是简体中文对话，请使用标准简体中文标点符号（，。？！）。';
    if (terms.length === 0) return base;
    let out = `${base}词汇：`;
    for (const term of terms) {
      const next = out.endsWith('：') ? `${out}${term}` : `${out}、${term}`;
      if (next.length > maxLen) break;
      out = next;
    }
    return out.slice(0, maxLen);
  }

  if (terms.length > 0) {
    let out = 'Names: ';
    for (const term of terms) {
      const next = out === 'Names: ' ? `${out}${term}` : `${out}, ${term}`;
      if (next.length > maxLen) break;
      out = next;
    }
    return out === 'Names: ' ? undefined : out.slice(0, maxLen);
  }

  return undefined;
}

const GROQ_TRANSCRIPTION_ENDPOINT = 'https://api.groq.com/openai/v1/audio/transcriptions';
const CHUNK_DURATION_SECONDS = 900; // 15 minutes

interface GroqVerboseSegment {
  id: number;
  start: number;
  end: number;
  text: string;
}

interface GroqVerboseResponse {
  segments?: GroqVerboseSegment[];
  text?: string;
  rateLimits?: LiveProviderRateLimits;
  error?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function abortableSleep(
  ms: number,
  shouldAbort?: () => boolean
): Promise<void> {
  const endAt = Date.now() + ms;
  while (Date.now() < endAt) {
    if (shouldAbort?.()) {
      throw new Error('PIPELINE_PAUSED_BY_USER');
    }
    await sleep(Math.min(250, Math.max(50, endAt - Date.now())));
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to encode audio chunk to base64.'));
    reader.readAsDataURL(blob);
  });
}

function parseGroqDirectHeaders(headers: Headers): LiveProviderRateLimits | undefined {
  const parsePos = (name: string): number | undefined => {
    const raw = headers.get(name);
    if (raw === null || raw.trim() === '') return undefined;
    const n = Number(raw.trim());
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const limitRequests = parsePos('x-ratelimit-limit-requests');
  const remainingRequests = parsePos('x-ratelimit-remaining-requests');
  const resetRequests = headers.get('x-ratelimit-reset-requests')?.trim() || undefined;
  const limitTokens = parsePos('x-ratelimit-limit-tokens');
  const remainingTokens = parsePos('x-ratelimit-remaining-tokens');
  const resetTokens = headers.get('x-ratelimit-reset-tokens')?.trim() || undefined;
  const limitAudioSeconds = parsePos('x-ratelimit-limit-audio-seconds');
  const remainingAudioSeconds = parsePos('x-ratelimit-remaining-audio-seconds');
  const resetAudioSeconds = headers.get('x-ratelimit-reset-audio-seconds')?.trim() || undefined;
  const retryAfterSeconds = parsePos('retry-after');

  const hasReq = limitRequests !== undefined && limitRequests > 0 && remainingRequests !== undefined;
  const hasTok = limitTokens !== undefined && limitTokens > 0 && remainingTokens !== undefined;
  const hasAud =
    limitAudioSeconds !== undefined && limitAudioSeconds > 0 && remainingAudioSeconds !== undefined;

  if (!hasReq && !hasTok && !hasAud) {
    return retryAfterSeconds !== undefined ? { retryAfterSeconds } : undefined;
  }

  return {
    limitRequests: hasReq ? limitRequests : undefined,
    remainingRequests: hasReq ? remainingRequests : undefined,
    resetRequests,
    limitTokens: hasTok ? limitTokens : undefined,
    remainingTokens: hasTok ? remainingTokens : undefined,
    resetTokens,
    limitAudioSeconds: hasAud ? limitAudioSeconds : undefined,
    remainingAudioSeconds: hasAud ? remainingAudioSeconds : undefined,
    resetAudioSeconds,
    retryAfterSeconds,
    fetchedAt: new Date().toISOString(),
  };
}

function extractGroqRetryDelayMs(
  retryAfterHeaderSec: number | undefined,
  errorText: string
): number | null {
  if (typeof retryAfterHeaderSec === 'number' && Number.isFinite(retryAfterHeaderSec) && retryAfterHeaderSec > 0) {
    return Math.min(65000, Math.max(2000, Math.ceil(retryAfterHeaderSec * 1000) + 500));
  }
  const bodyMatch =
    errorText.match(/try\s+again\s+in\s+(?:(\d+)m)?([\d.]+)s/i) ||
    errorText.match(/retry\s+after\s+([\d.]+)\s*s/i);
  if (bodyMatch) {
    if (bodyMatch.length >= 3 && bodyMatch[2]) {
      const mins = bodyMatch[1] ? parseInt(bodyMatch[1], 10) : 0;
      const secs = parseFloat(bodyMatch[2]);
      const total = mins * 60 + secs;
      if (Number.isFinite(total) && total > 0) {
        return Math.min(65000, Math.max(2000, Math.ceil(total * 1000) + 500));
      }
    } else if (bodyMatch[1]) {
      const secs = parseFloat(bodyMatch[1]);
      if (Number.isFinite(secs) && secs > 0) {
        return Math.min(65000, Math.max(2000, Math.ceil(secs * 1000) + 500));
      }
    }
  }
  return null;
}

function loadCandidateGroqKeys(primaryKey: string): string[] {
  const ordered: string[] = [];
  const add = (k?: string | null) => {
    const t = (k || '').trim();
    if (t && !ordered.includes(t)) {
      ordered.push(t);
    }
  };

  add(primaryKey);
  try {
    add(localStorage.getItem('groq_api_key'));
    const rawPool = localStorage.getItem('groq_api_key_pool_v1');
    if (rawPool) {
      const parsed = JSON.parse(rawPool);
      if (Array.isArray(parsed)) {
        for (const k of parsed) {
          if (typeof k === 'string') add(k);
        }
      }
    }
  } catch {
    // ignore storage access issues
  }
  return ordered;
}

/**
 * Stage 1 — Audio STT (Groq Dedicated, 0% Gemini Quota)
 * Locked Chain: `['whisper-large-v3', 'whisper-large-v3-turbo']`
 * Strictly Key-First, Model-Second:
 * - Rotate across ALL Groq API keys for `whisper-large-v3` first;
 * - Only if ALL Groq keys are rate-limited (`429`) on `whisper-large-v3`, reset the per-model
 *   `rateLimitedKeyIndices` set and rotate across ALL Groq keys for `whisper-large-v3-turbo`.
 */
async function transcribeSingleChunkWithRetry(
  chunk: ExtractedAudioChunk,
  groqApiKey: string,
  _preferredModel: WhisperModelOption,
  onLog: (message: string, level?: LogLevel) => void,
  shouldAbort?: () => boolean,
  languageHint?: string,
  preferredKeyOffset = 0,
  promptHint?: string
): Promise<GroqVerboseSegment[]> {
  const candidateKeys = loadCandidateGroqKeys(groqApiKey);
  if (candidateKeys.length === 0) {
    throw new Error(
      'STAGE_POOL_EXHAUSTED [Groq Audio STT (whisper-large-v3 -> whisper-large-v3-turbo)]: မိမိကိုယ်ပိုင် Groq API Key ထည့်သွင်းရန် လိုအပ်ပါသည် — Settings (AI Key & စနစ်) သို့မဟုတ် Link/ဖိုင် ကဏ္ဍတွင် သင့်ကိုယ်ပိုင် Groq API Key (gsk_...) ကို ထည့်သွင်းပြီး Resume နှိပ်ပါ။ (No Groq API key configured for Stage 1 Audio STT. Add a Groq API key and click Resume.)'
    );
  }

  let audioBase64Cache: string | null = null;
  let useDirectFallback = false;
  let lastErrorText = 'Groq Whisper request failed across all keys and models.';
  const deadKeyIndices = new Set<number>();

  for (let pass = 1; pass <= 2; pass++) {
    if (pass === 2) {
      const now = Date.now();
      let hasNonExhausted = false;
      let minWaitMs = Number.POSITIVE_INFINITY;
      for (let i = 0; i < candidateKeys.length; i++) {
        if (deadKeyIndices.has(i)) continue;
        for (const m of GROQ_STT_LOCKED_CHAIN) {
          const st = getKeyStatus('groq', candidateKeys[i], m, now);
          if (st?.status === 'dead_key') break;
          if (st?.status === 'rpd_exhausted') continue;
          hasNonExhausted = true;
          minWaitMs = st ? Math.min(minWaitMs, Math.max(0, st.expiresAtMs - now)) : 0;
        }
      }
      if (!hasNonExhausted || !Number.isFinite(minWaitMs) || minWaitMs > 70_000) {
        break;
      }
      if (minWaitMs > 0) {
        onLog(
          `[Groq STT Pool] All active Groq keys temporarily cooling. Waiting ${Math.ceil(
            minWaitMs / 1000
          )}s before auto-retry...`,
          'warn'
        );
        await abortableSleep(minWaitMs, shouldAbort);
      }
    }

  for (const activeModel of GROQ_STT_LOCKED_CHAIN) {
    // Strictly per-model scope: reset rate-limit set before trying Model 2 across the key pool
    const rateLimitedKeyIndices = new Set<number>();

    for (let kStep = 0; kStep < candidateKeys.length; kStep++) {
      const keyIdx = (preferredKeyOffset + kStep) % candidateKeys.length;
      if (shouldAbort?.()) {
        throw new Error('PIPELINE_PAUSED_BY_USER');
      }
      if (deadKeyIndices.has(keyIdx) || rateLimitedKeyIndices.has(keyIdx)) {
        continue;
      }

      const currentKey = candidateKeys[keyIdx];
      const persistedStatus = getKeyStatus('groq', currentKey, activeModel);
      if (persistedStatus) {
        if (persistedStatus.status === 'dead_key') {
          deadKeyIndices.add(keyIdx);
        } else {
          rateLimitedKeyIndices.add(keyIdx);
        }
        continue;
      }
      const sttController = new AbortController();
      let sttTimedOut = false;
      let sttAbortedByUser = false;
      const sttTimeoutHandle = globalThis.setTimeout(() => {
        sttTimedOut = true;
        sttController.abort();
      }, 60_000);
      const sttAbortPoll = shouldAbort
        ? globalThis.setInterval(() => {
            if (shouldAbort()) {
              sttAbortedByUser = true;
              sttController.abort();
            }
          }, 200)
        : null;

      try {
        let status = 0;
        let ok = false;
        let data: GroqVerboseResponse = {};
        let errorText = '';
        let liveRateLimits: LiveProviderRateLimits | undefined;

        if (!useDirectFallback) {
          if (!audioBase64Cache) {
            audioBase64Cache = await blobToBase64(chunk.blob);
          }
          const proxyResp = await fetch('/api/groq/transcribe', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            signal: sttController.signal,
            body: JSON.stringify({
              audioBase64: audioBase64Cache,
              filename: chunk.filename,
              mimeType: chunk.blob.type || 'audio/mpeg',
              model: activeModel,
              temperature: '0',
              ...(languageHint && /^[a-z]{2}$/i.test(languageHint.trim())
                ? { language: languageHint.trim().toLowerCase() }
                : {}),
              ...(promptHint && promptHint.trim()
                ? { prompt: promptHint.trim().slice(0, 200) }
                : {}),
              groqApiKey: currentKey,
              timeoutMs: 45_000,
            }),
          });

          if (proxyResp.status === 404) {
            useDirectFallback = true;
          } else {
            status = proxyResp.status;
            ok = proxyResp.ok;
            const rawText = await proxyResp.text();
            try {
              data = JSON.parse(rawText) as GroqVerboseResponse;
            } catch {
              data = { error: rawText };
            }
            liveRateLimits = data.rateLimits;
            if (!ok) {
              errorText = data.error || rawText || `HTTP ${status}`;
            }
          }
        }

        if (useDirectFallback) {
          const formData = new FormData();
          formData.append('file', chunk.blob, chunk.filename);
          formData.append('model', activeModel);
          formData.append('response_format', 'verbose_json');
          formData.append('timestamp_granularities[]', 'segment');
          formData.append('temperature', '0');
          if (languageHint && /^[a-z]{2}$/i.test(languageHint.trim())) {
            formData.append('language', languageHint.trim().toLowerCase());
          }
          if (promptHint && promptHint.trim()) {
            formData.append('prompt', promptHint.trim().slice(0, 200));
          }

          const directResp = await fetch(GROQ_TRANSCRIPTION_ENDPOINT, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${currentKey}`,
            },
            body: formData,
            signal: sttController.signal,
          });
          status = directResp.status;
          ok = directResp.ok;
          liveRateLimits = parseGroqDirectHeaders(directResp.headers);
          if (ok) {
            data = (await directResp.json()) as GroqVerboseResponse;
          } else {
            errorText = await directResp.text();
          }
        }

        if (ok) {
          const segs = data.segments ?? [];
          const lastEndSec = segs.length > 0 ? Math.ceil(segs[segs.length - 1].end || 0) : 0;
          const billedAudioSec = Math.max(
            10,
            lastEndSec > 0 ? lastEndSec : chunk.durationSeconds ?? 180
          );
          recordApiQuotaUsage({
            provider: 'groq',
            apiKey: currentKey,
            category: 'stt',
            modelUsed: activeModel,
            audioSeconds: billedAudioSec,
            liveRateLimits,
          });
          return segs;
        }

        lastErrorText = errorText || `HTTP ${status}`;
        const hintedDelayMs =
          status === 429 ? extractGroqRetryDelayMs(liveRateLimits?.retryAfterSeconds, errorText) : null;
        const retryAfterSec = hintedDelayMs
          ? Math.ceil(hintedDelayMs / 1000)
          : liveRateLimits?.retryAfterSeconds;

        if (status === 429) {
          rateLimitedKeyIndices.add(keyIdx);
          const isDaily = isExplicitDailyRpdText(errorText, retryAfterSec);
          markKeyStatus({
            provider: 'groq',
            apiKey: currentKey,
            model: activeModel,
            status: isDaily ? 'rpd_exhausted' : 'rpm_cooldown',
            retryAfterSec,
            detail: lastErrorText,
          });
          recordApiQuotaUsage({
            provider: 'groq',
            apiKey: currentKey,
            category: 'stt',
            modelUsed: activeModel,
            isRateLimitHit: true,
            retryAfterSeconds: retryAfterSec,
            errorSummary: isDaily
              ? `Groq RPD နေ့စဉ် Quota ပြည့် (${activeModel})`
              : `Groq HTTP 429 Rate Limit (${activeModel})`,
            liveRateLimits,
          });
        } else if (status === 402) {
          rateLimitedKeyIndices.add(keyIdx);
          markKeyStatus({
            provider: 'groq',
            apiKey: currentKey,
            model: activeModel,
            status: 'rpd_exhausted',
            ttlMs: 6 * 60 * 60 * 1000,
            detail: lastErrorText,
          });
          recordApiQuotaUsage({
            provider: 'groq',
            apiKey: currentKey,
            category: 'stt',
            modelUsed: activeModel,
            isRateLimitHit: true,
            retryAfterSeconds: 3600,
            errorSummary: `Groq Credit Limit (HTTP 402 · ${activeModel})`,
            liveRateLimits,
          });
        } else if (status === 401 || status === 403) {
          deadKeyIndices.add(keyIdx);
          markKeyStatus({
            provider: 'groq',
            apiKey: currentKey,
            model: '*',
            status: 'dead_key',
            detail: lastErrorText,
          });
          recordApiQuotaUsage({
            provider: 'groq',
            apiKey: currentKey,
            category: 'stt',
            modelUsed: activeModel,
            isInvalidKey: true,
            errorSummary: `Groq Key မမှန်ပါ (HTTP ${status})`,
          });
        } else if (status === 503 || status === 504 || status >= 500) {
          rateLimitedKeyIndices.add(keyIdx);
          markKeyStatus({
            provider: 'groq',
            apiKey: currentKey,
            model: activeModel,
            status: 'busy_503',
            detail: lastErrorText,
          });
        } else {
          rateLimitedKeyIndices.add(keyIdx);
        }

        if (kStep < candidateKeys.length - 1) {
          const nextKeyIdx = (preferredKeyOffset + kStep + 1) % candidateKeys.length;
          onLog(
            `[Groq STT Pool] Key #${keyIdx + 1}/${candidateKeys.length} hit HTTP ${status} on ${activeModel}. Auto-rotating to Groq Key #${
              nextKeyIdx + 1
            }/${candidateKeys.length} on ${activeModel}...`,
            'warn'
          );
          await abortableSleep(500, shouldAbort);
          continue;
        }
      } catch (err) {
        if (sttAbortedByUser || shouldAbort?.()) {
          throw new Error('PIPELINE_PAUSED_BY_USER');
        }
        if (err instanceof Error && err.message === 'PIPELINE_PAUSED_BY_USER') {
          throw err;
        }
        const errMsg = sttTimedOut
          ? `Groq Whisper request timed out after 60s on ${chunk.filename}.`
          : err instanceof Error
          ? err.message
          : String(err);
        lastErrorText = errMsg;
        rateLimitedKeyIndices.add(keyIdx);
        if (sttTimedOut) {
          markKeyStatus({
            provider: 'groq',
            apiKey: currentKey,
            model: activeModel,
            status: 'busy_503',
            detail: errMsg,
          });
        }
        if (kStep < candidateKeys.length - 1) {
          const nextKeyIdx = (preferredKeyOffset + kStep + 1) % candidateKeys.length;
          onLog(
            `[Groq STT Pool] Key #${keyIdx + 1}/${candidateKeys.length} failed on ${activeModel} (${errMsg.slice(
              0,
              140
            )}). Rotating to Groq Key #${nextKeyIdx + 1}/${candidateKeys.length}...`,
            'warn'
          );
          await abortableSleep(500, shouldAbort);
          continue;
        }
      } finally {
        globalThis.clearTimeout(sttTimeoutHandle);
        if (sttAbortPoll !== null) {
          globalThis.clearInterval(sttAbortPoll);
        }
      }
    }

    if (deadKeyIndices.size >= candidateKeys.length) {
      break;
    }

    const groqModelDeps = {
      isRouterDeadKey: (_provider: QuotaProvider, apiKey: string) => {
        const idx = candidateKeys.indexOf(apiKey);
        return idx >= 0 && deadKeyIndices.has(idx);
      },
      getRouterCooldownUntil: () => 0,
      getRpmWaitMs: () => 0,
    };

    if (
      activeModel === GROQ_STT_LOCKED_CHAIN[0] &&
      GROQ_STT_LOCKED_CHAIN.length > 1
    ) {
      if (
        !everyKeyTerminalOnModel(
          'groq',
          candidateKeys,
          activeModel,
          groqModelDeps.isRouterDeadKey,
          deadKeyIndices
        ) &&
        hasAnyNonTerminalKeyOnModel(
          'groq',
          candidateKeys,
          activeModel,
          groqModelDeps.isRouterDeadKey,
          deadKeyIndices
        )
      ) {
        const waitPlan = computeEarliestRunnableWaitMs(
          'groq',
          candidateKeys,
          activeModel,
          groqModelDeps,
          deadKeyIndices
        );
        if (waitPlan.hasCandidate && waitPlan.minWaitMs <= 70_000) {
          if (waitPlan.minWaitMs > 0) {
            onLog(
              `[Groq STT · Option A] ${activeModel} — RPM/cooldown slot ${Math.ceil(
                waitPlan.minWaitMs / 1000
              )}s စောင့်နေသည် (turbo သို့ မကျော်ပါ)`,
              'warn'
            );
            await abortableSleep(waitPlan.minWaitMs, shouldAbort);
          }
          rateLimitedKeyIndices.clear();
          continue;
        }
      }

      if (
        everyKeyTerminalOnModel(
          'groq',
          candidateKeys,
          activeModel,
          groqModelDeps.isRouterDeadKey,
          deadKeyIndices
        )
      ) {
        onLog(
          `[Groq STT Pool] whisper-large-v3 — key အားလုံး RPD/dead။ whisper-large-v3-turbo သို့ ကူးပြောင်းမည်...`,
          'warn'
        );
        rateLimitedKeyIndices.clear();
        await abortableSleep(250, shouldAbort);
      }
    }
  }
  }

  throw new Error(
    `STAGE_POOL_EXHAUSTED [Groq Audio STT (${GROQ_STT_LOCKED_CHAIN.join(' -> ')})]: Groq API Key အားလုံး (${GROQ_STT_LOCKED_CHAIN.join(' နှင့် ')}) တွင် Quota/Rate-Limit ပြည့်သွားပါပြီ။ Groq API Key အသစ်ထပ်ထည့်ပါ သို့မဟုတ် ခေတ္တစောင့်ပြီး Resume နှိပ်ပါ။ (All Groq API keys exhausted across ${GROQ_STT_LOCKED_CHAIN.join(' -> ')}. Add a new Groq API key or wait briefly and click Resume.) [${lastErrorText.slice(0, 180)}]`
  );
}

function areWhisperLinesNearIdentical(normAnchor: string, normCandidate: string): boolean {
  if (!normAnchor || !normCandidate) return false;
  if (normAnchor === normCandidate) return true;
  const lenA = Array.from(normAnchor).length;
  const lenB = Array.from(normCandidate).length;
  if (Math.min(lenA, lenB) < 3) return false;
  if (computeCharBigramSimilarity(normAnchor, normCandidate) >= 0.82) return true;
  const coverage = Math.min(lenA, lenB) / Math.max(lenA, lenB);
  return coverage >= 0.78 && (normAnchor.includes(normCandidate) || normCandidate.includes(normAnchor));
}

/**
 * Removes Whisper BGM hallucination loops where 3+ consecutive segments repeat
 * identical or near-identical normalized text, preserving only the first line.
 */
export function cleanWhisperRepeatLoopSegments(
  segments: SubtitleSegment[],
  onLog?: (message: string, level?: LogLevel) => void
): SubtitleSegment[] {
  if (segments.length < 3) return segments;

  const cleaned: SubtitleSegment[] = [];
  let removedCount = 0;
  let i = 0;

  while (i < segments.length) {
    const anchor = segments[i];
    const normAnchor = normalizeForSimilarity(anchor.originalText);
    let runEnd = i + 1;

    if (normAnchor) {
      while (runEnd < segments.length) {
        const normCurr = normalizeForSimilarity(segments[runEnd].originalText);
        if (!areWhisperLinesNearIdentical(normAnchor, normCurr)) {
          break;
        }
        runEnd++;
      }
    }

    const runLength = runEnd - i;
    if (runLength >= 3) {
      cleaned.push(anchor);
      removedCount += runLength - 1;
    } else {
      for (let k = i; k < runEnd; k++) {
        cleaned.push(segments[k]);
      }
    }
    i = runEnd;
  }

  if (removedCount === 0) return segments;

  onLog?.(
    `[Whisper Cleaner] Removed ${removedCount} repetitive BGM hallucination loop line(s) (3+ consecutive repeats).`,
    'info'
  );
  return cleaned.map((seg, idx) => ({
    ...seg,
    id: idx + 1,
  }));
}

/**
 * Checks whether the user has at least one saved Groq API key (for fallback or Groq-only mode).
 */
export function hasSavedGroqApiKey(primaryKey = ''): boolean {
  return loadCandidateGroqKeys(primaryKey).length > 0;
}

/**
 * Transcribes a single audio chunk via Groq Whisper (used as automatic fallback when Gemini Audio STT fails).
 */
export async function transcribeSingleAudioChunkWithGroq(
  chunk: ExtractedAudioChunk,
  groqApiKey: string,
  preferredModel: WhisperModelOption,
  onLog: (message: string, level?: LogLevel) => void,
  shouldAbort?: () => boolean,
  languageHint?: string,
  promptHint?: string
): Promise<Array<{ start: number; end: number; text: string }>> {
  const segs = await transcribeSingleChunkWithRetry(
    chunk,
    groqApiKey,
    preferredModel,
    onLog,
    shouldAbort,
    languageHint,
    0,
    promptHint
  );
  return segs
    .map((s) => ({
      start: Number(s.start) || 0,
      end: Number(s.end) || 0,
      text: (s.text || '').trim(),
    }))
    .filter((s) => s.text.length > 0);
}

export interface TranscribeOptions {
  startChunkIndex?: number;
  existingSegments?: SubtitleSegment[];
  onChunkCompleted?: (completedChunksCount: number, accumulatedSegments: SubtitleSegment[]) => void;
  onBeforeMergeChunkSegments?: (params: {
    chunk: ExtractedAudioChunk;
    chunkIndex: number;
    totalChunks: number;
    rawSegments: RawTranscriptSegment[];
    chunkOffsetSec: number;
    prevGlobalEndSec?: number;
  }) => Promise<RawTranscriptSegment[]>;
  shouldAbort?: () => boolean;
  interChunkDelaySeconds?: number;
  languageHint?: string;
  glossaryEntries?: GlossaryEntry[];
  prompt?: string;
}

/**
 * Loops through extracted audio chunks starting from `startChunkIndex`,
 * transcribes each via Groq Whisper using the user's own Groq API Key,
 * offsets timestamps accurately per chunk duration, emits incremental checkpoints,
 * and paces requests with a configurable cooldown delay to avoid 1-min RPM/audio limits.
 */
export async function transcribeAudioChunksWithGroq(
  chunks: ExtractedAudioChunk[],
  groqApiKey: string,
  whisperModel: WhisperModelOption,
  onLog: (message: string, level?: LogLevel) => void,
  onProgress: (percent: number, subText: string) => void,
  options: TranscribeOptions = {}
): Promise<SubtitleSegment[]> {
  const candidateKeys = loadCandidateGroqKeys(groqApiKey);
  if (candidateKeys.length === 0) {
    throw new Error(
      'မိမိကိုယ်ပိုင် Groq API Key ထည့်သွင်းရန် လိုအပ်ပါသည် — Settings (AI Key & စနစ်) သို့မဟုတ် Link/ဖိုင် ကဏ္ဍတွင် သင့်ကိုယ်ပိုင် Groq API Key (gsk_...) ကို ထည့်သွင်းပါ။'
    );
  }

  const startChunkIndex = options.startChunkIndex ?? 0;
  const interChunkDelaySec = Math.max(0, Math.min(30, options.interChunkDelaySeconds ?? 10));
  const allSegments: SubtitleSegment[] = options.existingSegments
    ? [...options.existingSegments]
    : [];
  let globalId = allSegments.length + 1;

  if (startChunkIndex > 0 && startChunkIndex < chunks.length) {
    onLog(
      `Resuming Groq Whisper transcription from chunk ${startChunkIndex + 1} of ${chunks.length} (${allSegments.length} lines already saved)...`,
      'info'
    );
  }
  if (chunks.length > 1 && interChunkDelaySec > 0) {
    onLog(
      `Groq Quota-Saver Pacing active: ${chunks.length} audio chunk(s) with ${interChunkDelaySec}s cooldown between chunks to prevent 1-min rate limits.`,
      'info'
    );
  }

  const availableGroqKeyCount = loadCandidateGroqKeys(groqApiKey).length;
  const remainingChunks = Math.max(0, chunks.length - startChunkIndex);
  const groqParallelWaveSize = Math.max(
    1,
    Math.min(3, availableGroqKeyCount, remainingChunks)
  );

  if (groqParallelWaveSize > 1) {
    onLog(
      `Groq Turbo Multi-Key STT active: ${remainingChunks} chunk(s) across ${availableGroqKeyCount} Groq key(s) (${groqParallelWaveSize}x parallel waves).`,
      'info'
    );
  }

  for (
    let waveStart = startChunkIndex;
    waveStart < chunks.length;
    waveStart += groqParallelWaveSize
  ) {
    if (options.shouldAbort?.()) {
      throw new Error('PIPELINE_PAUSED_BY_USER');
    }

    const waveEnd = Math.min(chunks.length, waveStart + groqParallelWaveSize);
    const waveIndices: number[] = [];
    for (let idx = waveStart; idx < waveEnd; idx++) {
      waveIndices.push(idx);
    }

    const progressStart = Math.round((waveStart / chunks.length) * 100);
    if (waveIndices.length === 1) {
      const onlyIdx = waveIndices[0];
      const chunk = chunks[onlyIdx];
      const sizeMb = (chunk.sizeBytes / (1024 * 1024)).toFixed(2);
      onProgress(
        progressStart,
        `Transcribing chunk ${onlyIdx + 1} of ${chunks.length} (${chunk.filename}, ${sizeMb} MB)...`
      );
      onLog(
        `Sending ${chunk.filename} (${sizeMb} MB) to Groq Whisper (${whisperModel})...`,
        'info'
      );
    } else {
      onProgress(
        progressStart,
        `Transcribing chunks ${waveStart + 1}–${waveEnd} of ${chunks.length} in parallel (${waveIndices.length}x Groq keys)...`
      );
      onLog(
        `Sending ${waveIndices.length} audio chunks (${waveStart + 1}–${waveEnd}/${chunks.length}) in parallel across distinct Groq keys...`,
        'info'
      );
    }

    const validLangHint =
      options.languageHint === 'zh' || options.languageHint === 'en'
        ? options.languageHint
        : undefined;
    const whisperPrompt =
      options.prompt || buildWhisperSttPrompt(validLangHint, options.glossaryEntries);

    let waveRawResults: GroqVerboseSegment[][];
    try {
      waveRawResults = await Promise.all(
        waveIndices.map((chunkIdx, posInWave) =>
          transcribeSingleChunkWithRetry(
            chunks[chunkIdx],
            groqApiKey,
            whisperModel,
            onLog,
            options.shouldAbort,
            validLangHint,
            (waveStart + posInWave) % Math.max(1, availableGroqKeyCount),
            whisperPrompt
          )
        )
      );
    } catch (chunkErr) {
      if (options.onChunkCompleted) {
        options.onChunkCompleted(waveStart, [...allSegments]);
      }
      throw chunkErr;
    }

    // Merge & VAD-snap strictly in sequential chunkIndex order so timestamps remain 100% monotonic
    for (let pos = 0; pos < waveIndices.length; pos++) {
      const chunkIndex = waveIndices[pos];
      const chunk = chunks[chunkIndex];
      const groqSegments = waveRawResults[pos];
      const offsetSeconds =
        typeof chunk.startOffsetSeconds === 'number'
          ? chunk.startOffsetSeconds
          : chunks
              .slice(0, chunkIndex)
              .reduce(
                (acc, prev) =>
                  acc + Math.max(1, prev.durationSeconds ?? CHUNK_DURATION_SECONDS),
                0
              );

      const prevGlobalEndSec =
        allSegments.length > 0 ? allSegments[allSegments.length - 1].endTime : undefined;
      const cleanChunkSegments: RawTranscriptSegment[] = groqSegments
        .map((seg) => ({
          start: Math.max(0, Number(seg.start) || 0),
          end: Math.max(
            (Number(seg.start) || 0) + 0.15,
            Number(seg.end) || (Number(seg.start) || 0) + 1.5
          ),
          text: (seg.text || '').trim(),
        }))
        .filter((seg) => seg.text.length > 0);

      let alignedGlobalSegments: RawTranscriptSegment[];
      if (options.onBeforeMergeChunkSegments) {
        alignedGlobalSegments = await options.onBeforeMergeChunkSegments({
          chunk,
          chunkIndex,
          totalChunks: chunks.length,
          rawSegments: cleanChunkSegments,
          chunkOffsetSec: offsetSeconds,
          prevGlobalEndSec,
        });
      } else {
        const vadRes = await snapSegmentsToSpeechVAD(
          chunk.blob,
          cleanChunkSegments,
          offsetSeconds,
          prevGlobalEndSec
        );
        alignedGlobalSegments = vadRes.segments;
        if (vadRes.totalLines > 0) {
          onLog(
            `[Timing Sync] Snapped ${vadRes.snappedLines}/${vadRes.totalLines} lines to speech onset/offset (avg shift ${vadRes.avgShiftMs}ms).`,
            'info'
          );
        }
      }

      let addedForChunk = 0;
      for (const seg of alignedGlobalSegments) {
        const cleanText = (seg.text || '').trim();
        if (!cleanText) continue;

        const startTime = Number(Math.max(0, seg.start).toFixed(3));
        const endTime = Number(Math.max(startTime + 0.15, seg.end).toFixed(3));

        allSegments.push({
          id: globalId++,
          startTime,
          endTime,
          originalText: cleanText,
          burmeseText: '',
        });
        addedForChunk++;
      }

      onLog(
        `Chunk ${chunkIndex + 1}/${chunks.length} complete: extracted ${addedForChunk} subtitle lines.`,
        'success'
      );

      if (options.onChunkCompleted) {
        options.onChunkCompleted(chunkIndex + 1, [...allSegments]);
      }
    }

    // Pace next Groq wave only when wrapping back to same key(s)
    const hasMoreWaves = waveEnd < chunks.length;
    if (hasMoreWaves && interChunkDelaySec > 0 && availableGroqKeyCount <= groqParallelWaveSize) {
      const pctAfterWave = Math.round((waveEnd / chunks.length) * 100);
      const effectiveWaitSec = Math.min(interChunkDelaySec, 6);
      onLog(
        `[Groq Quota-Saver] Cooling down ${effectiveWaitSec}s before Chunk ${waveEnd + 1}/${chunks.length} to avoid 1-min API limit...`,
        'info'
      );
      for (let secLeft = effectiveWaitSec; secLeft > 0; secLeft--) {
        if (options.shouldAbort?.()) {
          throw new Error('PIPELINE_PAUSED_BY_USER');
        }
        onProgress(
          pctAfterWave,
          `⏳ Groq Quota-Saver Cooldown: ${secLeft}s ကျန် (Chunk ${waveEnd + 1}/${chunks.length} မပို့မီ)...`
        );
        await abortableSleep(1000, options.shouldAbort);
      }
    }
  }

  const cleanedSegments = cleanWhisperRepeatLoopSegments(allSegments, onLog);
  onProgress(
    100,
    `Transcribed ${cleanedSegments.length} total subtitle segments across ${chunks.length} chunk(s).`
  );
  return cleanedSegments;
}
