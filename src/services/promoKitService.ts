import type { RecapSegment } from '../types/recap';
import type {
  LogLevel,
  MasterAnalysisCache,
  MasterPromoLock,
  PromoKitResult,
  ProjectSourceMetadata,
  SeriesProfile,
  SubtitleSegment,
} from '../types/subtitle';
import { executeGeneralTextTask } from './aiTaskRouter';
import { parseJsonObjectFromLlmText } from '../utils/llmJsonParser';
import { sanitizePromoKitResult } from '../utils/persistence';

function segmentHasMyanmarText(seg: SubtitleSegment): boolean {
  return Boolean(seg.perfectBurmeseText?.trim() || seg.burmeseText?.trim());
}

export function countLocalizedSubtitleLines(segments: SubtitleSegment[]): number {
  return segments.filter(segmentHasMyanmarText).length;
}

export function resolvePromoSourceMode(
  segments: SubtitleSegment[],
  recapScript: RecapSegment[],
  preferRecap?: boolean
): 'subtitle' | 'recap' | null {
  const localizedCount = countLocalizedSubtitleLines(segments);
  const recapCount = recapScript.length;
  if (preferRecap && recapCount > 0) return 'recap';
  if (localizedCount >= 3) return 'subtitle';
  if (recapCount > 0) return 'recap';
  return null;
}

export function extractSceneLogTimestampHints(
  visualSceneLog: string | undefined,
  durationSec: number
): number[] {
  if (!visualSceneLog?.trim()) return [];
  const d = Math.max(3, durationSec);
  const hints: number[] = [];
  const patterns = [
    /\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]/g,
    /(\d{1,2}):(\d{2})(?::(\d{2}))?/g,
    /(\d+(?:\.\d+)?)\s*s(?:ec)?\b/gi,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    const localRe = new RegExp(re.source, re.flags);
    while ((m = localRe.exec(visualSceneLog)) !== null) {
      let sec = 0;
      if (m[3] !== undefined || (m[2] && m[0].includes(':'))) {
        const h = m[3] !== undefined ? Number(m[1]) : 0;
        const mm = m[3] !== undefined ? Number(m[2]) : Number(m[1]);
        const ss = m[3] !== undefined ? Number(m[3]) : Number(m[2]);
        sec = h * 3600 + mm * 60 + ss;
      } else {
        sec = Number(m[1]);
      }
      if (Number.isFinite(sec) && sec >= 1 && sec <= d - 1) {
        hints.push(Math.round(sec * 10) / 10);
      }
    }
  }
  return Array.from(new Set(hints)).sort((a, b) => a - b).slice(0, 12);
}

function buildSubtitleContext(segments: SubtitleSegment[]): string {
  const localized = segments.filter(segmentHasMyanmarText).slice(0, 120);
  return localized
    .map((s) => {
      const my = (s.perfectBurmeseText || s.burmeseText || '').trim();
      return `[#${s.id} ${s.startTime.toFixed(1)}-${s.endTime.toFixed(1)}s] ${my}`;
    })
    .join('\n');
}

function buildRecapContext(recapScript: RecapSegment[]): string {
  return recapScript
    .filter((r) => String(r.text ?? '').trim().length > 0)
    .slice(0, 80)
    .map((r) => `[${r.sourceStart.toFixed(1)}-${r.sourceEnd.toFixed(1)}s] ${String(r.text).trim()}`)
    .join('\n');
}

function buildGlossaryContext(profile?: SeriesProfile): string {
  if (!profile?.entries?.length) return '';
  return profile.entries
    .slice(0, 20)
    .map((e) => `${e.originalTerm} → ${e.myanmarTranslation}`)
    .join('\n');
}

