import {
  GEMINI_QUALITY_TRANSLATE_MODELS,
  GEMINI_VISION_OCR_MODELS,
  GROQ_VISION_OCR_MODELS,
  loadGeminiKeysOrdered,
  loadGroqKeysOrdered,
} from '../services/aiTaskRouter';
import { GROQ_STT_LOCKED_CHAIN } from '../services/groqService';
import {
  formatRemainingDurationLabel,
  getPoolHealthSnapshot,
} from './keyHealthStore';
import type { QuotaProvider } from './quotaTracker';

export type PipelineStopCategory =
  | 'gemini_quota_exhausted'
  | 'groq_quota_exhausted'
  | 'missing_or_invalid_gemini_key'
  | 'missing_or_invalid_groq_key'
  | 'paused_by_user'
  | 'paused_rate_limit_checkpoint'
  | 'url_fetch_blocked'
  | 'empty_speech_or_media_error'
  | 'network_or_server_timeout'
  | 'general_error';

export interface PipelineStopDiagnosis {
  category: PipelineStopCategory;
  severity: 'error' | 'warning' | 'info';
  badgeMy: string;
  badgeEn: string;
  stageLabelMy: string;
  stageLabelEn: string;
  titleMy: string;
  titleEn: string;
  reasonMy: string;
  reasonEn: string;
  solutionMy: string;
  solutionEn: string;
  needsKeyAction: 'gemini' | 'groq' | null;
  canResumeDirectly: boolean;
  rawError: string;
}

