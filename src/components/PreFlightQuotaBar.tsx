import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  KeyRound,
  ShieldCheck,
} from 'lucide-react';
import {
  AppSettings,
  MasterAnalysisCache,
  UILanguage,
} from '../types/subtitle';
import {
  OFFICIAL_GROQ_WHISPER_FREE_LIMITS,
  QUOTA_UPDATED_EVENT,
  QuotaProvider,
  getKeyQuotaStats,
} from '../utils/quotaTracker';
import {
  GEMINI_QUALITY_TRANSLATE_MODELS,
  GITHUB_VISION_MODELS,
} from '../services/aiTaskRouter';
import { GROQ_STT_LOCKED_CHAIN } from '../services/groqService';
import {
  PoolHealthSnapshot,
  formatRemainingDurationLabel,
  getPoolHealthSnapshot,
} from '../utils/keyHealthStore';

export interface PreFlightQuotaBarProps {
  uiLanguage: UILanguage;
  settings: AppSettings;
  selectedFile: File | null;
  masterAnalysisCache?: MasterAnalysisCache | null;
  hasAudioCache: boolean;
  hasCompleteVisionCache: boolean;
  studioMode: 'subtitle' | 'recap';
  onOpenApiKeysModal: () => void;
}

interface PoolHealth {
  provider: QuotaProvider;
  label: string;
  totalKeys: number;
  readyKeys: number;
  cooldownKeys: number;
  invalidKeys: number;
  usedRequestsToday: number;
  remainingGroqMinutes?: number;
  snapshot: PoolHealthSnapshot;
}

function normalizePool(primary: string | undefined, pool: string[] | undefined): string[] {
  return Array.from(
    new Set([
      ...(primary?.trim() ? [primary.trim()] : []),
      ...(Array.isArray(pool) ? pool.map((k) => k.trim()).filter(Boolean) : []),
    ])
  );
}

function analyzePool(
  provider: QuotaProvider,
  label: string,
  keys: string[],
  models: readonly string[]
): PoolHealth {
  const snapshot = getPoolHealthSnapshot(provider, keys, models);
  let usedRequestsToday = 0;
  let usedAudioSecondsToday = 0;
  let trackerInvalidCount = 0;
  let trackerCooldownCount = 0;

  for (const key of keys) {
    const stats = getKeyQuotaStats(provider, key);
    usedRequestsToday += stats.dailyRequests;
    usedAudioSecondsToday += stats.dailyAudioSeconds;
    if (stats.status === 'invalid_key') {
      trackerInvalidCount++;
    } else if (stats.status === 'cooldown_429') {
      trackerCooldownCount++;
    }
  }

  const invalidKeys = Math.max(snapshot.deadKeys, trackerInvalidCount);
  const cooldownKeys = Math.max(
    snapshot.coolingKeys + snapshot.rpdExhaustedKeys + snapshot.busyKeys,
    trackerCooldownCount
  );
  const readyKeys = Math.max(
    0,
    Math.min(snapshot.readyKeys, keys.length - invalidKeys)
  );

  const remainingGroqMinutes =
    provider === 'groq'
      ? Math.max(
          0,
          keys.length * OFFICIAL_GROQ_WHISPER_FREE_LIMITS.dailyAudioMinutes -
            Math.round(usedAudioSecondsToday / 60)
        )
      : undefined;

  return {
    provider,
    label,
    totalKeys: keys.length,
    readyKeys,
    cooldownKeys,
    invalidKeys,
    usedRequestsToday,
    remainingGroqMinutes,
    snapshot,
  };
}