function heuristicPromoKit(params: {
  projectName: string;
  durationSec: number;
  sourceMode: 'subtitle' | 'recap';
  sceneHints: number[];
}): PromoKitResult {
  const base = sanitizePromoKitResult(
    {
      hookTitles: [
        `${params.projectName} — ဘာဖြစ်လို့လဲ ဆိုတာ မင်းမသိဘူးဆိုရင်…`,
        `ဒီဇာတ်လမ်းရဲ့ နောက်ဆုံးမှာ ဖြစ်တာက… မထင်မှတ်ထားစေနဲ့`,
        `ယနေ့ည ညဖက် ကြည့်ချင်စရာ — ${params.projectName}`,
      ],
      coverHeadline: 'မင်းမကျမှန်မယ်နဲ့',
      facebookSynopsis:
        `${params.projectName} မှာ အရေးအကြီးဆုံး အချက်တစ်ခုဟောင်း ပြောပြရမယ်ဆိုရင်… ဒါပေမဲ့ အကုန်ပြလို့မရဘူး။ နောက်ဆုံးမှာ ဖြစ်သေးတဲ့ အံ့အားသင့်စရာကို ကြည့်ပြီးမှ ပြောပါဦး။`,
      tiktokCaption:
        'ဒီဇာတ်က ဒီလောက်တောင် ပြင်းထန်လို့လား? 🔥\nလက်မခါးရင်မှ မကြည့်နဲ့နော်။',
      hashtags: ['#MovieRecap', '#မြန်မာ', '#Drama', '#MustWatch', '#Cliffhanger'],
      bestCoverTimestampsSec:
        params.sceneHints.length >= 3
          ? params.sceneHints.slice(0, 3)
          : undefined,
      sourceMode: params.sourceMode,
    },
    params.durationSec,
    params.sourceMode
  );
  return base!;
}