function diagnoseProviderPoolState(
  provider: QuotaProvider,
  providerLabel: string,
  stageLabelMy: string,
  stageLabelEn: string,
  rawMsg: string,
  modelsOverride?: readonly string[]
): PipelineStopDiagnosis | null {
  const keys =
    provider === 'gemini' ? loadGeminiKeysOrdered() : loadGroqKeysOrdered();
  if (keys.length === 0) return null;

  const models =
    modelsOverride && modelsOverride.length > 0
      ? modelsOverride
      : provider === 'gemini'
      ? GEMINI_QUALITY_TRANSLATE_MODELS
      : GROQ_STT_LOCKED_CHAIN;
  const snap = getPoolHealthSnapshot(provider, keys, models);
  if (snap.readyKeys > 0) return null;

  const needsKeyAction: 'gemini' | 'groq' | null =
    provider === 'groq' ? 'groq' : provider === 'gemini' ? 'gemini' : null;

  if (
    snap.deadKeys > 0 &&
    snap.coolingKeys === 0 &&
    snap.busyKeys === 0 &&
    snap.rpdExhaustedKeys === 0
  ) {
    return {
      category:
        provider === 'groq'
          ? 'missing_or_invalid_groq_key'
          : 'missing_or_invalid_gemini_key',
      severity: 'error',
      badgeMy: `${providerLabel} Key မှားယွင်း/ပိတ်ခံရသည် (401/403)`,
      badgeEn: `${providerLabel} Key Invalid / Blocked (401/403)`,
      stageLabelMy,
      stageLabelEn,
      titleMy:
        'API Key မှားယွင်း/ပိတ်ခံထားရပါသည် (401/403) — Keys Modal တွင် ပြန်စစ်ပါ',
      titleEn: `${providerLabel} API Key Invalid or Blocked (401/403)`,
      reasonMy: `${providerLabel} Pool ရှိ Key (${snap.totalKeys} ခု) အားလုံး 401/403 Auth Error ဖြင့် ပယ်ချခံထားရပါသည်။`,
      reasonEn: `All ${snap.totalKeys} configured ${providerLabel} key(s) failed authentication (401/403).`,
      solutionMy:
        'API Keys Modal ကိုဖွင့်၍ Key မှန်ကန်မှု နှင့် Permission ကို ပြန်လည်စစ်ဆေးပြီး Key အသစ်ထည့်ပါ။',
      solutionEn:
        'Open the API Keys Modal to verify or replace the invalid/blocked keys.',
      needsKeyAction,
      canResumeDirectly: true,
      rawError: rawMsg,
    };
  }

  if (snap.coolingKeys > 0 || snap.busyKeys > 0) {
    const waitSec = Math.max(1, snap.soonestTransientWaitSec || 60);
    const isBusyOnly = snap.coolingKeys === 0 && snap.busyKeys > 0;
    return {
      category: 'paused_rate_limit_checkpoint',
      severity: 'warning',
      badgeMy: isBusyOnly
        ? `Server 503 Busy (${waitSec}s ကျန်)`
        : `1-min RPM Cooldown (${waitSec}s ကျန်)`,
      badgeEn: isBusyOnly
        ? `Server Busy 503 (${waitSec}s left)`
        : `1-min RPM Limit (${waitSec}s left)`,
      stageLabelMy,
      stageLabelEn,
      titleMy: isBusyOnly
        ? `AI Server ခေတ္တ Busy ဖြစ်နေပါသည် (503/504) — ခန့်မှန်း ${waitSec} စက္ကန့်စောင့်ပြီး Resume ပြန်နှိပ်ပါ`
        : `Key အားလုံး 1-min RPM limit ထိနေပါသည် — ခန့်မှန်း ${waitSec} စက္ကန့်စောင့်ပြီး Resume ပြန်နှိပ်ပါ`,
      titleEn: isBusyOnly
        ? `${providerLabel} Server Temporarily Busy — Wait ~${waitSec}s and Resume`
        : `All ${providerLabel} Keys Hit 1-min RPM Limit — Wait ~${waitSec}s and Resume`,
      reasonMy: `${providerLabel} Pool ရှိ Key များသည် တစ်နေကုန် RPD ကုန်ခြင်းမဟုတ်ဘဲ ယာယီ 1-မိနစ်နှုန်း (RPM / Server Busy) ကန့်သတ်ချက် ထိနေခြင်းသာ ဖြစ်ပါသည်။`,
      reasonEn: `${providerLabel} keys are only in temporary RPM/busy cooldown (not daily RPD exhaustion).`,
      solutionMy: `ခန့်မှန်း ${waitSec} စက္ကန့်ခန့် စောင့်ဆိုင်းပြီး "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန် (Resume)" ကို နှိပ်ပါ (ပြီးစီးသလောက် Checkpoint သိမ်းထားပြီး ဖြစ်ပါသည်)။`,
      solutionEn: `Wait ~${waitSec} seconds and click Resume to continue from the saved checkpoint.`,
      needsKeyAction,
      canResumeDirectly: true,
      rawError: rawMsg,
    };
  }

  if (snap.rpdExhaustedKeys > 0) {
    const resetLabel =
      snap.soonestRpdWaitSec > 0
        ? formatRemainingDurationLabel(snap.soonestRpdWaitSec)
        : 'UTC 00:00';
    return {
      category:
        provider === 'groq' ? 'groq_quota_exhausted' : 'gemini_quota_exhausted',
      severity: 'error',
      badgeMy: `${providerLabel} RPD ကုန်ပြီ (${resetLabel} ကျန်)`,
      badgeEn: `${providerLabel} Daily RPD Exhausted (${resetLabel})`,
      stageLabelMy,
      stageLabelEn,
      titleMy:
        'Key အားလုံး တစ်နေကုန် RPD ကုန်သွားပါပြီ — Key အသစ်ထည့်ပါ (သို့မဟုတ် Reset ချိန်စောင့်ပါ)',
      titleEn: `All ${providerLabel} Keys Exhausted Daily RPD`,
      reasonMy: `${providerLabel} Pool ရှိ Key (${snap.totalKeys} ခု) နှင့် Model များအားလုံး တစ်နေ့တာ RPD/Quota ပြည့်သွားပါပြီ (Reset ချိန်ခန့်မှန်း ~${resetLabel} ကျန်)။`,
      reasonEn: `All ${snap.totalKeys} ${providerLabel} key(s) reached their daily RPD quota across all configured models (~${resetLabel} until reset).`,
      solutionMy:
        'API Keys Modal တွင် Key အသစ်ထပ်ထည့်ပြီး Resume နှိပ်ပါ (သို့မဟုတ် Reset ချိန်စောင့်ပါ) — ပြီးစီးသလောက် Checkpoint များ မပျက်ပါ။',
      solutionEn:
        'Add a new API key in the API Keys Modal and click Resume, or wait until the daily reset.',
      needsKeyAction,
      canResumeDirectly: true,
      rawError: rawMsg,
    };
  }

  return null;
}

/**
 * Analyzes any pipeline error message or stop event and returns a detailed,
 * human-friendly Burmese & English diagnosis explaining the exact cause and solution.
 */
