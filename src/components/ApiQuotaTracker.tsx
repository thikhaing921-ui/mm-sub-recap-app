import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  ExternalLink,
  Info,
  KeyRound,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  XCircle,
} from 'lucide-react';
import { GeminiModelOption, UILanguage, WhisperModelOption } from '../types/subtitle';
import {
  ApiKeyLiveStatus,
  KeyQuotaStats,
  LiveProviderRateLimits,
  OFFICIAL_GROQ_WHISPER_FREE_LIMITS,
  QUOTA_UPDATED_EVENT,
  UserQuotaTargets,
  getKeyQuotaStats,
  loadUserQuotaTargets,
  recordLiveKeyVerification,
  resetQuotaUsage,
  saveUserQuotaTargets,
} from '../utils/quotaTracker';
import {
  GEMINI_QUALITY_TRANSLATE_MODELS,
  GITHUB_VISION_MODELS,
  GROQ_TEXT_MODELS,
  resetAllRouterCooldowns,
} from '../services/aiTaskRouter';
import { GROQ_STT_LOCKED_CHAIN } from '../services/groqService';
import {
  KeyModelHealthSnapshot,
  PoolHealthSnapshot,
  clearKeyHealth,
  formatRemainingDurationLabel,
  getPoolHealthSnapshot,
} from '../utils/keyHealthStore';

interface ApiQuotaTrackerProps {
  uiLanguage: UILanguage;
  geminiApiKey: string;
  geminiApiKeyPool: string[];
  geminiModel: GeminiModelOption;
  groqApiKey: string;
  groqApiKeyPool: string[];
  whisperModel: WhisperModelOption;
  githubApiKey?: string;
  githubApiKeyPool?: string[];
  onSelectGeminiKey?: (key: string) => void;
  onSelectGroqKey?: (key: string) => void;
  onSelectGitHubKey?: (key: string) => void;
}

function maskKey(key: string): string {
  const t = (key || '').trim();
  if (!t) return '—';
  if (t.length <= 10) return '••••••••';
  return `${t.slice(0, 6)}•••${t.slice(-4)}`;
}

function formatCompact(num: number): string {
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(Math.round(num));
}

function formatMinutes(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0';
  const mins = seconds / 60;
  if (mins < 10) return mins.toFixed(1);
  return String(Math.round(mins));
}

function formatShortTime(iso?: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function getUsedProgressBarClass(usedPct: number): string {
  if (usedPct >= 85) {
    return '[&::-webkit-progress-value]:bg-rose-500 [&::-moz-progress-bar]:bg-rose-500';
  }
  if (usedPct >= 60) {
    return '[&::-webkit-progress-value]:bg-amber-400 [&::-moz-progress-bar]:bg-amber-400';
  }
  return '[&::-webkit-progress-value]:bg-emerald-500 [&::-moz-progress-bar]:bg-emerald-500';
}

function getUsedPctTextClass(usedPct: number): string {
  if (usedPct >= 85) return 'text-rose-400';
  if (usedPct >= 60) return 'text-amber-300';
  return 'text-emerald-400';
}

function renderStatusBadge(
  status: ApiKeyLiveStatus,
  cooldownSecLeft: number,
  isMy: boolean,
  hasKey: boolean
) {
  if (!hasKey) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-slate-800 text-slate-400 border border-slate-700">
        {isMy ? 'Key မထည့်ရသေး' : 'No Key'}
      </span>
    );
  }
  if (status === 'invalid_key') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-rose-500/15 text-rose-300 border border-rose-500/40">
        <XCircle className="w-3 h-3" />
        <span>{isMy ? 'Key မှားနေသည်' : 'Invalid Key'}</span>
      </span>
    );
  }
  if (status === 'cooldown_429' && cooldownSecLeft > 0) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/40 font-mono-tabular">
        <Clock className="w-3 h-3" />
        <span>{isMy ? `429 စောင့်နေ (${cooldownSecLeft}s)` : `429 Cooldown (${cooldownSecLeft}s)`}</span>
      </span>
    );
  }
  if (status === 'ready') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">
        <CheckCircle2 className="w-3 h-3" />
        <span>{isMy ? 'အဆင်သင့်' : 'Ready'}</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-slate-800/90 text-slate-300 border border-slate-700">
      <ShieldCheck className="w-3 h-3 text-slate-400" />
      <span>{isMy ? 'မစစ်ရသေး' : 'Not Checked'}</span>
    </span>
  );
}

interface VerifiedKeyResult {
  keyIndex?: number;
  status: 'ready' | 'invalid_key' | 'cooldown_429' | 'busy' | 'error';
  message: string;
  freeTierEligible?: boolean;
  freeTierDetail?: string;
  modelStatuses?: Record<string, string>;
  rateLimits?: LiveProviderRateLimits;
  availableQualityModels?: string[];
}

interface VerifyApiResponse {
  gemini?: VerifiedKeyResult;
  groq?: VerifiedKeyResult;
  github?: VerifiedKeyResult;
  geminiPool?: VerifiedKeyResult[];
  groqPool?: VerifiedKeyResult[];
  githubPool?: VerifiedKeyResult[];
  error?: string;
}

function renderPerKeyFreeTierBadge(st: KeyQuotaStats, isMy: boolean) {
  if (st.freeTierEligible === false || st.status === 'invalid_key') {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-rose-500/15 text-rose-300 border border-rose-500/40 font-myanmar shrink-0">
        <XCircle className="w-2.5 h-2.5" />
        <span>{isMy ? 'Free Tier မရ (403/မှား)' : 'No Free Tier'}</span>
      </span>
    );
  }
  if (st.status === 'cooldown_429') {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/40 font-myanmar shrink-0">
        <Clock className="w-2.5 h-2.5" />
        <span>{isMy ? 'Free Tier ✓ · RPD ပြည့်' : 'Free ✓ · 429'}</span>
      </span>
    );
  }
  if (st.status === 'ready' && st.freeTierEligible === true) {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 font-myanmar shrink-0">
        <CheckCircle2 className="w-2.5 h-2.5" />
        <span>{isMy ? 'Free Tier အသင့်' : 'Free Ready'}</span>
      </span>
    );
  }
  if (st.status === 'ready') {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/10 text-emerald-300 border border-emerald-500/30 font-myanmar shrink-0">
        <CheckCircle2 className="w-2.5 h-2.5" />
        <span>{isMy ? 'အဆင်သင့်' : 'Ready'}</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-800 text-slate-400 border border-slate-700 font-myanmar shrink-0">
      <span>{isMy ? 'မစစ်ရသေး' : 'Unchecked'}</span>
    </span>
  );
}