export async function generatePromoKit(params: {
  sourceMode: 'subtitle' | 'recap';
  segments?: SubtitleSegment[];
  recapScript?: RecapSegment[];
  masterAnalysisCache?: MasterAnalysisCache | null;
  durationSec: number;
  seriesProfile?: SeriesProfile;
  genreLabel?: string;
  projectName: string;
  preferRecap?: boolean;
  sourceMetadata?: ProjectSourceMetadata;
  masterPromoLock?: MasterPromoLock;
  partNumber?: number;
  totalParts?: number;
  onLog?: (message: string, level?: LogLevel) => void;
  onProgress?: (percent: number, subText: string) => void;
  signal?: AbortSignal;
}): Promise<PromoKitResult> {
  const {
    sourceMode,
    segments = [],
    recapScript = [],
    masterAnalysisCache,
    durationSec,
    seriesProfile,
    genreLabel,
    projectName,
    sourceMetadata,
    masterPromoLock,
    partNumber = 1,
    totalParts = 1,
    onLog,
    onProgress,
    signal,
  } = params;

  const d = Math.max(3, Number.isFinite(durationSec) ? durationSec : 120);
  const sceneHints = extractSceneLogTimestampHints(masterAnalysisCache?.visualSceneLog, d);
  const glossaryBlock = buildGlossaryContext(seriesProfile);
  const storyBody =
    sourceMode === 'recap'
      ? buildRecapContext(recapScript)
      : buildSubtitleContext(segments);

  if (!storyBody.trim()) {
    throw new Error(
      sourceMode === 'recap'
        ? 'Recap စာသားမရှိသေးပါ — Movie Recap တွင် စကရစ်ပ်ဖ်အတွက် ဦးစွာ တစ်ကြောင်းချင်းစီ ထုတ်လိုက်ပါ။'
        : 'မြန်မာဘာသာပြန် စာသားမရှိသေးပါ — Stage 3 ဘာသာပြန်ပြီးမှ ထပ်စမ်းပါ။'
    );
  }

  const sceneLogExcerpt = (masterAnalysisCache?.visualSceneLog || '').trim().slice(0, 3500);
  const timestampHintLine =
    sceneHints.length > 0
      ? `Suggested high-drama seconds from scene log: ${sceneHints.join(', ')}`
      : 'No scene log timestamps — pick emotional peaks spread across the runtime.';

  const lockedMaster = masterPromoLock?.masterBurmeseTitle?.trim() || '';
  const lockedHeadline = masterPromoLock?.coverHeadline?.trim() || '';
  const originalTitle = sourceMetadata?.originalTitle?.trim() || '';
  const originalDescription = sourceMetadata?.originalDescription?.trim() || '';

  const systemInstruction = [
    'You are an expert Myanmar YouTube/Facebook promo copywriter for movie & drama recap channels.',
    'Write natural spoken Burmese (Phase 5D transcreation tone) — NOT stiff translationese.',
    lockedMaster
      ? `LOCKED series master title (reuse exactly): "${lockedMaster}"`
      : 'Pick ONE consistent Burmese masterTitle for the whole series.',
    lockedHeadline
      ? `LOCKED cover headline (reuse exactly): "${lockedHeadline}"`
      : 'Cover headline: bold 4-7 word Burmese punchline for thumbnail overlay.',
    totalParts > 1
      ? `Multi-part episode ${partNumber}/${totalParts}: viralStyle.partTitle must be "{masterTitle} (အပိုင်း ${partNumber}) - {shortPartHook}" with a fresh 3-8 word hook for THIS part only.`
      : 'Single video: partTitle can mirror masterTitle with a short hook.',
    'directTranslation: faithful natural Burmese translation of original platform title/description (no hype).',
    'viralStyle.facebookPost: engaging Facebook post; stable series intro + 2-line highlight for this part, no major spoilers.',
    'viralStyle.tiktokCaption: punchy 2-3 short lines.',
    'Hook titles: exactly 3 curiosity-driven variants (legacy field).',
    'Hashtags: 5-8 tags mixing relevant Burmese and English.',
    `Video duration: ${d.toFixed(1)} seconds. bestCoverTimestampsSec must be 3 numbers within [1, ${Math.max(2, d - 1)}], preferring climax/action moments.`,
    genreLabel ? `Genre: ${genreLabel}` : '',
    'Return ONLY valid JSON (no markdown) with keys:',
    'directTranslation{title,description}, viralStyle{masterTitle,coverHeadline,partTitle,facebookPost,tiktokCaption,hashtags}, hookTitles, coverHeadline, facebookSynopsis, tiktokCaption, hashtags, bestCoverTimestampsSec, sourceMode',
  ]
    .filter(Boolean)
    .join('\n');

  const userMessage = [
    `Project: ${projectName}`,
    `Source mode: ${sourceMode}`,
    originalTitle ? `Original platform title:\n${originalTitle}` : '',
    originalDescription ? `Original platform description:\n${originalDescription.slice(0, 2500)}` : '',
    timestampHintLine,
    glossaryBlock ? `Glossary / names:\n${glossaryBlock}` : '',
    sceneLogExcerpt ? `Scene action log excerpt:\n${sceneLogExcerpt}` : '',
    `Story content (${sourceMode}):\n${storyBody}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  onLog?.('[Promo Kit] Generating titles & social copy (Groq → Gemini general_text)…', 'info');

  try {
    const res = await executeGeneralTextTask({
      systemInstruction,
      message: userMessage,
      temperature: 0.45,
      label: 'Promo Kit (6A)',
      onLog,
      onProgress,
      signal,
    });

    const parsed = parseJsonObjectFromLlmText<Record<string, unknown>>(res.text);
    const sanitized =
    sanitizePromoKitResult(
      { ...parsed, sourceMode, generatedAt: Date.now() },
      d,
      sourceMode
    ) ??
    heuristicPromoKit({ projectName, durationSec: d, sourceMode, sceneHints });

    onLog?.(
      `[${res.providerUsed.toUpperCase()} · ${res.modelUsed}] Promo kit ready (${sanitized.hookTitles.length} titles).`,
      'success'
    );
    return sanitized;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onLog?.(`[Promo Kit] LLM failed (${msg}) — using safe heuristic promo kit.`, 'warn');
    return heuristicPromoKit({ projectName, durationSec: d, sourceMode, sceneHints });
  }
}