export function classifyPipelineStopReason(
  rawMessage: string,
  stageNumber = 0
): PipelineStopDiagnosis {
  const msg = (rawMessage || '').trim();
  const lower = msg.toLowerCase();

  const stageLabelMy =
    stageNumber === 1
      ? 'အဆင့် ၁/၄ (FFmpeg အသံထုတ်ယူခြင်း)'
      : stageNumber === 2
      ? 'အဆင့် ၂/၄ (Gemini Audio STT / Groq Fallback အသံမှ စာသားဖမ်းခြင်း)'
      : stageNumber === 3
      ? 'အဆင့် ၃/၄ (Gemini မြန်မာစာတန်းထိုး ဘာသာပြန်ခြင်း)'
      : 'လုပ်ငန်းစဉ် (Pipeline)';

  const stageLabelEn =
    stageNumber === 1
      ? 'Stage 1/4 (FFmpeg Audio Extraction)'
      : stageNumber === 2
      ? 'Stage 2/4 (Gemini Audio STT / Groq Fallback)'
      : stageNumber === 3
      ? 'Stage 3/4 (Gemini Translation)'
      : 'Pipeline';

  // 1. User manually paused the pipeline
  if (
    msg === 'PIPELINE_PAUSED_BY_USER' ||
    lower.includes('paused by user') ||
    msg.includes('ခေတ္တရပ်နားထားပါသည်')
  ) {
    return {
      category: 'paused_by_user',
      severity: 'info',
      badgeMy: 'ခေတ္တရပ်နားထားသည် (Paused)',
      badgeEn: 'Paused by User',
      stageLabelMy,
      stageLabelEn,
      titleMy: 'သုံးစွဲသူမှ လုပ်ငန်းစဉ်ကို ခေတ္တရပ်နား (Pause) လိုက်ပါသည်',
      titleEn: 'Pipeline Paused by User',
      reasonMy:
        'သင်ကိုယ်တိုင် "ခေတ္တရပ်ရန် (Pause)" ခလုတ်ကို နှိပ်လိုက်သဖြင့် လက်ရှိရောက်နေသော အဆင့်တွင် ဘေးကင်းစွာ ရပ်တန့်ပေးထားပါသည်။',
      reasonEn:
        'You clicked the Pause button, so the pipeline safely stopped at the current checkpoint.',
      solutionMy:
        'ပြီးစီးသလောက် စာကြောင်းများနှင့် အသံအပိုင်းများကို အလိုအလျောက် သိမ်းဆည်းထားပြီး ဖြစ်ပါသည်။ အချိန်မရွေး "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန်" ကို နှိပ်၍ ဆက်လုပ်နိုင်ပါသည်။',
      solutionEn:
        'All completed chunks and translated lines are saved. Click "Resume from Stopped Point" whenever you are ready.',
      needsKeyAction: null,
      canResumeDirectly: true,
      rawError: msg,
    };
  }

  // 1b. Dynamic Fallback Intelligence graceful pause after all API keys hit 429 or STAGE_POOL_EXHAUSTED
  if (msg.startsWith('PIPELINE_PAUSED_RATE_LIMIT') || msg.includes('STAGE_POOL_EXHAUSTED')) {
    const isVisionExhausted =
      lower.includes('[vision ocr') ||
      lower.includes('qwen/qwen3.8') ||
      lower.includes('gemini-3.6-flash');
    const isGroqExhausted =
      !isVisionExhausted && (msg.includes('[Groq') || lower.includes('whisper-large-v3'));

    if (isVisionExhausted) {
      const gemKeys = loadGeminiKeysOrdered();
      const groqKeys = loadGroqKeysOrdered();
      const gemVisionSnap =
        gemKeys.length > 0 ? getPoolHealthSnapshot('gemini', gemKeys, GEMINI_VISION_OCR_MODELS) : null;
      const groqVisionSnap =
        groqKeys.length > 0 ? getPoolHealthSnapshot('groq', groqKeys, GROQ_VISION_OCR_MODELS) : null;

      if (gemVisionSnap && gemVisionSnap.readyKeys === 0 && (!groqVisionSnap || groqVisionSnap.readyKeys === 0)) {
        const poolDiag = diagnoseProviderPoolState(
          'gemini',
          'Gemini Vision (3.6-flash / 3.5-lite)',
          stageLabelMy,
          stageLabelEn,
          msg,
          GEMINI_VISION_OCR_MODELS
        );
        if (poolDiag) return poolDiag;
      }

      return {
        category: 'paused_rate_limit_checkpoint',
        severity: 'warning',
        badgeMy: 'Vision OCR Checkpoint သိမ်းပြီး ခေတ္တရပ်နားထားသည်',
        badgeEn: 'Vision OCR Paused · Checkpoint Saved',
        stageLabelMy,
        stageLabelEn,
        titleMy:
          'Stage 2B Vision OCR (Gemini 3.6/3.5-lite ➔ Groq Qwen Vision) Quota/Key အားလုံး ခေတ္တကုန်သွားသဖြင့် Checkpoint သိမ်းပြီး ရပ်နားထားပါသည်',
        titleEn: 'Stage 2B Vision OCR Paused Safely at Checkpoint',
        reasonMy:
          'Gemini Vision (gemini-3.6-flash -> gemini-3.5-flash-lite) နှင့် Groq Qwen Vision Fallback (qwen/qwen3.8-27b) နှစ်ခုလုံးကို စမ်းသပ်ပြီးနောက် လက်ရှိပြီးစီးသမျှ sheets များကို သိမ်းဆည်းထားပါသည်။',
        reasonEn:
          'Both Gemini Vision (gemini-3.6-flash -> gemini-3.5-flash-lite) and Groq Qwen Vision (qwen/qwen3.8-27b) exhausted or failed. Completed sheets are saved.',
        solutionMy:
          'Gemini သို့မဟုတ် Groq API Key အသစ်ထပ်ထည့်ပါ သို့မဟုတ် ခေတ္တစောင့်ပြီး "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန် (Resume)" ကို နှိပ်ပါ။',
        solutionEn:
          'Add another Gemini or Groq API key, or wait briefly and click Resume.',
        needsKeyAction: 'gemini',
        canResumeDirectly: true,
        rawError: msg,
      };
    }

    const providerNameMy = isGroqExhausted
      ? 'Groq Audio STT (whisper-large-v3 / whisper-large-v3-turbo)'
      : 'Gemini Burmese Writer (gemini-4-hydrogen / gemini-3.8-flash)';
    const providerNameEn = isGroqExhausted
      ? 'Groq Audio STT (whisper-large-v3 -> whisper-large-v3-turbo)'
      : 'Gemini Burmese Writer (gemini-4-hydrogen -> gemini-3.8-flash)';

    const poolDiag = diagnoseProviderPoolState(
      isGroqExhausted ? 'groq' : 'gemini',
      isGroqExhausted ? 'Groq' : 'Gemini',
      stageLabelMy,
      stageLabelEn,
      msg
    );
    if (poolDiag) {
      return poolDiag;
    }

    return {
      category: 'paused_rate_limit_checkpoint',
      severity: 'warning',
      badgeMy: 'Checkpoint သိမ်းပြီး ခေတ္တရပ်နားထားသည် (Resume Ready)',
      badgeEn: 'Gracefully Paused · Checkpoint Saved',
      stageLabelMy,
      stageLabelEn,
      titleMy: `${providerNameMy} Token/Key Pool ပြည့်ခြင်း သို့မဟုတ် Auth အခက်အခဲကြောင့် Checkpoint သိမ်းပြီး ခေတ္တရပ်နားထားပါသည်`,
      titleEn: `${providerNameEn} Key Pool Paused Safely at Checkpoint`,
      reasonMy: `${providerNameMy} အတွက် သိမ်းထားသော Key Pool နှင့် Locked 2-Model Chain နှစ်ခုလုံးကို အစဉ်လိုက် စမ်းသပ်ပြီးနောက် လက်ရှိရောက်နေသော Checkpoint တွင် ဘေးကင်းစွာ ခေတ္တရပ်နားပေးထားပါသည်။`,
      reasonEn: `All configured keys for ${providerNameEn} were tried across both models in the locked 2-model chain. Paused cleanly at the current checkpoint without silent quality downgrade.`,
      solutionMy: `${
        isGroqExhausted ? 'Groq' : 'Gemini'
      } API Key အသစ်တစ်ခု ထပ်ထည့်ပါ သို့မဟုတ် ခေတ္တစောင့်ပြီး "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန် (Resume)" ကို နှိပ်ပါ။`,
      solutionEn: `Add a new ${
        isGroqExhausted ? 'Groq' : 'Gemini'
      } API key or wait briefly and click Resume.`,
      needsKeyAction: isGroqExhausted ? 'groq' : 'gemini',
      canResumeDirectly: true,
      rawError: msg,
    };
  }

  // 2. Quota / Rate Limit Exhausted (HTTP 429 / RESOURCE_EXHAUSTED / Quota exceeded)
  const isQuotaError =
    lower.includes('429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota') ||
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('too many requests');

  if (isQuotaError) {
    const isExplicitGemini = lower.includes('gemini') || lower.includes('resource_exhausted');
    const isGroqStage =
      !isExplicitGemini && (lower.includes('groq') || lower.includes('whisper'));

    const poolDiag = diagnoseProviderPoolState(
      isGroqStage ? 'groq' : 'gemini',
      isGroqStage ? 'Groq' : 'Gemini',
      stageLabelMy,
      stageLabelEn,
      msg,
      lower.includes('vision') || lower.includes('gemini-3.6')
        ? isGroqStage
          ? GROQ_VISION_OCR_MODELS
          : GEMINI_VISION_OCR_MODELS
        : undefined
    );
    if (poolDiag) {
      return poolDiag;
    }

    if (isGroqStage) {
      return {
        category: 'groq_quota_exhausted',
        severity: 'error',
        badgeMy: 'Groq Quota ကုန်သွားသည် (HTTP 429)',
        badgeEn: 'Groq Quota Exhausted (429)',
        stageLabelMy: 'အဆင့် ၂/၄ (Groq Whisper / Qwen)',
        stageLabelEn: 'Stage 2/4 (Groq Whisper / Qwen)',
        titleMy:
          'Groq API Quota (HTTP 429) ကုန်သွားသဖြင့် ရပ်တန့်သွားပါသည်',
        titleEn: 'Groq API Quota / Rate Limit Reached',
        reasonMy:
          'လက်ရှိ အသုံးပြုနေသော Groq API Key (gsk_...) ၏ တစ်နာရီအတွင်း သို့မဟုတ် တစ်နေ့တာ အခမဲ့သုံးစွဲခွင့်ပမာဏ (HTTP 429) ပြည့်သွားသောကြောင့် ဖြစ်ပါသည်။',
        reasonEn:
          'Your current Groq API Key hit its hourly or daily rate limit (HTTP 429).',
        solutionMy:
          'Keys Modal တွင် Groq API Key အသစ်တစ်ခု ထပ်ထည့်ပြီး "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန်" ကိုနှိပ်ပါ။ (ပြီးစီးပြီးသား အပိုင်းများ မပျက်ဘဲ ကျန်သည့်အပိုင်းမှ တန်းဆက်သွားပါမည်။)',
        solutionEn:
          'Enter or switch to a new Groq API Key (gsk_...) and click "Resume from Stopped Point".',
        needsKeyAction: 'groq',
        canResumeDirectly: true,
        rawError: msg,
      };
    }

    return {
      category: 'gemini_quota_exhausted',
      severity: 'error',
      badgeMy: 'Gemini Quota ကုန်သွားသည် (HTTP 429)',
      badgeEn: 'Gemini Quota Exhausted (429)',
      stageLabelMy: 'အဆင့် ၃/၄ (Gemini မြန်မာစာတန်းထိုး ဘာသာပြန်ခြင်း)',
      stageLabelEn: 'Stage 3/4 (Gemini Translation)',
      titleMy:
        'Gemini API Quota (gemini-4-hydrogen / gemini-3.8-flash) ကုန်သွားသဖြင့် လုပ်ငန်းစဉ် ရပ်တန့်သွားပါသည်',
      titleEn: 'Gemini API Quota Exhausted (gemini-4-hydrogen / gemini-3.8-flash)',
      reasonMy:
        'လက်ရှိ အသုံးပြုနေသော Gemini API Key (AIza...) ၏ တစ်မိနစ်အတွင်း သို့မဟုတ် တစ်နေ့တာ အခမဲ့ ဘာသာပြန်ခွင့်ပမာဏ (RESOURCE_EXHAUSTED / HTTP 429) ပြည့်သွားသောကြောင့် ဖြစ်ပါသည်။',
      reasonEn:
        'Your Gemini API keys reached their per-minute or daily quota for gemini-4-hydrogen / gemini-3.8-flash (HTTP 429 / RESOURCE_EXHAUSTED).',
      solutionMy:
        'နည်းလမ်း (၁) — Gemini API Key အသစ်တစ်ခု ထပ်ထည့်ပြီး "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန် (Resume)" ကိုနှိပ်ပါ။\nနည်းလမ်း (၂) — 1-min RPM limit ဖြစ်ပါက ၁ မိနစ်ခန့် စောင့်ပြီး Resume ပြန်နှိပ်ပါ (ပြီးစီးပြီးသား စာကြောင်းများ မပျက်ပါ)။',
      solutionEn:
        'Add another Gemini API Key (AIza...) or wait ~1 minute (if RPM limit) and click Resume. All previously translated lines are preserved.',
      needsKeyAction: 'gemini',
      canResumeDirectly: true,
      rawError: msg,
    };
  }

  // 3. Missing or Invalid Gemini API Key
  const isGeminiKeyIssue =
    (lower.includes('gemini') &&
      (lower.includes('key') ||
        lower.includes('400') ||
        lower.includes('401') ||
        lower.includes('403') ||
        lower.includes('permission_denied') ||
        lower.includes('api_key_invalid'))) ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    msg.includes('Gemini API Key ထည့်သွင်းရန် လိုအပ်ပါသည်');

  if (isGeminiKeyIssue) {
    const poolDiag = diagnoseProviderPoolState('gemini', 'Gemini', stageLabelMy, stageLabelEn, msg);
    if (poolDiag) return poolDiag;
    return {
      category: 'missing_or_invalid_gemini_key',
      severity: 'error',
      badgeMy: 'Gemini API Key လိုအပ်သည် / မှားနေသည်',
      badgeEn: 'Gemini API Key Missing / Invalid',
      stageLabelMy: 'အဆင့် ၃/၄ (Gemini မြန်မာစာတန်းထိုး ဘာသာပြန်ခြင်း)',
      stageLabelEn: 'Stage 3/4 (Gemini Translation)',
      titleMy: 'မိမိကိုယ်ပိုင် Gemini API Key မထည့်ရသေးပါ သို့မဟုတ် Key မှားယွင်းနေပါသည်',
      titleEn: 'Personal Gemini API Key is Missing or Invalid',
      reasonMy:
        'အဆင့် (၃) မြန်မာစာတန်းထိုး ဘာသာပြန်ရန်အတွက် မိမိကိုယ်ပိုင် Gemini API Key (AIza...) မထည့်ရသေးခြင်း သို့မဟုတ် ထည့်ထားသော Key မှားယွင်း/ပိတ်သိမ်းခံထားရခြင်း (API_KEY_INVALID / HTTP 403) ကြောင့် ရပ်တန့်သွားပါသည်။',
      reasonEn:
        'No personal Gemini API key was provided, or the key was rejected as invalid (HTTP 403 / API_KEY_INVALID).',
      solutionMy:
        'Google AI Studio (aistudio.google.com/apikey) မှ ရယူထားသော မှန်ကန်သည့် Gemini API Key (AIza...) ကို ထည့်သွင်းသိမ်းဆည်းပြီး "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန်" ကို နှိပ်ပါ။',
      solutionEn:
        'Enter a valid Gemini API Key (AIza...) in the API Key box and click "Resume from Stopped Point".',
      needsKeyAction: 'gemini',
      canResumeDirectly: true,
      rawError: msg,
    };
  }

  // 4. Missing or Invalid Groq API Key
  const isGroqKeyIssue =
    (lower.includes('groq') &&
      (lower.includes('key') ||
        lower.includes('401') ||
        lower.includes('403') ||
        lower.includes('invalid_api_key'))) ||
    msg.includes('Groq API Key ထည့်သွင်းရန် လိုအပ်ပါသည်') ||
    msg.includes('Groq API Key လိုအပ်ပါသည်');

  if (isGroqKeyIssue) {
    const poolDiag = diagnoseProviderPoolState('groq', 'Groq', stageLabelMy, stageLabelEn, msg);
    if (poolDiag) return poolDiag;
    return {
      category: 'missing_or_invalid_groq_key',
      severity: 'error',
      badgeMy: 'Groq API Key လိုအပ်သည် / မှားနေသည်',
      badgeEn: 'Groq API Key Missing / Invalid',
      stageLabelMy: 'အဆင့် ၂/၄ (Groq Whisper အသံမှ စာသားဖမ်းခြင်း)',
      stageLabelEn: 'Stage 2/4 (Groq Whisper STT)',
      titleMy: 'မိမိကိုယ်ပိုင် Groq API Key မထည့်ရသေးပါ သို့မဟုတ် Key မှားယွင်းနေပါသည်',
      titleEn: 'Personal Groq API Key is Missing or Invalid',
      reasonMy:
        'အဆင့် (၂) ဗီဒီယို/အသံဖိုင်မှ စာသားထုတ်ယူရန် (Whisper STT) အတွက် မိမိကိုယ်ပိုင် Groq API Key (gsk_...) မထည့်ရသေးခြင်း သို့မဟုတ် Key မှားယွင်းနေခြင်း (HTTP 401) ကြောင့် ရပ်တန့်သွားပါသည်။',
      reasonEn:
        'No personal Groq API key was provided for Whisper audio transcription, or the key was rejected (HTTP 401).',
      solutionMy:
        'Groq Console (console.groq.com/keys) မှ ရယူထားသော မှန်ကန်သည့် Groq API Key (gsk_...) ကို ထည့်သွင်းသိမ်းဆည်းပြီး ပြန်လည်စတင်ပါ။',
      solutionEn:
        'Enter a valid Groq API Key (gsk_...) in the API Key box and start or resume the pipeline.',
      needsKeyAction: 'groq',
      canResumeDirectly: true,
      rawError: msg,
    };
  }

  // 5. YouTube / Bilibili URL Bot Check or Format / Cookie Block
  if (
    lower.includes('youtube') ||
    lower.includes('bilibili') ||
    lower.includes('yt-dlp') ||
    lower.includes('567') ||
    lower.includes('bot') ||
    lower.includes('requested format is not available') ||
    lower.includes('sign in to confirm')
  ) {
    return {
      category: 'url_fetch_blocked',
      severity: 'error',
      badgeMy: 'Video Link ဆွဲချမှု ပိတ်ဆို့ခံရသည်',
      badgeEn: 'Video URL Blocked / Auth Needed',
      stageLabelMy: 'Video Link ဆွဲထုတ်သည့်အဆင့်',
      stageLabelEn: 'URL Media Extraction',
      titleMy:
        'YouTube / Bilibili မှ Cloud IP ပိတ်ဆို့ထားခြင်း သို့မဟုတ် Cookie လိုအပ်ခြင်းကြောင့် ရပ်တန့်သွားပါသည်',
      titleEn: 'Video Link Download Blocked by Platform Protection',
      reasonMy:
        'YouTube/Bilibili သည် Cloud Server IP များကို ကန့်သတ်ထားခြင်း သို့မဟုတ် အကောင့် Cookie မပါဝင်ခြင်းကြောင့် Video Link မှ တိုက်ရိုက်ဆွဲထုတ်မှု ရပ်တန့်သွားပါသည်။',
      reasonEn:
        'The video platform blocked the cloud server IP or required authenticated browser cookies.',
      solutionMy:
        'Link အောက်ရှိ "💻 Local Mode (localhost) / Companion" ကို အသုံးပြုပါ သို့မဟုတ် "⚡ မိမိစက်/ဖုန်း IP Hybrid စနစ်" မှတစ်ဆင့် မိမိဖုန်း/ကွန်ပျူတာဖြင့် MP4/.srt ဆွဲချပြီး တင်သွင်းပါ။',
      solutionEn:
        'Use the Local Companion Mode (--cookies-from-browser) or the Hybrid Device-IP workflow to upload the MP4/.srt file.',
      needsKeyAction: null,
      canResumeDirectly: false,
      rawError: msg,
    };
  }

  // 6. Empty Speech / FFmpeg / Media Decode Issue
  if (
    lower.includes('0 speech segments') ||
    lower.includes('ffmpeg') ||
    lower.includes('audio') ||
    lower.includes('media') ||
    msg.includes('ဗီဒီယို သို့မဟုတ် အသံဖိုင်')
  ) {
    return {
      category: 'empty_speech_or_media_error',
      severity: 'error',
      badgeMy: 'ဗီဒီယို/အသံဖိုင် အခက်အခဲ',
      badgeEn: 'Media / Audio Track Issue',
      stageLabelMy,
      stageLabelEn,
      titleMy: 'ဗီဒီယို/အသံဖိုင်တွင် စကားပြောသံ မတွေ့ရှိပါ သို့မဟုတ် ဖိုင်ဖတ်မရပါ',
      titleEn: 'Media File Could Not Be Processed or Contains No Speech',
      reasonMy:
        'ရွေးချယ်ထားသော ဗီဒီယို/အသံဖိုင်တွင် စကားပြောသံ လုံးဝမပါဝင်ခြင်း၊ ဖိုင်ပုံစံ ပျက်စီးနေခြင်း သို့မဟုတ် သိမ်းဆည်းထားသော အသံအပိုင်း ပျောက်ဆုံးနေခြင်းကြောင့် ရပ်တန့်သွားပါသည်။',
      reasonEn:
        'The selected media file had no detectable speech segments or the audio track could not be extracted.',
      solutionMy:
        'စကားပြောသံ ပါဝင်သော ဗီဒီယို (.mp4, .mkv) သို့မဟုတ် အသံဖိုင် (.mp3, .wav) ကို ပြန်လည်ရွေးချယ်ပြီး "အစမှ စတင်ထုတ်လုပ်မည်" ကို နှိပ်ပါ။',
      solutionEn:
        'Re-select a valid video or audio file with clear spoken dialogue and restart the pipeline.',
      needsKeyAction: null,
      canResumeDirectly: false,
      rawError: msg,
    };
  }

  // 7. Network / Timeout / Server 502-504 / Gateway HTML Error
  if (
    lower.includes('failed to fetch') ||
    lower.includes('network') ||
    lower.includes('timeout') ||
    lower.includes('502') ||
    lower.includes('503') ||
    lower.includes('504') ||
    lower.includes('gateway_html_error') ||
    lower.includes('<html>') ||
    lower.includes("unexpected token '<'") ||
    lower.includes('not valid json') ||
    lower.includes('econnreset')
  ) {
    return {
      category: 'network_or_server_timeout',
      severity: 'error',
      badgeMy: 'အင်တာနက် / Server ချိတ်ဆက်မှု ပြတ်တောက်သည်',
      badgeEn: 'Network / Server Timeout',
      stageLabelMy,
      stageLabelEn,
      titleMy: 'အင်တာနက်လိုင်း သို့မဟုတ် AI Server ချိတ်ဆက်မှု ခေတ္တပြတ်တောက်သွားသဖြင့် ရပ်တန့်သွားပါသည်',
      titleEn: 'Network Connection or AI Server Timed Out',
      reasonMy:
        'အသံဖိုင် သို့မဟုတ် စာတန်းထိုးများကို AI သို့ ပေးပို့နေစဉ် အင်တာနက်လိုင်း ခေတ္တပြတ်တောက်သွားခြင်း သို့မဟုတ် AI Server ဝန်ပိနေခြင်း (HTTP 502/503/504 / Network Error) ကြောင့် ဖြစ်ပါသည်။',
      reasonEn:
        'A temporary network drop or upstream AI server timeout interrupted the request.',
      solutionMy:
        'အင်တာနက်လိုင်း ပြန်လည်ကောင်းမွန်ချိန်တွင် "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန်" ခလုတ်ကို နှိပ်ပါ။ ပြီးစီးပြီးသား စာကြောင်းများ အားလုံး အသင့်ရှိနေပါသည်။',
      solutionEn:
        'Check your internet connection and click "Resume from Stopped Point" to continue from where it stopped.',
      needsKeyAction: null,
      canResumeDirectly: true,
      rawError: msg,
    };
  }

  // 8. General / Fallback Diagnosis
  return {
    category: 'general_error',
    severity: 'error',
    badgeMy: 'လုပ်ငန်းစဉ် ချို့ယွင်းချက်ကြောင့် ရပ်တန့်သွားသည်',
    badgeEn: 'Pipeline Stopped with Error',
    stageLabelMy,
    stageLabelEn,
    titleMy: `${stageLabelMy} တွင် အခက်အခဲတစ်ခုကြောင့် လုပ်ငန်းစဉ် ရပ်တန့်သွားပါသည်`,
    titleEn: `Pipeline Stopped During ${stageLabelEn}`,
    reasonMy: `အသေးစိတ် အကြောင်းအရင်း — ${msg}`,
    reasonEn: `Error details — ${msg}`,
    solutionMy:
      'မိမိ၏ Gemini / Groq API Key များနှင့် အင်တာနက်လိုင်းကို စစ်ဆေးပြီး "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန်" ကို နှိပ်၍ ပြန်လည်စမ်းသပ်ပါ။',
    solutionEn:
      'Verify your API keys and network connection, then click "Resume from Stopped Point".',
    needsKeyAction: null,
    canResumeDirectly: true,
    rawError: msg,
  };
}