export const ApiQuotaTracker: React.FC<ApiQuotaTrackerProps> = ({
  uiLanguage,
  geminiApiKey,
  geminiApiKeyPool,
  geminiModel,
  groqApiKey,
  groqApiKeyPool,
  whisperModel,
  githubApiKey = '',
  githubApiKeyPool = [],
  onSelectGeminiKey,
  onSelectGroqKey,
  onSelectGitHubKey,
}) => {
  const isMy = uiLanguage === 'my';
  const [tick, setTick] = useState<number>(0);
  const [targets, setTargets] = useState<UserQuotaTargets>(() => loadUserQuotaTargets());
  const [showGeminiTargetInput, setShowGeminiTargetInput] = useState<boolean>(false);
  const [geminiTargetDraft, setGeminiTargetDraft] = useState<string>(() =>
    targets.geminiDailyRequests ? String(targets.geminiDailyRequests) : ''
  );
  const [isVerifying, setIsVerifying] = useState<boolean>(false);
  const [verifyFeedback, setVerifyFeedback] = useState<string | null>(null);

  // Refresh immediately on quota events + 1s tick for live 429 cooldown & RPM decay
  useEffect(() => {
    const onUpdate = () => {
      setTargets(loadUserQuotaTargets());
      setTick((t) => t + 1);
    };
    window.addEventListener(QUOTA_UPDATED_EVENT, onUpdate);
    const interval = window.setInterval(() => setTick((t) => t + 1), 1000);
    return () => {
      window.removeEventListener(QUOTA_UPDATED_EVENT, onUpdate);
      window.clearInterval(interval);
    };
  }, []);

  const orderedGeminiKeys = useMemo(() => {
    const list: string[] = [];
    const add = (k?: string) => {
      const t = (k || '').trim();
      if (t && !list.includes(t)) list.push(t);
    };
    add(geminiApiKey);
    geminiApiKeyPool.forEach(add);
    return list;
  }, [geminiApiKey, geminiApiKeyPool]);

  const orderedGroqKeys = useMemo(() => {
    const list: string[] = [];
    const add = (k?: string) => {
      const t = (k || '').trim();
      if (t && !list.includes(t)) list.push(t);
    };
    add(groqApiKey);
    groqApiKeyPool.forEach(add);
    return list;
  }, [groqApiKey, groqApiKeyPool]);

  const orderedGitHubKeys = useMemo(() => {
    const list: string[] = [];
    const add = (k?: string) => {
      const t = (k || '').trim();
      if (t && !list.includes(t)) list.push(t);
    };
    add(githubApiKey);
    githubApiKeyPool.forEach(add);
    return list;
  }, [githubApiKey, githubApiKeyPool]);

  const activeGeminiKey = orderedGeminiKeys[0] || '';
  const activeGroqKey = orderedGroqKeys[0] || '';
  const activeGitHubKey = orderedGitHubKeys[0] || '';

  const nowMs = Date.now();
  const geminiStats: KeyQuotaStats = useMemo(
    () => getKeyQuotaStats('gemini', activeGeminiKey),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeGeminiKey, tick]
  );
  const groqStats: KeyQuotaStats = useMemo(
    () => getKeyQuotaStats('groq', activeGroqKey),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeGroqKey, tick]
  );
  const githubStats: KeyQuotaStats = useMemo(
    () => getKeyQuotaStats('github', activeGitHubKey),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeGitHubKey, tick]
  );

  const geminiCooldownSec =
    geminiStats.status === 'cooldown_429' && geminiStats.cooldownUntilMs
      ? Math.max(0, Math.ceil((geminiStats.cooldownUntilMs - nowMs) / 1000))
      : 0;
  const groqCooldownSec =
    groqStats.status === 'cooldown_429' && groqStats.cooldownUntilMs
      ? Math.max(0, Math.ceil((groqStats.cooldownUntilMs - nowMs) / 1000))
      : 0;
  const githubCooldownSec =
    githubStats.status === 'cooldown_429' && githubStats.cooldownUntilMs
      ? Math.max(0, Math.ceil((githubStats.cooldownUntilMs - nowMs) / 1000))
      : 0;

  const geminiRpm = geminiStats.recentTimestamps.length;
  const groqRpm = groqStats.recentTimestamps.length;
  const githubRpm = githubStats.recentTimestamps.length;

  // Gemini optional personal target bar (only shown if user explicitly sets a daily goal)
  const geminiTargetLimit = targets.geminiDailyRequests;
  const geminiUsedPct =
    geminiTargetLimit && geminiTargetLimit > 0
      ? Math.min(100, Math.round((geminiStats.dailyRequests / geminiTargetLimit) * 100))
      : null;

  // Groq Request Usage — prefers REAL server x-ratelimit-* headers, else clean local count vs Official 2,000/day
  const groqLiveReq =
    groqStats.liveRateLimits?.limitRequests !== undefined &&
    groqStats.liveRateLimits?.remainingRequests !== undefined
      ? {
          limit: groqStats.liveRateLimits.limitRequests,
          remaining: groqStats.liveRateLimits.remainingRequests,
          used: Math.max(
            0,
            groqStats.liveRateLimits.limitRequests - groqStats.liveRateLimits.remainingRequests
          ),
          reset: groqStats.liveRateLimits.resetRequests,
          isServerLive: true,
        }
      : {
          limit: targets.groqDailyRequests || OFFICIAL_GROQ_WHISPER_FREE_LIMITS.dailyRequests,
          remaining: Math.max(
            0,
            (targets.groqDailyRequests || OFFICIAL_GROQ_WHISPER_FREE_LIMITS.dailyRequests) -
              groqStats.dailyRequests
          ),
          used: groqStats.dailyRequests,
          reset: undefined,
          isServerLive: false,
        };
  const groqReqUsedPct =
    groqLiveReq.limit > 0
      ? Math.min(100, Math.round((groqLiveReq.used / groqLiveReq.limit) * 100))
      : 0;

  // Groq Audio Seconds Usage — prefers REAL server x-ratelimit-*-audio-seconds, else local count vs Official 480 min/day
  const groqLiveAudio =
    groqStats.liveRateLimits?.limitAudioSeconds !== undefined &&
    groqStats.liveRateLimits?.remainingAudioSeconds !== undefined
      ? {
          limitSec: groqStats.liveRateLimits.limitAudioSeconds,
          remainingSec: groqStats.liveRateLimits.remainingAudioSeconds,
          usedSec: Math.max(
            0,
            groqStats.liveRateLimits.limitAudioSeconds -
              groqStats.liveRateLimits.remainingAudioSeconds
          ),
          reset: groqStats.liveRateLimits.resetAudioSeconds,
          isServerLive: true,
        }
      : {
          limitSec:
            (targets.groqDailyAudioMinutes || OFFICIAL_GROQ_WHISPER_FREE_LIMITS.dailyAudioMinutes) *
            60,
          remainingSec: Math.max(
            0,
            (targets.groqDailyAudioMinutes || OFFICIAL_GROQ_WHISPER_FREE_LIMITS.dailyAudioMinutes) *
              60 -
              groqStats.dailyAudioSeconds
          ),
          usedSec: groqStats.dailyAudioSeconds,
          reset: undefined,
          isServerLive: false,
        };
  const groqAudioUsedPct =
    groqLiveAudio.limitSec > 0
      ? Math.min(100, Math.round((groqLiveAudio.usedSec / groqLiveAudio.limitSec) * 100))
      : 0;

  const groqLiveTokens =
    groqStats.liveRateLimits?.limitTokens !== undefined &&
    groqStats.liveRateLimits?.remainingTokens !== undefined
      ? {
          limit: groqStats.liveRateLimits.limitTokens,
          remaining: groqStats.liveRateLimits.remainingTokens,
          used: Math.max(
            0,
            groqStats.liveRateLimits.limitTokens - groqStats.liveRateLimits.remainingTokens
          ),
          reset: groqStats.liveRateLimits.resetTokens,
        }
      : null;

  const hasGroqLiveHeaders = Boolean(
    groqLiveReq.isServerLive || groqLiveAudio.isServerLive || groqLiveTokens
  );

  const mapVerifyStatus = (status: VerifiedKeyResult['status']): ApiKeyLiveStatus =>
    status === 'ready'
      ? 'ready'
      : status === 'cooldown_429'
      ? 'cooldown_429'
      : status === 'invalid_key'
      ? 'invalid_key'
      : 'unknown';

  const handleVerifyKeys = async () => {
    if (!activeGeminiKey && !activeGroqKey && !activeGitHubKey) {
      setVerifyFeedback(
        isMy
          ? 'စစ်ဆေးရန် Gemini, Groq သို့မဟုတ် GitHub Models Token အရင်ထည့်သွင်းပါ။'
          : 'Enter a Gemini, Groq, or GitHub Models token first to verify.'
      );
      return;
    }

    setIsVerifying(true);
    setVerifyFeedback(null);
    resetAllRouterCooldowns(true);
    try {
      const resp = await fetch('/api/quota/verify-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          geminiApiKey: activeGeminiKey || undefined,
          geminiApiKeyPool: orderedGeminiKeys.length > 0 ? orderedGeminiKeys : undefined,
          groqApiKey: activeGroqKey || undefined,
          groqApiKeyPool: orderedGroqKeys.length > 0 ? orderedGroqKeys : undefined,
          githubApiKey: activeGitHubKey || undefined,
          githubApiKeyPool: orderedGitHubKeys.length > 0 ? orderedGitHubKeys : undefined,
          probeFreeTier: true,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as VerifyApiResponse;

      const summaryParts: string[] = [];

      const recordProviderPoolResults = (
        provider: 'gemini' | 'groq' | 'github',
        label: string,
        keys: string[],
        poolResults?: VerifiedKeyResult[],
        singleResult?: VerifiedKeyResult
      ) => {
        if (keys.length === 0) return;
        if (poolResults && poolResults.length > 0) {
          let freeEligibleCount = 0;
          let readyNowCount = 0;
          let blockedCount = 0;
          poolResults.forEach((res, idx) => {
            const k = keys[res.keyIndex ?? idx];
            if (!k) return;
            const mapped = mapVerifyStatus(res.status);
            if (mapped === 'ready') readyNowCount += 1;
            if (res.freeTierEligible === true) freeEligibleCount += 1;
            if (res.freeTierEligible === false || mapped === 'invalid_key') blockedCount += 1;
            recordLiveKeyVerification({
              provider,
              apiKey: k,
              status: mapped,
              errorSummary: mapped === 'ready' ? undefined : res.message,
              freeTierEligible: res.freeTierEligible,
              freeTierDetail: res.freeTierDetail || res.message,
              modelStatuses: res.modelStatuses,
              liveRateLimits: res.rateLimits,
            });
          });
          if (keys.length > 1) {
            const blockedSuffix =
              blockedCount > 0
                ? isMy
                  ? ` · ${blockedCount} ခု Free Tier မရ`
                  : ` · ${blockedCount} blocked`
                : '';
            summaryParts.push(
              isMy
                ? `${label}: Free Tier ${freeEligibleCount}/${keys.length} ခု (အခုသုံးနိုင် ${readyNowCount}${blockedSuffix})`
                : `${label}: Free Tier ${freeEligibleCount}/${keys.length} (Ready now: ${readyNowCount}${blockedSuffix})`
            );
          } else {
            const first = poolResults[0];
            summaryParts.push(
              `${label}: ${
                first.status === 'ready'
                  ? `✓ ${first.freeTierDetail || (isMy ? 'Free Tier အဆင်သင့်' : 'Free Tier Ready')}`
                  : first.freeTierDetail || first.message
              }`
            );
          }
        } else if (singleResult) {
          const mapped = mapVerifyStatus(singleResult.status);
          recordLiveKeyVerification({
            provider,
            apiKey: keys[0],
            status: mapped,
            errorSummary: mapped === 'ready' ? undefined : singleResult.message,
            freeTierEligible: singleResult.freeTierEligible,
            freeTierDetail: singleResult.freeTierDetail || singleResult.message,
            modelStatuses: singleResult.modelStatuses,
            liveRateLimits: singleResult.rateLimits,
          });
          summaryParts.push(
            `${label}: ${
              mapped === 'ready'
                ? `✓ ${singleResult.freeTierDetail || (isMy ? 'Free Tier အဆင်သင့်' : 'Free Tier Ready')}`
                : singleResult.freeTierDetail || singleResult.message
            }`
          );
        }
      };

      recordProviderPoolResults('gemini', 'Gemini', orderedGeminiKeys, data.geminiPool, data.gemini);
      recordProviderPoolResults('groq', 'Groq', orderedGroqKeys, data.groqPool, data.groq);
      recordProviderPoolResults(
        'github',
        'GitHub Models',
        orderedGitHubKeys,
        data.githubPool,
        data.github
      );

      setVerifyFeedback(
        summaryParts.length > 0
          ? summaryParts.join(' · ')
          : isMy
          ? 'စစ်ဆေးမှု ပြီးဆုံးပါပြီ။'
          : 'Verification complete.'
      );
      setTick((t) => t + 1);
    } catch (err) {
      setVerifyFeedback(
        isMy
          ? `စစ်ဆေးရာတွင် အခက်အခဲရှိသည်: ${err instanceof Error ? err.message : String(err)}`
          : `Verification failed: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setIsVerifying(false);
    }
  };

  const handleSaveGeminiTarget = () => {
    const cleaned = geminiTargetDraft.trim();
    if (!cleaned) {
      const next: UserQuotaTargets = { ...targets, geminiDailyRequests: undefined };
      setTargets(next);
      saveUserQuotaTargets(next);
      setShowGeminiTargetInput(false);
      return;
    }
    const parsed = Math.max(5, Math.round(Number(cleaned) || 0));
    const next: UserQuotaTargets = { ...targets, geminiDailyRequests: parsed };
    setTargets(next);
    setGeminiTargetDraft(String(parsed));
    saveUserQuotaTargets(next);
    setShowGeminiTargetInput(false);
  };

  const handleResetAll = () => {
    resetQuotaUsage();
    setVerifyFeedback(
      isMy ? 'ယနေ့ အသုံးပြုမှု မှတ်တမ်းအားလုံးကို 0 သို့ ပြန်စလိုက်ပါပြီ။' : 'Today’s local usage counters reset to 0.'
    );
    setTick((t) => t + 1);
  };

  const handleResetProviderCooldowns = (provider?: 'gemini' | 'groq' | 'github') => {
    clearKeyHealth(provider);
    resetAllRouterCooldowns(true, provider);
    const label =
      provider === 'gemini'
        ? 'Gemini'
        : provider === 'groq'
        ? 'Groq'
        : provider === 'github'
        ? 'GitHub Models'
        : isMy
        ? 'Key အားလုံး'
        : 'All Keys';
    setVerifyFeedback(
      isMy
        ? `${label} Cooldown နှင့် Health မှတ်တမ်းများကို Reset လုပ်ပြီးပါပြီ။`
        : `Reset cooldowns and health status for ${label}.`
    );
    setTick((t) => t + 1);
  };

  const groqHealthModels = useMemo(
    () => Array.from(new Set([...GROQ_STT_LOCKED_CHAIN, GROQ_TEXT_MODELS[0]])),
    []
  );

  const liveHealthSnapshots = useMemo(() => {
    void tick;
    const now = Date.now();
    return {
      gemini: getPoolHealthSnapshot('gemini', orderedGeminiKeys, GEMINI_QUALITY_TRANSLATE_MODELS, now),
      groq: getPoolHealthSnapshot('groq', orderedGroqKeys, groqHealthModels, now),
      github: getPoolHealthSnapshot('github', orderedGitHubKeys, GITHUB_VISION_MODELS, now),
    };
  }, [tick, orderedGeminiKeys, orderedGroqKeys, orderedGitHubKeys, groqHealthModels]);

  const renderLiveModelHealthBadge = (cell: KeyModelHealthSnapshot | undefined) => {
    if (!cell || cell.status === 'ready') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 whitespace-nowrap">
          <CheckCircle2 className="w-2.5 h-2.5 shrink-0" />
          <span>Ready</span>
        </span>
      );
    }
    if (cell.status === 'rpm_cooldown') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/40 font-mono-tabular whitespace-nowrap">
          <Clock className="w-2.5 h-2.5 shrink-0" />
          <span>
            {isMy
              ? `RPM Cooldown (${cell.remainingSec}s ကျန်)`
              : `RPM Cooldown (${cell.remainingSec}s)`}
          </span>
        </span>
      );
    }
    if (cell.status === 'rpd_exhausted') {
      const remLabel = formatRemainingDurationLabel(cell.remainingSec);
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-rose-500/15 text-rose-300 border border-rose-500/40 font-mono-tabular whitespace-nowrap">
          <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
          <span>{isMy ? `RPD ကုန်ပြီ (${remLabel} ကျန်)` : `RPD Exhausted (${remLabel})`}</span>
        </span>
      );
    }
    if (cell.status === 'busy_503') {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-orange-500/15 text-orange-300 border border-orange-500/40 font-mono-tabular whitespace-nowrap">
          <Clock className="w-2.5 h-2.5 shrink-0" />
          <span>
            {isMy ? `503 Busy (${cell.remainingSec}s ကျန်)` : `503 Busy (${cell.remainingSec}s)`}
          </span>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-red-950/75 text-red-300 border border-red-600/50 whitespace-nowrap">
        <XCircle className="w-2.5 h-2.5 shrink-0" />
        <span>Dead Key (401/403)</span>
      </span>
    );
  };

  const renderLiveProviderHealthTable = (opts: {
    provider: 'gemini' | 'groq' | 'github';
    title: string;
    accentClass: string;
    keys: string[];
    models: readonly string[];
    snapshot: PoolHealthSnapshot;
  }) => {
    if (opts.keys.length === 0) return null;
    return (
      <div
        key={opts.provider}
        className="bg-slate-900/70 border border-slate-800 rounded-lg p-2.5 space-y-2"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className={`text-[11px] font-bold uppercase tracking-wide ${opts.accentClass}`}>
              {opts.title}
            </span>
            <span className="text-[10px] font-mono-tabular text-slate-300">
              {opts.snapshot.readyKeys}/{opts.snapshot.totalKeys} Ready
            </span>
          </div>
          <button
            type="button"
            onClick={() => handleResetProviderCooldowns(opts.provider)}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors cursor-pointer font-myanmar"
          >
            <RotateCcw className="w-2.5 h-2.5" />
            <span>Reset Cooldowns</span>
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-[11px]">
            <thead>
              <tr className="border-b border-slate-800 text-[10px] text-slate-400">
                <th className="py-1 pr-2 font-medium">Key</th>
                {opts.models.map((m) => (
                  <th key={m} className="py-1 px-2 font-mono font-medium whitespace-nowrap">
                    {m}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {opts.keys.map((k, idx) => {
                const snap = opts.snapshot.keys[idx];
                return (
                  <tr key={k}>
                    <td className="py-1.5 pr-2 font-mono-tabular text-slate-300 whitespace-nowrap">
                      <span className="text-slate-500 mr-1">#{idx + 1}</span>
                      {maskKey(k)}
                    </td>
                    {opts.models.map((m) => (
                      <td key={m} className="py-1.5 px-2">
                        {renderLiveModelHealthBadge(snap?.models[m])}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  return (
    <div className="bg-slate-900/90 border border-slate-800 rounded-xl p-4 space-y-4">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-indigo-400 shrink-0">
            <Activity className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-slate-100 font-myanmar truncate">
              {isMy
                ? 'API အသုံးပြုမှု နှင့် Quota အခြေအနေ (အမှန်တိုင်းပြသမှု)'
                : 'Live API Usage & Quota Monitor (Real Telemetry)'}
            </h3>
            <p className="text-[11px] text-slate-400 font-myanmar">
              {isMy
                ? `ယနေ့ (${geminiStats.dateKey}) တကယ်သုံးပြီးသမျှ နှင့် Server မှ ပြန်ပေးသော အမှန်အချက်အလက်များသာ ပြသထားသည်`
                : `Showing verified today (${geminiStats.dateKey}) usage & real server rate-limit headers only — no fake estimates`}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={isVerifying}
            onClick={() => void handleVerifyKeys()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white transition-colors cursor-pointer font-myanmar"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isVerifying ? 'animate-spin' : ''}`} />
            <span>
              {isVerifying
                ? isMy
                  ? 'Free Tier စစ်နေသည်...'
                  : 'Probing Free Tier...'
                : isMy
                ? 'Key အားလုံး Free Tier စစ်မည်'
                : 'Verify Free Tier (All Keys)'}
            </span>
          </button>

          <button
            type="button"
            onClick={handleResetAll}
            title={isMy ? 'ယနေ့ စက်တွင်းမှတ်တမ်း Reset လုပ်ရန်' : 'Reset today’s usage counters'}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors cursor-pointer font-myanmar"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset</span>
          </button>
        </div>
      </div>

      {/* Live Verification Feedback Banner */}
      {verifyFeedback && (
        <div className="px-3 py-2 rounded-lg bg-slate-950 border border-indigo-500/30 text-xs text-slate-200 flex items-center justify-between gap-2 font-myanmar">
          <span>{verifyFeedback}</span>
          <button
            type="button"
            onClick={() => setVerifyFeedback(null)}
            className="text-slate-400 hover:text-slate-200 text-[11px] cursor-pointer shrink-0"
          >
            ✕
          </button>
        </div>
      )}

      {/* Live Key × Model Pool Health Dashboard (1s Live Countdown) */}
      {(orderedGeminiKeys.length > 0 ||
        orderedGroqKeys.length > 0 ||
        orderedGitHubKeys.length > 0) && (
        <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
              <span className="text-xs font-semibold text-slate-100 font-myanmar">
                {isMy
                  ? 'Live Key × Model Pool အခြေအနေ (အချိန်နှင့်တပြေးညီ)'
                  : 'Live Key × Model Pool Status'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => handleResetProviderCooldowns()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors cursor-pointer font-myanmar"
            >
              <RotateCcw className="w-3 h-3" />
              <span>{isMy ? 'Reset Cooldowns (All)' : 'Reset Cooldowns (All)'}</span>
            </button>
          </div>

          <div className="space-y-2">
            {renderLiveProviderHealthTable({
              provider: 'gemini',
              title: 'Gemini',
              accentClass: 'text-indigo-300',
              keys: orderedGeminiKeys,
              models: GEMINI_QUALITY_TRANSLATE_MODELS,
              snapshot: liveHealthSnapshots.gemini,
            })}
            {renderLiveProviderHealthTable({
              provider: 'groq',
              title: 'Groq',
              accentClass: 'text-amber-300',
              keys: orderedGroqKeys,
              models: groqHealthModels,
              snapshot: liveHealthSnapshots.groq,
            })}
            {renderLiveProviderHealthTable({
              provider: 'github',
              title: 'GitHub Models',
              accentClass: 'text-cyan-300',
              keys: orderedGitHubKeys,
              models: GITHUB_VISION_MODELS,
              snapshot: liveHealthSnapshots.github,
            })}
          </div>
        </div>
      )}

      {/* Two Clean Provider Cards */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        {/* ================= CARD 1: GEMINI API ================= */}
        <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-4 flex flex-col justify-between space-y-3.5">
          <div className="space-y-3">
            {/* Gemini Top Row */}
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-0.5 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-bold text-indigo-300 uppercase tracking-wide">
                    Gemini API
                  </span>
                  <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/30 font-myanmar">
                    {isMy ? 'အဓိက · Audio + ဘာသာပြန်' : 'Primary · Audio + Translate'}
                  </span>
                </div>
                <div className="text-[11px] text-slate-400 font-mono-tabular truncate">
                  {activeGeminiKey ? `Key: ${maskKey(activeGeminiKey)}` : isMy ? 'Key မထည့်ရသေးပါ' : 'No key configured'}
                  {' · '}
                  <span className="text-slate-300">{geminiStats.lastModelUsed || geminiModel}</span>
                </div>
              </div>
              {renderStatusBadge(geminiStats.status, geminiCooldownSec, isMy, Boolean(activeGeminiKey))}
            </div>

            {/* 3 Clear Real Stat Tiles */}
            <div className="grid grid-cols-3 gap-2">
              {/* Tile 1: Today Requests */}
              <div className="bg-slate-900 border border-slate-800 rounded-lg p-2.5">
                <div className="text-[11px] text-slate-400 font-myanmar">
                  {isMy ? 'ယနေ့ Request' : 'Today Calls'}
                </div>
                <div className="text-lg font-bold text-slate-100 font-mono-tabular mt-0.5">
                  {geminiStats.dailyRequests}
                </div>
                <div className="text-[10px] text-slate-400 font-myanmar truncate">
                  {isMy
                    ? `အသံ ${geminiStats.sttRequests} · ပြန် ${geminiStats.translateRequests}`
                    : `STT ${geminiStats.sttRequests} · Tr ${geminiStats.translateRequests}`}
                </div>
              </div>

              {/* Tile 2: Real Google Token Usage */}
              <div className="bg-slate-900 border border-slate-800 rounded-lg p-2.5">
                <div className="text-[11px] text-slate-400 font-myanmar">
                  {isMy ? 'သုံးပြီး Token' : 'Tokens Used'}
                </div>
                <div className="text-lg font-bold text-indigo-300 font-mono-tabular mt-0.5">
                  {formatCompact(
                    geminiStats.hasExactTokens
                      ? geminiStats.exactTotalTokens
                      : geminiStats.dailyEstimatedTokens
                  )}
                </div>
                <div className="text-[10px] text-slate-400 font-myanmar truncate">
                  {geminiStats.hasExactTokens
                    ? isMy
                      ? `Google အမှန် (ဝင် ${formatCompact(geminiStats.exactInputTokens)})`
                      : `Exact (In ${formatCompact(geminiStats.exactInputTokens)})`
                    : isMy
                    ? 'ယနေ့ မသုံးရသေး'
                    : 'No calls yet'}
                </div>
              </div>

              {/* Tile 3: Live 1-Min RPM */}
              <div className="bg-slate-900 border border-slate-800 rounded-lg p-2.5">
                <div className="text-[11px] text-slate-400 font-myanmar">
                  {isMy ? '၁ မိနစ်နှုန်း (RPM)' : 'Live 1m RPM'}
                </div>
                <div className="text-lg font-bold text-slate-100 font-mono-tabular mt-0.5">
                  {geminiRpm}
                  <span className="text-xs font-normal text-slate-400">/m</span>
                </div>
                <div className="text-[10px] font-myanmar truncate">
                  {geminiStats.rateLimitHits > 0 ? (
                    <span className="text-rose-400 font-semibold">
                      {isMy ? `429 ထိ: ${geminiStats.rateLimitHits} ကြိမ်` : `429 hits: ${geminiStats.rateLimitHits}`}
                    </span>
                  ) : (
                    <span className="text-emerald-400">
                      {isMy ? '429 မထိသေး' : '0 rate limits'}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Optional User-Defined Daily Target Progress Bar (Consistent USED % only!) */}
            {geminiTargetLimit && geminiUsedPct !== null && (
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between text-[11px] font-myanmar">
                  <span className="text-slate-300">
                    {isMy ? 'မိမိသတ်မှတ် နေ့စဉ် Limit (သုံးပြီး %)' : 'Personal Daily Cap (Used %)'}
                  </span>
                  <span className={`font-mono-tabular font-semibold ${getUsedPctTextClass(geminiUsedPct)}`}>
                    {geminiStats.dailyRequests} / {geminiTargetLimit} ({geminiUsedPct}%)
                  </span>
                </div>
                <progress
                  value={geminiUsedPct}
                  max={100}
                  className={`w-full h-2 rounded-full overflow-hidden appearance-none bg-slate-800 [&::-webkit-progress-bar]:bg-slate-800 [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:transition-all ${getUsedProgressBarClass(
                    geminiUsedPct
                  )}`}
                />
                <div className="text-[10px] text-slate-400 font-myanmar">
                  {isMy
                    ? `သတ်မှတ်ချက်ထဲမှ ကျန်ရှိ: ${Math.max(0, geminiTargetLimit - geminiStats.dailyRequests)} ကြိမ်`
                    : `Remaining under personal cap: ${Math.max(0, geminiTargetLimit - geminiStats.dailyRequests)} req`}
                </div>
              </div>
            )}

            {/* Honest Google Quota Explanation + Direct Link to Google AI Studio */}
            <div className="bg-slate-900/70 border border-slate-800/90 rounded-lg p-2.5 space-y-2">
              <div className="flex items-start gap-2 text-[11px] text-slate-300 font-myanmar leading-relaxed">
                <Info className="w-3.5 h-3.5 text-indigo-400 shrink-0 mt-0.5" />
                <span>
                  {isMy
                    ? 'Google Gemini API သည် နေ့စဉ်လက်ကျန် Limit ကို Server Header မှ ပြန်မပေးပါ။ ထို့ကြောင့် ခန့်မှန်းအမှားမပြဘဲ တကယ်သုံးပြီးသမျှ (Request နှင့် Google Token အမှန်) ကိုသာ ပြသထားပါသည်။'
                    : 'Google Gemini API never returns remaining account quota in headers. We only show exact usage & Google token counts instead of fake percentages.'}
                </span>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                <a
                  href="https://aistudio.google.com/rate-limit"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-indigo-300 hover:text-indigo-200 underline underline-offset-2 font-myanmar"
                >
                  <span>{isMy ? 'Google AI Studio တွင် တကယ့် Quota စစ်ရန်' : 'Check Official Quota in Google AI Studio'}</span>
                  <ExternalLink className="w-3 h-3" />
                </a>

                <button
                  type="button"
                  onClick={() => setShowGeminiTargetInput((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer font-myanmar"
                >
                  <SlidersHorizontal className="w-3 h-3" />
                  <span>
                    {geminiTargetLimit
                      ? isMy
                        ? `Limit ပြင် (${geminiTargetLimit})`
                        : `Edit Cap (${geminiTargetLimit})`
                      : isMy
                      ? 'မိမိ Limit မှတ်ထားရန်'
                      : 'Set Personal Cap'}
                  </span>
                </button>
              </div>

              {showGeminiTargetInput && (
                <div className="flex items-center gap-2 pt-1.5 border-t border-slate-800">
                  <input
                    type="number"
                    min={5}
                    placeholder={isMy ? 'ဥပမာ 250 (ဖျက်ရန် အလွတ်ထား)' : 'e.g. 250 (blank to clear)'}
                    value={geminiTargetDraft}
                    onChange={(e) => setGeminiTargetDraft(e.target.value)}
                    className="flex-1 bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1 text-xs text-slate-100 font-mono-tabular focus:outline-none focus:border-indigo-500"
                  />
                  <button
                    type="button"
                    onClick={handleSaveGeminiTarget}
                    className="px-2.5 py-1 rounded-md text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white cursor-pointer font-myanmar"
                  >
                    {isMy ? 'သိမ်းမည်' : 'Save'}
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Multi-Key Pool & Free-Tier Eligibility List for Gemini */}
          {orderedGeminiKeys.length > 0 && (
            <div className="pt-2.5 border-t border-slate-800/80 space-y-1.5">
              <div className="text-[11px] font-semibold text-slate-400 font-myanmar flex items-center justify-between gap-1.5">
                <span className="inline-flex items-center gap-1.5">
                  <KeyRound className="w-3 h-3 text-indigo-400" />
                  <span>
                    {isMy
                      ? `Gemini Key Pool (${orderedGeminiKeys.length} ခု — Free Tier စစ်ဆေးမှု)`
                      : `Gemini Key Pool (${orderedGeminiKeys.length} — Free Tier Status)`}
                  </span>
                </span>
                <span className="text-[10px] text-emerald-300/90 font-mono-tabular">
                  {orderedGeminiKeys.filter((k) => getKeyQuotaStats('gemini', k).freeTierEligible === true).length}/
                  {orderedGeminiKeys.length} Free ✓
                </span>
              </div>
              <div className="space-y-1.5">
                {orderedGeminiKeys.map((k, idx) => {
                  const st = getKeyQuotaStats('gemini', k);
                  const isActive = idx === 0;
                  const isBlocked = st.freeTierEligible === false || st.status === 'invalid_key';
                  return (
                    <div
                      key={k}
                      className={`px-2.5 py-2 rounded-lg text-[11px] border space-y-1 ${
                        isBlocked
                          ? 'bg-rose-950/30 border-rose-500/40 text-rose-100'
                          : isActive
                          ? 'bg-indigo-500/10 border-indigo-500/35 text-slate-100'
                          : 'bg-slate-900/60 border-slate-800 text-slate-300'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0 font-mono-tabular">
                          <span className="text-[10px] font-bold text-slate-400 shrink-0">
                            #{idx + 1}
                          </span>
                          <span className="truncate">{maskKey(k)}</span>
                          <span className="text-[10px] text-slate-400 shrink-0">
                            {st.dailyRequests} req
                            {st.hasExactTokens ? ` · ${formatCompact(st.exactTotalTokens)} tok` : ''}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {renderPerKeyFreeTierBadge(st, isMy)}
                          {isActive ? (
                            <span className="text-[10px] font-semibold text-indigo-300 font-myanmar">
                              {isMy ? 'အဓိက' : 'Primary'}
                            </span>
                          ) : (
                            onSelectGeminiKey && (
                              <button
                                type="button"
                                onClick={() => onSelectGeminiKey(k)}
                                className="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-indigo-600 text-slate-200 text-[10px] font-medium transition-colors cursor-pointer font-myanmar"
                              >
                                {isMy ? 'ပြောင်း' : 'Use'}
                              </button>
                            )
                          )}
                        </div>
                      </div>
                      {(st.freeTierDetail || st.lastErrorSummary) && (
                        <div
                          className={`text-[10px] font-myanmar leading-snug ${
                            isBlocked
                              ? 'text-rose-300'
                              : st.status === 'cooldown_429'
                              ? 'text-amber-300'
                              : 'text-slate-400'
                          }`}
                        >
                          {st.freeTierDetail || st.lastErrorSummary}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* ================= CARD 2: GROQ API (WHISPER + FREE TEXT) ================= */}
        <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-4 flex flex-col justify-between space-y-3.5">
          <div className="space-y-3">
            {/* Groq Top Row */}
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-0.5 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-bold text-amber-300 uppercase tracking-wide">
                    Groq API
                  </span>
                  <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30 font-myanmar">
                    {isMy ? 'Whisper + Free Text Pool' : 'Whisper + Free Text'}
                  </span>
                  {hasGroqLiveHeaders && (
                    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">
                      ✓ Groq Live Header
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-slate-400 font-mono-tabular truncate">
                  {activeGroqKey ? `Key: ${maskKey(activeGroqKey)}` : isMy ? 'Key မထည့်ရသေးပါ' : 'No key configured'}
                  {' · '}
                  <span className="text-slate-300">{groqStats.lastModelUsed || whisperModel}</span>
                </div>
              </div>
              {renderStatusBadge(groqStats.status, groqCooldownSec, isMy, Boolean(activeGroqKey))}
            </div>

            {/* Groq Progress Bar 1: Daily Requests (USED %) */}
            <div className="bg-slate-900 border border-slate-800 rounded-lg p-3 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                <span className="text-slate-200 font-medium font-myanmar">
                  {isMy ? 'နေ့စဉ် Request သုံးစွဲမှု (Used %)' : 'Daily Requests Used (%)'}
                </span>
                <span className={`font-mono-tabular font-bold ${getUsedPctTextClass(groqReqUsedPct)}`}>
                  {groqReqUsedPct}% {isMy ? 'သုံးပြီး' : 'used'}
                </span>
              </div>

              <progress
                value={groqReqUsedPct}
                max={100}
                className={`w-full h-2.5 rounded-full overflow-hidden appearance-none bg-slate-800 [&::-webkit-progress-bar]:bg-slate-800 [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:transition-all ${getUsedProgressBarClass(
                  groqReqUsedPct
                )}`}
              />

              <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-slate-400 font-myanmar">
                <span className="font-mono-tabular text-slate-300">
                  {isMy
                    ? `သုံးပြီး ${groqLiveReq.used.toLocaleString()} / ${groqLiveReq.limit.toLocaleString()} · ကျန် ${groqLiveReq.remaining.toLocaleString()}`
                    : `Used ${groqLiveReq.used.toLocaleString()} / ${groqLiveReq.limit.toLocaleString()} · Left ${groqLiveReq.remaining.toLocaleString()}`}
                </span>
                <span className="text-[10px] text-slate-400">
                  {groqLiveReq.isServerLive
                    ? groqLiveReq.reset
                      ? `Reset: ${groqLiveReq.reset}`
                      : isMy
                      ? 'Groq Server အမှန်'
                      : 'Groq Server Live'
                    : isMy
                    ? 'Free Tier Limit: 2,000/day'
                    : 'Free Tier Ref: 2,000/day'}
                </span>
              </div>
            </div>

            {/* Groq Progress Bar 2: Daily Audio Minutes (USED %) */}
            <div className="bg-slate-900 border border-slate-800 rounded-lg p-3 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                <span className="text-slate-200 font-medium font-myanmar">
                  {isMy ? 'နေ့စဉ် အသံကြာချိန် သုံးစွဲမှု (Used %)' : 'Daily Audio Duration Used (%)'}
                </span>
                <span className={`font-mono-tabular font-bold ${getUsedPctTextClass(groqAudioUsedPct)}`}>
                  {groqAudioUsedPct}% {isMy ? 'သုံးပြီး' : 'used'}
                </span>
              </div>

              <progress
                value={groqAudioUsedPct}
                max={100}
                className={`w-full h-2.5 rounded-full overflow-hidden appearance-none bg-slate-800 [&::-webkit-progress-bar]:bg-slate-800 [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:transition-all ${getUsedProgressBarClass(
                  groqAudioUsedPct
                )}`}
              />

              <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-slate-400 font-myanmar">
                <span className="font-mono-tabular text-slate-300">
                  {isMy
                    ? `သုံးပြီး ${formatMinutes(groqLiveAudio.usedSec)} / ${formatMinutes(
                        groqLiveAudio.limitSec
                      )} မိနစ် · ကျန် ${formatMinutes(groqLiveAudio.remainingSec)} မိနစ်`
                    : `Used ${formatMinutes(groqLiveAudio.usedSec)} / ${formatMinutes(
                        groqLiveAudio.limitSec
                      )} min · Left ${formatMinutes(groqLiveAudio.remainingSec)} min`}
                </span>
                <span className="text-[10px] text-slate-400">
                  {groqLiveAudio.isServerLive
                    ? groqLiveAudio.reset
                      ? `Reset: ${groqLiveAudio.reset}`
                      : isMy
                      ? 'Groq Server အမှန်'
                      : 'Groq Server Live'
                    : isMy
                    ? `တစ်နာရီ Limit: ${OFFICIAL_GROQ_WHISPER_FREE_LIMITS.hourlyAudioMinutes} မိနစ်`
                    : `Hourly Cap: ${OFFICIAL_GROQ_WHISPER_FREE_LIMITS.hourlyAudioMinutes} min/hr`}
                </span>
              </div>
            </div>

            {/* Groq Live Text Token Limit (when Groq Chat/Glossary/Fallback headers are received) */}
            {groqLiveTokens && (
              <div className="bg-slate-900 border border-slate-800 rounded-lg px-3 py-2 flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                <span className="text-slate-300 font-medium font-myanmar">
                  {isMy ? 'Groq Text Token Limit (Live)' : 'Groq Text Tokens (Live)'}
                </span>
                <span className="font-mono-tabular text-amber-300 font-semibold">
                  {formatCompact(groqLiveTokens.remaining)} / {formatCompact(groqLiveTokens.limit)}{' '}
                  {isMy ? 'ကျန်' : 'left'}
                  {groqLiveTokens.reset ? ` · ${groqLiveTokens.reset}` : ''}
                </span>
              </div>
            )}

            {/* Compact Live RPM + Last Sync Strip */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-slate-900/60 border border-slate-800/80 text-[11px] text-slate-400 font-myanmar">
              <div className="flex items-center gap-3 font-mono-tabular">
                <span>
                  RPM: <strong className="text-slate-200">{groqRpm}</strong> / {OFFICIAL_GROQ_WHISPER_FREE_LIMITS.rpm}
                </span>
                {(groqStats.exactTotalTokens > 0 || groqStats.dailyEstimatedTokens > 0) && (
                  <span>
                    Tok:{' '}
                    <strong className="text-amber-300">
                      {formatCompact(
                        groqStats.hasExactTokens
                          ? groqStats.exactTotalTokens
                          : groqStats.dailyEstimatedTokens
                      )}
                    </strong>
                  </span>
                )}
                {groqStats.rateLimitHits > 0 && (
                  <span className="inline-flex items-center gap-1 text-rose-400 font-semibold">
                    <AlertTriangle className="w-3 h-3" />
                    <span>429: {groqStats.rateLimitHits}</span>
                  </span>
                )}
              </div>
              <span className="text-[10px] text-slate-400">
                {groqStats.liveRateLimits?.fetchedAt
                  ? isMy
                    ? `Server Header စစ်ပြီး: ${formatShortTime(groqStats.liveRateLimits.fetchedAt)}`
                    : `Synced: ${formatShortTime(groqStats.liveRateLimits.fetchedAt)}`
                  : isMy
                  ? 'Whisper/Text သုံးသည့်အခါ Server Header အမှန် အလိုအလျောက်ဖတ်မည်'
                  : 'Live headers sync automatically on Groq calls'}
              </span>
            </div>
          </div>

          {/* Multi-Key Pool for Groq */}
          {orderedGroqKeys.length > 0 && (
            <div className="pt-2.5 border-t border-slate-800/80 space-y-1.5">
              <div className="text-[11px] font-semibold text-slate-400 font-myanmar flex items-center justify-between gap-1.5">
                <span className="inline-flex items-center gap-1.5">
                  <KeyRound className="w-3 h-3 text-amber-400" />
                  <span>
                    {isMy
                      ? `Groq Key Pool (${orderedGroqKeys.length} ခု)`
                      : `Groq Key Pool (${orderedGroqKeys.length})`}
                  </span>
                </span>
              </div>
              <div className="space-y-1.5">
                {orderedGroqKeys.map((k, idx) => {
                  const st = getKeyQuotaStats('groq', k);
                  const isActive = idx === 0;
                  const isBlocked = st.freeTierEligible === false || st.status === 'invalid_key';
                  return (
                    <div
                      key={k}
                      className={`px-2.5 py-2 rounded-lg text-[11px] border space-y-1 ${
                        isBlocked
                          ? 'bg-rose-950/30 border-rose-500/40 text-rose-100'
                          : isActive
                          ? 'bg-amber-500/10 border-amber-500/35 text-slate-100'
                          : 'bg-slate-900/60 border-slate-800 text-slate-300'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0 font-mono-tabular">
                          <span className="text-[10px] font-bold text-slate-400 shrink-0">
                            #{idx + 1}
                          </span>
                          <span className="truncate">{maskKey(k)}</span>
                          <span className="text-[10px] text-slate-400 shrink-0">
                            {st.dailyRequests} req · {formatMinutes(st.dailyAudioSeconds)}m
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {renderPerKeyFreeTierBadge(st, isMy)}
                          {!isActive && onSelectGroqKey && (
                            <button
                              type="button"
                              onClick={() => onSelectGroqKey(k)}
                              className="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-amber-600 text-slate-200 text-[10px] font-medium transition-colors cursor-pointer font-myanmar"
                            >
                              {isMy ? 'ပြောင်း' : 'Use'}
                            </button>
                          )}
                        </div>
                      </div>
                      {(st.freeTierDetail || st.lastErrorSummary) && (
                        <div className="text-[10px] text-slate-400 font-myanmar leading-snug">
                          {st.freeTierDetail || st.lastErrorSummary}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* ================= CARD 3: GITHUB MODELS POOL ================= */}
        <div className="xl:col-span-2 bg-slate-950/80 border border-slate-800 rounded-xl p-4 flex flex-col justify-between space-y-3.5">
          <div className="space-y-3">
            {/* GitHub Models Top Row */}
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-0.5 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-bold text-cyan-300 uppercase tracking-wide">
                    GitHub Models Pool
                  </span>
                  <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 font-myanmar">
                    {isMy ? 'Stage 2B · 1-Pass Vision OCR (200 RPD/Token)' : 'Stage 2B · Vision OCR (200 RPD/Token)'}
                  </span>
                  {orderedGitHubKeys.length > 0 && (
                    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-800 text-slate-200 border border-slate-700 font-mono-tabular">
                      {orderedGitHubKeys.length} {orderedGitHubKeys.length === 1 ? 'Token' : 'Tokens'}
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-slate-400 font-mono-tabular truncate">
                  {activeGitHubKey
                    ? `Token: ${maskKey(activeGitHubKey)}`
                    : isMy
                    ? 'GitHub Token မထည့်ရသေးပါ (Vision OCR အတွက် လိုအပ်သည်)'
                    : 'No GitHub token configured (Required for Vision OCR)'}
                  {' · '}
                  <span className="text-slate-300">
                    {githubStats.lastModelUsed || 'openai/gpt-4.1-mini'}
                  </span>
                </div>
              </div>
              {renderStatusBadge(
                githubStats.status,
                githubCooldownSec,
                isMy,
                Boolean(activeGitHubKey)
              )}
            </div>

            {/* 3 Clear Real Stat Tiles */}
            <div className="grid grid-cols-3 gap-2">
              <div className="bg-slate-900 border border-slate-800 rounded-lg p-2.5">
                <div className="text-[11px] text-slate-400 font-myanmar">
                  {isMy ? 'ယနေ့ Request' : 'Today Calls'}
                </div>
                <div className="text-lg font-bold text-slate-100 font-mono-tabular mt-0.5">
                  {githubStats.dailyRequests}
                </div>
                <div className="text-[10px] text-slate-400 font-myanmar truncate">
                  {isMy
                    ? `Vision/Text ${githubStats.otherRequests} · ပြန် ${githubStats.translateRequests}`
                    : `Vision/Text ${githubStats.otherRequests} · Tr ${githubStats.translateRequests}`}
                </div>
              </div>

              <div className="bg-slate-900 border border-slate-800 rounded-lg p-2.5">
                <div className="text-[11px] text-slate-400 font-myanmar">
                  {isMy ? 'သုံးပြီး Token' : 'Tokens Used'}
                </div>
                <div className="text-lg font-bold text-cyan-300 font-mono-tabular mt-0.5">
                  {formatCompact(
                    githubStats.hasExactTokens
                      ? githubStats.exactTotalTokens
                      : githubStats.dailyEstimatedTokens
                  )}
                </div>
                <div className="text-[10px] text-slate-400 font-myanmar truncate">
                  {githubStats.hasExactTokens
                    ? isMy
                      ? `အမှန် (ဝင် ${formatCompact(githubStats.exactInputTokens)})`
                      : `Exact (In ${formatCompact(githubStats.exactInputTokens)})`
                    : isMy
                    ? 'ယနေ့ မသုံးရသေး'
                    : 'No calls yet'}
                </div>
              </div>

              <div className="bg-slate-900 border border-slate-800 rounded-lg p-2.5">
                <div className="text-[11px] text-slate-400 font-myanmar">
                  {isMy ? '၁ မိနစ်နှုန်း (RPM)' : 'Live 1m RPM'}
                </div>
                <div className="text-lg font-bold text-slate-100 font-mono-tabular mt-0.5">
                  {githubRpm}
                  <span className="text-xs font-normal text-slate-400">/m</span>
                </div>
                <div className="text-[10px] font-myanmar truncate">
                  {githubStats.rateLimitHits > 0 ? (
                    <span className="text-rose-400 font-semibold">
                      {isMy
                        ? `429 ထိ: ${githubStats.rateLimitHits} ကြိမ်`
                        : `429 hits: ${githubStats.rateLimitHits}`}
                    </span>
                  ) : (
                    <span className="text-emerald-400">
                      {isMy ? '429 မထိသေး' : '0 rate limits'}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Locked 2-Model Chain Info + GitHub Token Link */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 rounded-lg bg-slate-900/60 border border-slate-800/80 text-[11px] text-slate-400">
              <span className="font-mono-tabular text-[10px] text-cyan-200/85 truncate">
                openai/gpt-4.1-mini (150 RPD) → openai/gpt-4.1 (50 RPD) · Models: Read-only
              </span>
              <a
                href="https://github.com/settings/personal-access-tokens/new"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-cyan-300 hover:text-cyan-200 underline underline-offset-2 font-myanmar shrink-0"
              >
                <span>{isMy ? 'GitHub Token ဖန်တီးရန်' : 'Create GitHub Token'}</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          </div>

          {/* Multi-Token Pool for GitHub Models */}
          {orderedGitHubKeys.length > 0 && (
            <div className="pt-2.5 border-t border-slate-800/80 space-y-1.5">
              <div className="text-[11px] font-semibold text-slate-400 font-myanmar flex items-center justify-between gap-1.5">
                <span className="inline-flex items-center gap-1.5">
                  <KeyRound className="w-3 h-3 text-cyan-400" />
                  <span>
                    {isMy
                      ? `GitHub Token Pool (${orderedGitHubKeys.length} ခု)`
                      : `GitHub Token Pool (${orderedGitHubKeys.length})`}
                  </span>
                </span>
              </div>
              <div className="space-y-1.5">
                {orderedGitHubKeys.map((k, idx) => {
                  const st = getKeyQuotaStats('github', k);
                  const isActive = idx === 0;
                  const isBlocked = st.freeTierEligible === false || st.status === 'invalid_key';
                  return (
                    <div
                      key={k}
                      className={`px-2.5 py-2 rounded-lg text-[11px] border space-y-1 ${
                        isBlocked
                          ? 'bg-rose-950/30 border-rose-500/40 text-rose-100'
                          : isActive
                          ? 'bg-cyan-500/10 border-cyan-500/35 text-slate-100'
                          : 'bg-slate-900/60 border-slate-800 text-slate-300'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0 font-mono-tabular">
                          <span className="text-[10px] font-bold text-slate-400 shrink-0">
                            #{idx + 1}
                          </span>
                          <span className="truncate">{maskKey(k)}</span>
                          <span className="text-[10px] text-slate-400 shrink-0">
                            {st.dailyRequests} req
                            {st.hasExactTokens ? ` · ${formatCompact(st.exactTotalTokens)} tok` : ''}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {renderPerKeyFreeTierBadge(st, isMy)}
                          {!isActive && onSelectGitHubKey && (
                            <button
                              type="button"
                              onClick={() => onSelectGitHubKey(k)}
                              className="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-cyan-600 text-slate-200 text-[10px] font-medium transition-colors cursor-pointer font-myanmar"
                            >
                              {isMy ? 'ပြောင်း' : 'Use'}
                            </button>
                          )}
                        </div>
                      </div>
                      {(st.freeTierDetail || st.lastErrorSummary) && (
                        <div className="text-[10px] text-slate-400 font-myanmar leading-snug">
                          {st.freeTierDetail || st.lastErrorSummary}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