export const PreFlightQuotaBar: React.FC<PreFlightQuotaBarProps> = ({
  uiLanguage,
  settings,
  selectedFile,
  masterAnalysisCache,
  hasAudioCache,
  hasCompleteVisionCache,
  studioMode,
  onOpenApiKeysModal,
}) => {
  const isMy = uiLanguage === 'my';
  const [expanded, setExpanded] = useState(false);
  const [quotaTick, setQuotaTick] = useState(0);

  useEffect(() => {
    const onQuotaUpdate = () => setQuotaTick((t) => t + 1);
    window.addEventListener(QUOTA_UPDATED_EVENT, onQuotaUpdate);
    const interval = window.setInterval(() => setQuotaTick((t) => t + 1), 1000);
    return () => {
      window.removeEventListener(QUOTA_UPDATED_EVENT, onQuotaUpdate);
      window.clearInterval(interval);
    };
  }, []);

  const health = useMemo(() => {
    void quotaTick;
    const geminiKeys = normalizePool(
      settings.geminiApiKey,
      settings.geminiApiKeyPool
    );
    const groqKeys = normalizePool(settings.groqApiKey, settings.groqApiKeyPool);
    const githubKeys = normalizePool(
      settings.githubApiKey,
      settings.githubApiKeyPool
    );

    const gemini = analyzePool(
      'gemini',
      'Gemini',
      geminiKeys,
      GEMINI_QUALITY_TRANSLATE_MODELS
    );
    const groq = analyzePool('groq', 'Groq STT', groqKeys, GROQ_STT_LOCKED_CHAIN);
    const github = analyzePool('github', 'GitHub OCR', githubKeys, GITHUB_VISION_MODELS);

    // Estimate workload for currently loaded video (exact cache duration if available, else conservative MB estimate)
    let estDurationMin = 0;
    let isEstimatedFromSize = false;
    if (
      masterAnalysisCache &&
      typeof masterAnalysisCache.durationSec === 'number' &&
      masterAnalysisCache.durationSec > 0
    ) {
      estDurationMin = masterAnalysisCache.durationSec / 60;
    } else if (selectedFile && selectedFile.size > 0) {
      const sizeMb = selectedFile.size / (1024 * 1024);
      estDurationMin = Math.max(1, Math.min(180, sizeMb / 4.5));
      isEstimatedFromSize = true;
    }

    const effectiveGroqMins =
      typeof settings.groqChunkMinutes === 'number' &&
      Number.isFinite(settings.groqChunkMinutes) &&
      settings.groqChunkMinutes >= 1
        ? Math.max(1, Math.min(15, Math.round(settings.groqChunkMinutes)))
        : 5;
    const effectiveGeminiBatch =
      typeof settings.geminiBatchSize === 'number' &&
      Number.isFinite(settings.geminiBatchSize) &&
      settings.geminiBatchSize >= 10
        ? Math.max(10, Math.min(50, Math.round(settings.geminiBatchSize)))
        : 20;

    const estGroqChunks =
      !hasAudioCache && estDurationMin > 0
        ? Math.max(1, Math.ceil(estDurationMin / effectiveGroqMins))
        : 0;
    const estVisionSheets =
      !hasCompleteVisionCache && estDurationMin > 0 && (settings.enableVisionOcr || studioMode === 'recap')
        ? Math.max(1, Math.ceil((estDurationMin * 60) / 14))
        : 0;
    const estGeminiReqs =
      estDurationMin > 0
        ? studioMode === 'recap'
          ? Math.max(1, Math.ceil(estDurationMin / 4))
          : Math.max(1, Math.ceil((estDurationMin * 16) / effectiveGeminiBatch))
        : 0;

    const warnings: string[] = [];
    const describePoolWait = (pool: PoolHealth, displayName: string): string | null => {
      if (pool.totalKeys === 0 || pool.readyKeys > 0) return null;
      const snap = pool.snapshot;
      if (snap.soonestTransientWaitSec > 0) {
        const lbl = formatRemainingDurationLabel(snap.soonestTransientWaitSec);
        return isMy
          ? `${displayName} Key အားလုံး ခေတ္တ Cooldown (${lbl} စောင့်ပါ)`
          : `All ${displayName} keys cooling (~${lbl} left)`;
      }
      if (snap.soonestRpdWaitSec > 0) {
        const lbl = formatRemainingDurationLabel(snap.soonestRpdWaitSec);
        return isMy
          ? `${displayName} Key အားလုံး RPD ကုန်ပြီ (${lbl} စောင့်ပါ သို့ Key အသစ်ထည့်ပါ)`
          : `All ${displayName} keys RPD exhausted (${lbl} until reset)`;
      }
      if (pool.invalidKeys >= pool.totalKeys) {
        return isMy
          ? `${displayName} Key မှား/ပိတ်ခံထားရသည် (401/403)`
          : `${displayName} key invalid/blocked (401/403)`;
      }
      return null;
    };

    if (gemini.totalKeys === 0) {
      warnings.push(
        isMy
          ? 'Gemini Key မရှိသေးပါ (Keys Modal တွင် ထည့်ပါ)'
          : 'No Gemini API key configured'
      );
    } else if (gemini.readyKeys === 0) {
      warnings.push(
        describePoolWait(gemini, 'Gemini') ||
          (isMy
            ? 'Gemini Key အားလုံး Cooldown ဖြစ်နေပါသည်'
            : 'No active Gemini API key ready')
      );
    }
    if (!hasAudioCache && groq.totalKeys === 0 && settings.sttEngine !== 'gemini_primary') {
      warnings.push(
        isMy
          ? 'Groq Key မရှိသေးပါ (Audio STT အတွက် ထည့်ထားသင့်သည်)'
          : 'No Groq API key configured for Whisper STT'
      );
    } else if (!hasAudioCache && groq.totalKeys > 0 && groq.readyKeys === 0) {
      const w = describePoolWait(groq, 'Groq');
      if (w) warnings.push(w);
    }
    if (
      !hasCompleteVisionCache &&
      (settings.enableVisionOcr || studioMode === 'recap') &&
      github.readyKeys === 0
    ) {
      warnings.push(
        describePoolWait(github, 'GitHub') ||
          (isMy
            ? 'GitHub Token မရှိသေးပါ (Vision OCR အတွက် ထည့်ထားပါ)'
            : 'No active GitHub Token for Vision OCR')
      );
    }
    if (
      estVisionSheets > 0 &&
      github.readyKeys > 0 &&
      estVisionSheets > github.readyKeys * 45
    ) {
      warnings.push(
        isMy
          ? `Vision OCR (~${estVisionSheets} reqs) အတွက် GitHub Token ${Math.ceil(
              estVisionSheets / 45
            )} ခုခန့် ရှိထားပါက ပိုချောမွေ့မည်`
          : `Estimated ~${estVisionSheets} Vision sheets — adding extra GitHub PATs recommended`
      );
    }
    if (
      estDurationMin > 0 &&
      groq.remainingGroqMinutes !== undefined &&
      groq.totalKeys > 0 &&
      estDurationMin > groq.remainingGroqMinutes
    ) {
      warnings.push(
        isMy
          ? `Groq ကျန်ရှိအချိန် (~${groq.remainingGroqMinutes}m) နည်းနေပါသည်`
          : `Groq remaining daily audio (~${groq.remainingGroqMinutes}m) is below video duration`
      );
    }

    return {
      gemini,
      groq,
      github,
      estDurationMin,
      isEstimatedFromSize,
      estGroqChunks,
      estVisionSheets,
      estGeminiReqs,
      warnings,
      allHealthy: warnings.length === 0 && gemini.readyKeys > 0,
    };
  }, [
    quotaTick,
    settings,
    selectedFile,
    masterAnalysisCache,
    hasAudioCache,
    hasCompleteVisionCache,
    studioMode,
    isMy,
  ]);

  const renderChip = (pool: PoolHealth, extraText?: string) => {
    const isOk = pool.readyKeys > 0;
    const isWarn = pool.totalKeys > 0 && pool.readyKeys === 0;
    return (
      <span
        key={pool.provider}
        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-mono-tabular ${
          isOk
            ? 'bg-emerald-950/40 border-emerald-500/35 text-emerald-300'
            : isWarn
            ? 'bg-amber-950/50 border-amber-500/40 text-amber-300'
            : 'bg-slate-900 border-slate-800 text-slate-500'
        }`}
      >
        <span
          className={`w-1.5 h-1.5 rounded-full ${
            isOk
              ? 'bg-emerald-400'
              : isWarn
              ? 'bg-amber-400'
              : 'bg-slate-600'
          }`}
        />
        <span>
          {pool.label}: {pool.readyKeys}/{pool.totalKeys}
          {extraText ? ` · ${extraText}` : ''}
        </span>
      </span>
    );
  };

  return (
    <div
      className={`rounded-xl border px-2.5 py-2 space-y-1.5 transition-colors ${
        health.warnings.length > 0
          ? 'bg-amber-950/20 border-amber-500/35'
          : 'bg-slate-950/85 border-slate-800/90'
      }`}
    >
      {/* Compact Header Row */}
      <div className="flex items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-200 hover:text-white cursor-pointer min-w-0 font-myanmar"
        >
          {health.warnings.length > 0 ? (
            <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          ) : (
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          )}
          <span className="truncate">
            {isMy
              ? health.warnings.length > 0
                ? `Pre-flight Quota (${health.warnings.length} သတိပေးချက်)`
                : 'Pre-flight Key Pool အဆင်သင့်ဖြစ်ပြီ'
              : health.warnings.length > 0
              ? `Pre-flight Check (${health.warnings.length} alert)`
              : 'Pre-flight Key Pool Ready'}
          </span>
          {expanded ? (
            <ChevronUp className="w-3 h-3 text-slate-400 shrink-0" />
          ) : (
            <ChevronDown className="w-3 h-3 text-slate-400 shrink-0" />
          )}
        </button>

        <button
          type="button"
          onClick={onOpenApiKeysModal}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900 hover:bg-indigo-950/80 border border-slate-700/80 hover:border-indigo-500/50 text-[10px] font-semibold text-indigo-300 transition-colors cursor-pointer shrink-0 font-myanmar"
        >
          <KeyRound className="w-2.5 h-2.5" />
          <span>{isMy ? 'Key စစ်/ထည့်' : 'Keys'}</span>
        </button>
      </div>

      {/* Compact Live Ready Summary Line */}
      <div className="text-[10px] font-mono-tabular text-slate-300 truncate">
        Gemini: {health.gemini.readyKeys}/{health.gemini.totalKeys} Ready • Groq:{' '}
        {health.groq.readyKeys}/{health.groq.totalKeys} Ready • GitHub:{' '}
        {health.github.readyKeys}/{health.github.totalKeys} Ready
      </div>

      {/* Live Key Pool Chips */}
      <div className="flex flex-wrap items-center gap-1">
        {renderChip(
          health.gemini,
          health.gemini.usedRequestsToday > 0
            ? `${health.gemini.usedRequestsToday} used`
            : undefined
        )}
        {renderChip(
          health.groq,
          health.groq.totalKeys > 0 && health.groq.remainingGroqMinutes !== undefined
            ? `~${health.groq.remainingGroqMinutes}m`
            : undefined
        )}
        {renderChip(
          health.github,
          health.github.usedRequestsToday > 0
            ? `${health.github.usedRequestsToday} used`
            : undefined
        )}
      </div>

      {/* Warning Line (Always visible if there is an issue) */}
      {health.warnings.length > 0 && (
        <div className="text-[10px] text-amber-200/95 leading-snug space-y-0.5 pt-0.5 font-myanmar">
          {health.warnings.slice(0, expanded ? 5 : 1).map((w, idx) => (
            <div key={idx} className="flex items-start gap-1">
              <span className="text-amber-400 shrink-0">•</span>
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}

      {/* Expanded Workload Estimate Details */}
      {expanded && (
        <div className="pt-1.5 border-t border-slate-800/80 space-y-1 text-[10px] text-slate-300 font-myanmar">
          {health.estDurationMin > 0 ? (
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-slate-400">
              <span>
                {isMy ? 'ခန့်မှန်း ဗီဒီယို:' : 'Video:'}{' '}
                <strong className="text-slate-200 font-mono-tabular">
                  {health.isEstimatedFromSize ? '~' : ''}
                  {Math.round(health.estDurationMin)} min
                </strong>
              </span>
              <span>
                Gemini:{' '}
                <strong className="text-indigo-300 font-mono-tabular">
                  ~{health.estGeminiReqs} req
                </strong>
              </span>
              <span>
                Groq:{' '}
                <strong className="text-emerald-300 font-mono-tabular">
                  {health.estGroqChunks === 0
                    ? 'Cached ✓'
                    : `~${health.estGroqChunks} chunks`}
                </strong>
              </span>
              <span>
                Vision OCR:{' '}
                <strong className="text-sky-300 font-mono-tabular">
                  {health.estVisionSheets === 0
                    ? hasCompleteVisionCache
                      ? 'Cached ✓'
                      : 'Off'
                    : `~${health.estVisionSheets} sheets`}
                </strong>
              </span>
            </div>
          ) : (
            <div className="text-slate-500">
              {isMy
                ? 'ဗီဒီယိုဖိုင် ရွေးချယ်ပြီးပါက ခန့်မှန်းကုန်ကျမည့် API Request အရေအတွက်ကို အလိုအလျောက် တွက်ပြပေးပါမည်။'
                : 'Load a video file to estimate API requests before starting.'}
            </div>
          )}

          {health.allHealthy && (
            <div className="inline-flex items-center gap-1 text-emerald-300/90">
              <CheckCircle2 className="w-3 h-3 shrink-0" />
              <span>
                {isMy
                  ? 'Key Pool အားလုံး အဆင်သင့်ဖြစ်နေသဖြင့် လုပ်ငန်းစတင်နိုင်ပါပြီ။'
                  : 'All required key pools are healthy and ready to run.'}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
