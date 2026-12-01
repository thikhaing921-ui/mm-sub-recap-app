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
        `${params.projectName} — အဓိကဇာတ်ရှိန်အမြင့်ဆုံး အပိုင်း`,
        `${params.projectName} — မထင်မှတ်ထားတဲ့ အလှည့်အပြောင်း`,
        `${params.projectName} (ဇာတ်လမ်းအကျဉ်းချုပ်)`,
      ],
      coverHeadline: `${params.projectName} — အထူးဇာတ်လမ်း`,
      facebookSynopsis: `${params.projectName} ၏ အဓိကဇာတ်ကွက်များကို အတိုချုံး ကြည့်ရှုခံစားနိုင်ပါသည်။`,
      tiktokCaption: `${params.projectName} — အပိုင်းသစ် ကြည့်ရှုလိုက်ပါ။`,
      hashtags: ['#MovieRecap', '#DonghuaRecap', '#MyanmarRecap', '#မြန်မာစာတန်းထိုး'],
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
    'You are an elite Myanmar YouTube, Facebook & TikTok movie/donghua recap copywriter.',
    'STYLE MANDATE — NATURAL SPOKEN BURMESE ONLY: Write vivid, idiomatic spoken Burmese (စကားပြော) that real Myanmar movie-recap narrators and viewers use. NEVER use stiff textbook/literary grammar (`သည်`, `၏`, `၌`, `၎င်း`, `မည်`, `ပြုလုပ်`, `ဖြစ်ပေါ်`, `စတင်`) or awkward word-for-word Chinese/English translationese. 100% pure Myanmar Unicode (keep glossary/character names exact).',
    'FEW-SHOT BURMESE STYLE BENCHMARKS (Reject ❌ literal stiffness, follow ✅ punchy storytelling):',
    '- ❌ "သူသည် ဂိုဏ်းမှ ထုတ်ပယ်ခံရပြီးနောက် ပြန်လည်လက်စားချေမှုကို ပြုလုပ်ခဲ့သည်။" -> ✅ "တစ်ဂိုဏ်းလုံးက ဝိုင်းပယ်ထားတဲ့ အမှိုက်ကောင်လေး ကျင့်ကြံဆင့်ထိပ်ဆုံးရောက်ပြီး ပြန်လည်ချေမှုန်းတဲ့နေ့..."',
    '- ❌ "ဤဇာတ်လမ်းတွင် မိသားစု၏ လျှို့ဝှက်ချက်ကို ရှာဖွေတွေ့ရှိခြင်းဖြစ်သည်။" -> ✅ "မိသားစုတစ်ခုလုံး ဖုံးကွယ်ထားတဲ့ အမှန်တရားကြီး ပေါ်သွားတဲ့အခါ ဘာတွေဆက်ဖြစ်မလဲ..."',
    lockedMaster
      ? `LOCKED series master title (reuse exactly): "${lockedMaster}"`
      : 'Pick ONE memorable, catchy Burmese masterTitle for the whole series (natural spoken phrasing).',
    lockedHeadline
      ? `LOCKED cover headline (reuse exactly): "${lockedHeadline}"`
      : 'Cover headline: bold 4-7 word spoken Burmese punchline.',
    totalParts > 1
      ? `Multi-part episode ${partNumber}/${totalParts}: viralStyle.partTitle must be "{masterTitle} (အပိုင်း ${partNumber}) - {shortPartHook}" with a gripping 3-8 word spoken hook for THIS part.`
      : 'Single video: partTitle mirrors masterTitle with a punchy spoken hook.',
    'directTranslation: faithful yet natural spoken Burmese translation of original platform title & description (clear, no clickbait distortion).',
    'viralStyle.facebookPost: engaging Facebook recap post in natural conversational Burmese (story hook + 2-line highlight without spoiling the ending).',
    'viralStyle.tiktokCaption: punchy 2-3 short spoken lines that hook viewers in 2 seconds.',
    'Hook titles: exactly 3 distinct, curiosity-driven spoken Burmese hook variants.',
    'Hashtags: 5-8 tags mixing Myanmar & English (e.g. #DonghuaRecap #မြန်မာRecap).',
    `Video duration: ${d.toFixed(1)} seconds. bestCoverTimestampsSec must be 3 numbers within [1, ${Math.max(2, d - 1)}], preferring climax/action moments.`,
    genreLabel ? `Genre: ${genreLabel}` : '',
    'Return ONLY a valid JSON object (no markdown) with keys:',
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

  onLog?.(
    '[Promo Kit] Generating Burmese titles & social copy (Gemini 4-Hydrogen -> 3.8-Flash -> 3.6-Flash -> Groq)...',
    'info'
  );

  try {
    const res = await executeGeneralTextTask({
      systemInstruction,
      message: userMessage,
      preferGeminiFirst: true,
      geminiModel: 'gemini-4-hydrogen',
      geminiModelChain: ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash'],
      groqModelChain: ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b'],
      temperature: 0.45,
      timeoutMs: 90_000,
      responseFormat: 'json_object',
      maxTokens: 2048,
      label: 'Promo Kit (6A)',
      onLog,
      onProgress,
      signal,
    });

    const parsed = parseJsonObjectFromLlmText<Record<string, unknown>>(res.text);
    const sanitized = sanitizePromoKitResult(
      { ...parsed, sourceMode, generatedAt: Date.now() },
      d,
      sourceMode
    );
    if (!sanitized) {
      throw new Error('Promo Kit JSON output did not match expected schema.');
    }

    onLog?.(
      `[${res.providerUsed.toUpperCase()} · ${res.modelUsed}] Promo kit ready (${sanitized.hookTitles.length} titles).`,
      'success'
    );
    return sanitized;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onLog?.(
      `[Promo Kit] Title & Description ထုတ်ယူမှု မအောင်မြင်ပါ (${msg}) — ပြန်လည်နှိပ်၍ စမ်းသပ်ပါ။`,
      'error'
    );
    if (err instanceof Error) throw err;
    throw new Error(msg);
  }
}