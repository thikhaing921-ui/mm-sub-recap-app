import {
  GeminiModelOption,
  GlossaryEntry,
  LogLevel,
  ProviderRoutingMode,
  SpeakerGender,
  SubtitleSegment,
  TargetLanguageMode,
  TranslationGenre,
  WhisperModelOption,
} from '../types/subtitle';
import {
  SourceLanguageType,
  detectTranscriptSourceLanguage,
  resolveSegmentLanguages,
  segmentNeedsSecondaryTranslation,
  segmentNeedsSlangTranslation,
} from '../utils/srt';
import { RawTranscriptSegment, snapSegmentsToSpeechVAD } from '../utils/audioVadSync';
import { hasForeignScriptLeak } from '../utils/subtitleQualityEngine';

const PROMPT_TERMINOLOGY_ITEM_EXAMPLES =
  '`剧本 -> ဇာတ်ညွှန်း`, `电钻 -> လျှပ်စစ်ဖောက်စက်`, `电烙铁 -> ဂဟေဆော်တံ`, `限定版 -> Limited Edition`, `纳戒 -> သိုလှောင်လက်စွပ်`';
const PROMPT_TERMINOLOGY_RANK_EXAMPLES =
  '`宗主 -> ဂိုဏ်းချုပ်`, `总裁/霸总 -> CEO / သူဌေးကြီး`';
import { ExtractedAudioChunk } from './ffmpegService';
import {
  buildWhisperSttPrompt,
  cleanWhisperRepeatLoopSegments,
  hasSavedGroqApiKey,
  transcribeSingleAudioChunkWithGroq,
} from './groqService';
import { resolveSupportedGeminiTranslationModel } from '../config/aiModels';
import {
  parseJsonArrayFromLlmText,
} from '../utils/llmJsonParser';
import {
  applySmartInterBatchPacing,
  executeBurmeseTranslateTask,
  executeGeneralTextTask,
  getGeminiTranslateWorkerCount,
} from './aiTaskRouter';

const DEFAULT_BATCH_SIZE = 70;
const MIN_SELF_HEAL_SPLIT_FLOOR = 20;
const CONTEXT_WINDOW_SIZE = 8;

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

interface GeminiTranslatedItem {
  id: number;
  burmese: string;
  secondary?: string;
  english?: string;
  chinese?: string;
  slang?: string;
}

/**
 * Formats active glossary entries into a high-priority system instruction block
 * so Gemini strictly enforces character names, terms, and pronoun rules.
 */
function formatMandatoryGlossarySection(glossaryEntries: GlossaryEntry[]): string {
  const validEntries = glossaryEntries.filter(
    (e) => e.originalTerm.trim() !== '' && e.myanmarTranslation.trim() !== ''
  );
  if (validEntries.length === 0) return '';

  const rows = validEntries.map((entry) => {
    const note = entry.pronounNote.trim() ? ` (${entry.pronounNote.trim()})` : '';
    return `- "${entry.originalTerm.trim()}" => "${entry.myanmarTranslation.trim()}"${note}`;
  });

  return ['GLOSSARY (strictly enforce spellings & pronouns):', ...rows].join('\n');
}

/**
 * Clean, zero-conflict Few-Shot Burmese subtitle localization prompt (~1,500–1,800 chars).
 * Replaces bloated negative rules with authentic Burmese subtitle demonstrations.
 */
function buildSystemInstruction(
  genre: TranslationGenre,
  isSlangMode: boolean,
  sourceLang: SourceLanguageType = 'zh',
  glossaryEntries: GlossaryEntry[] = [],
  singleLanguageOnly = false
): string {
  const isFormalGenre = genre === 'Documentary / Formal';
  const glossaryBlock = formatMandatoryGlossarySection(glossaryEntries);

  const genreLine =
    genre === 'Anime / Donghua'
      ? 'Genre: Anime/Donghua (vivid martial/emotional tone: စီနီယာ, ဆရာ, ဂိုဏ်းချုပ်, မင်း/ငါ).'
      : isFormalGenre
      ? 'Genre: Documentary/Formal (clear modern broadcast Burmese, never robotic).'
      : isSlangMode
      ? 'Genre: Youth/Street Slang (punchy modern spoken Burmese slang matching each speaker).'
      : 'Genre: Cinema/Drama (vivid everyday spoken Burmese subtitles, zero textbook stiffness).';

  const outputRule = singleLanguageOnly
    ? 'Return JSON array [{id, burmese}] preserving every id in order.'
    : sourceLang === 'en'
    ? 'Return JSON array [{id, burmese, secondary}] preserving every id; `secondary` = natural Simplified Chinese 简体中文 (no English).'
    : 'Return JSON array [{id, burmese, secondary}] preserving every id; `secondary` = concise natural English (no Chinese).';

  const styleRules = [
    '- TRANSCREATION OVER LITERAL: Never mirror Chinese/English word order literally. Always ask: "If a real Myanmar person were in this scene, what would naturally come out of their mouth?"',
    '- FAITHFUL MEANING FIRST: Preserve exact plot meaning, names, intent, and actions cleanly—never invent unrelated lines.',
    isFormalGenre
      ? '- Use clear modern broadcast Burmese; 100% pure Myanmar Unicode script (ZERO Chinese/CJK/Japanese/Korean/Thai or hybrid typos).'
      : '- ANTI-TRANSLATIONESE & PRO-DROP: Strictly natural spoken Burmese (`တယ်/ရဲ့/မှာ/မယ်/ဘူး/ပဲ/နော်`), NEVER literary (`သည်/၏/၌/၎င်း/မည်/ဖြစ်သည်`) or stiff textbook words (`ပြုလုပ်`->`လုပ်`, `ဖြစ်ပေါ်`->`ဖြစ်`, `စတင်`->`စ`, `အလွန်`->`အရမ်း/တော်တော်`, `မည်သို့ပင်ဖြစ်စေ`->`ဘယ်လိုပဲဖြစ်ဖြစ်`). Drop obvious pronouns (`ငါက/မင်းက/သူက/ငါ့ရဲ့`) via natural Pro-Drop and match scene emotion with particles (`...ကွာ`, `...ဟ`, `...လေ`, `...ပေါ့`, `...တုန်း`, `...နော်`). 100% pure Myanmar Unicode script (ZERO CJK/hybrid typos).',
    `- 4-CATEGORY TERMINOLOGY STANDARD: (1) People/Places: phonetic transliteration only, never literal meaning (\`萧炎 -> ရှောင်ယန်\`); (2) Ranks/Titles: Myanmar cinema standards (${PROMPT_TERMINOLOGY_RANK_EXAMPLES}); (3) Items/Techniques/Everyday: clear natural Burmese (${PROMPT_TERMINOLOGY_ITEM_EXAMPLES}); (4) Honorifics & Social Media: relational terms (\`师兄 -> ဂိုဏ်းတူအစ်ကို\`, \`大小姐 -> သခင်မလေး\`) & natural social CTAs (\`Like, Subscribe, Share လုပ်ပေးကြပါဦး\`).`,
    '- Speaker pronouns (`speakerGender` / `sceneSpeakerHint` / context): `female` => ကျွန်မ/ညီမ/ရှင့်/ဟ; `male` => ကျွန်တော်/ဗျ/ကွာ; `child` => သား/သမီး; `unknown` => omit subject or use `ငါ` (NEVER default to `ကျွန်တော်`).',
    '- Punchy screen readability (<=2 lines via `\\n`, <=44 chars/line). For `onScreenCaption: true`, output clean dialogue ONLY—no `(စာတန်း)` or `[On-Screen]` tags.',
  ].join('\n');

  const contrastiveExamples = [
    'CONTRASTIVE TRANSCREATION PAIRS (Reject ❌ stiff literal translations, use ✅ natural spoken Burmese):',
    '- "你在干什么？" -> ❌ "မင်းက ဘာကို ပြုလုပ်နေတာလဲ။" | ✅ "ဘာလုပ်နေတာလဲ။"',
    '- "我真的受够了！" -> ❌ "ငါက တကယ်ကို လုံလောက်အောင် ခံစားပြီးပြီ။" | ✅ "တော်တော်ကို စိတ်ကုန်နေပြီကွာ။"',
    '- "别管我，快走！" -> ❌ "ငါ့ကို ဂရုမစိုက်နဲ့၊ မြန်မြန်သွား။" | ✅ "ငါ့ကို ထားခဲ့တော့၊ မြန်မြန်ပြေး။"',
    '- "点赞订阅分享" -> ❌ "သဘောကျတာနှိပ်၊ စာရင်းသွင်း၊ မျှဝေ" | ✅ "Like, Subscribe နဲ့ Share လုပ်ပေးကြပါဦး"',
  ].join('\n');

  const fewShotExamples = isSlangMode
    ? [
        'EXAMPLES (follow this exact natural slang tone & gender matching):',
        '1. {"source":"你怎么才回来啊，我等你好久了！","speakerGender":"female"} -> "အခုမှ ပြန်ရောက်လာရလား၊ စောင့်နေတာ ကြာလှပြီဟ!"',
        '2. {"source":"兄弟，别慌，这事包在我身上！","speakerGender":"male"} -> "သားကြီး မလန့်နဲ့၊ ဒီကိစ္စ ငါ့တာဝန်ထားလိုက် အပိုင်ပဲ!"',
        '3. {"source":"别乱动，小心摔倒。","speakerGender":"unknown"} -> "လျှောက်မလှုပ်နဲ့ဦး၊ ချော်လဲမယ်နော်။"',
        '4. {"source":"好饿呀，快给我小鱼干！","onScreenCaption":true,"sceneSpeakerHint":"cat/animal"} -> "ဗိုက်ဆာနေပြီ၊ ငါးခြောက်လေး မြန်မြန်ကျွေးပါဦး!"',
      ].join('\n')
    : [
        'EXAMPLES (follow this exact natural cinema subtitle quality):',
        '1. {"source":"你怎么才回来啊，我等你好久了！","speakerGender":"female"} -> "အခုမှ ပြန်လာရလား၊ ကျွန်မ စောင့်နေတာ ကြာလှပြီ။"',
        '2. {"source":"兄弟，别慌，这事包在我身上！","speakerGender":"male"} -> "စိတ်မပူနဲ့ဗျာ၊ ဒီကိစ္စ ကျွန်တော့်တာဝန်ထားလိုက်။"',
        '3. {"source":"别乱动，小心摔倒。","speakerGender":"unknown"} -> "လျှောက်မလှုပ်နဲ့၊ ချော်လဲဦးမယ်နော်။"',
        '4. {"source":"好饿呀，快给我小鱼干！","onScreenCaption":true,"sceneSpeakerHint":"cat/animal"} -> "ဗိုက်ဆာနေပြီ၊ ငါးခြောက်လေး မြန်မြန်ကျွေးဦး!"',
      ].join('\n');

  return [
    'You are an elite Myanmar subtitle localization director.',
    genreLine,
    outputRule,
    styleRules,
    contrastiveExamples,
    fewShotExamples,
    glossaryBlock,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function loadSavedGeminiKeyConfig(): {
  geminiApiKey: string;
  geminiApiKeyPool: string[];
} {
  let geminiApiKey = '';
  let geminiApiKeyPool: string[] = [];
  try {
    geminiApiKey = (localStorage.getItem('gemini_api_key') || '').trim();
    const rawPool = localStorage.getItem('gemini_api_key_pool_v1');
    if (rawPool) {
      const parsed = JSON.parse(rawPool);
      if (Array.isArray(parsed)) {
        geminiApiKeyPool = parsed
          .map((k) => (typeof k === 'string' ? k.trim() : ''))
          .filter(Boolean);
      }
    }
  } catch {
    // ignore storage errors
  }
  return { geminiApiKey, geminiApiKeyPool };
}

export function loadSavedProviderRoutingMode(): ProviderRoutingMode {
  try {
    const raw = localStorage.getItem('subtitle_provider_routing_mode_v1');
    if (raw === 'gemini_first' || raw === 'groq_openrouter_first' || raw === 'smart_balanced') {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return 'smart_balanced';
}

/**
 * Unified Stage 3 Burmese translation dispatcher via `aiTaskRouter.ts` (`executeBurmeseTranslateTask`):
 * - Phase 5C quality chain ONLY: `gemini-4-hydrogen` -> `gemini-3.8-flash` (`GEMINI_QUALITY_TRANSLATE_MODELS`).
 * - Provider order follows user `providerRoutingMode` (Gemini + Groq pools); no silent downgrade to flash-lite for Stage 3.
 * - Client ~58s / server ~45s timeouts; key rotation on 429/503/504/timeouts with live UI `onProgress`.
 */
async function callServerGeminiWithRetry(
  model: GeminiModelOption,
  systemInstruction: string,
  promptContent: string,
  sourceLang: SourceLanguageType,
  onLog: (message: string, level?: LogLevel) => void,
  label: string,
  shouldAbort?: () => boolean,
  singleLanguageOnly = false,
  onProgress?: (percent: number, subText: string) => void,
  progressPercent = 0
): Promise<GeminiTranslatedItem[]> {
  const routingMode = loadSavedProviderRoutingMode();
  const res = await executeBurmeseTranslateTask({
    geminiModel: model,
    systemInstruction,
    promptContent,
    sourceLang,
    singleLanguageOnly,
    label,
    progressPercent,
    routingMode,
    onLog,
    onProgress,
    shouldAbort,
  });

  onLog(
    `[Stage 3 · ${res.providerUsed.toUpperCase()} · ${res.modelUsed}] ${label} localized ${res.items.length} line(s).`,
    res.providerUsed === 'gemini' ? 'info' : 'warn'
  );
  return res.items as GeminiTranslatedItem[];
}

export interface TranslateBatchesOptions {
  onlyUntranslated?: boolean;
  onlyMissingEnglish?: boolean;
  onlyMissingSlang?: boolean;
  shouldAbort?: () => boolean;
  glossaryEntries?: GlossaryEntry[];
  batchSize?: number;
  interChunkDelaySeconds?: number;
  /** Optional timestamped English visual scene log from MasterAnalysisCache (gives Stage 3 accurate speaker/action/emotion context) */
  visualSceneLog?: string;
}

function sliceVisualSceneContextForBatch(
  visualSceneLog: string | undefined,
  batchStartSec: number,
  batchEndSec: number
): string {
  if (!visualSceneLog || !visualSceneLog.trim()) return '';
  const rawLines = visualSceneLog
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (rawLines.length === 0) return '';

  const winStart = Math.max(0, batchStartSec - 5);
  const winEnd = batchEndSec + 5;
  const matched: string[] = [];

  for (const line of rawLines) {
    // Match `[12.5s–24.0s]` or `[12.5s-24.0s]`
    const secMatch = line.match(/\[\s*(\d+(?:\.\d+)?)s?\s*[-–—]\s*(\d+(?:\.\d+)?)s?\s*\]/);
    if (secMatch) {
      const s = parseFloat(secMatch[1]);
      const e = parseFloat(secMatch[2]);
      if (Number.isFinite(s) && Number.isFinite(e) && e >= winStart && s <= winEnd) {
        matched.push(line);
      }
      continue;
    }
    // Match `[00:12-00:24]` or `[01:02:10–01:02:20]`
    const mmssMatch = line.match(
      /\[\s*(\d{1,2}:\d{2}(?::\d{2})?)\s*[-–—]\s*(\d{1,2}:\d{2}(?::\d{2})?)\s*\]/
    );
    if (mmssMatch) {
      const parseMmss = (tok: string): number => {
        const parts = tok.split(':').map((p) => parseFloat(p));
        if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
        if (parts.length === 2) return parts[0] * 60 + parts[1];
        return 0;
      };
      const s = parseMmss(mmssMatch[1]);
      const e = parseMmss(mmssMatch[2]);
      if (e >= winStart && s <= winEnd) {
        matched.push(line);
      }
    }
  }

  if (matched.length === 0) return '';
  return matched.slice(0, 18).join('\n').slice(0, 3000);
}

/**
 * Translates subtitle segments in configurable quota-optimized chunks via the server-side Gemini endpoint
 * with automatic 10-15s inter-chunk pacing to prevent 1-minute RPM/TPM limits and maximize daily quota.
 */
export async function translateSubtitlesInBatches(
  segments: SubtitleSegment[],
  model: GeminiModelOption,
  genre: TranslationGenre,
  slangMode: boolean,
  targetLanguage: TargetLanguageMode,
  onLog: (message: string, level?: LogLevel) => void,
  onProgress: (percent: number, subText: string) => void,
  onBatchUpdated?: (updatedSegments: SubtitleSegment[]) => void,
  options: TranslateBatchesOptions = {}
): Promise<SubtitleSegment[]> {
  const glossaryEntries = options.glossaryEntries ?? [];
  const episodeSourceLang = detectTranscriptSourceLanguage(segments);
  const isSlangRequested =
    slangMode ||
    genre === 'Myanmar Slang / Street & Youth (မြန်မာဗန်းစကား)' ||
    Boolean(options.onlyMissingSlang);

  // Token-saving 1-language mode when user only wants Myanmar subtitles (cuts output tokens ~45-50%)
  const singleLanguageOnly =
    targetLanguage === 'myanmar' && !options.onlyMissingEnglish;

  const smartDefaultBatchSize = DEFAULT_BATCH_SIZE;
  const requestedBatchSize =
    typeof options.batchSize === 'number' && Number.isFinite(options.batchSize)
      ? Math.round(options.batchSize)
      : undefined;
  const resolvedBatchSize =
    requestedBatchSize !== undefined ? requestedBatchSize : smartDefaultBatchSize;
  const effectiveBatchSize = Math.max(10, Math.min(80, resolvedBatchSize));
  const interChunkDelaySec = Math.max(
    0,
    Math.min(30, Math.round(options.interChunkDelaySeconds ?? 12))
  );

  const systemInstruction = buildSystemInstruction(
    genre,
    isSlangRequested,
    episodeSourceLang,
    glossaryEntries,
    singleLanguageOnly
  );

  const activeGlossaryCount = glossaryEntries.filter(
    (g) => g.originalTerm.trim() && g.myanmarTranslation.trim()
  ).length;

  const pairLabel = singleLanguageOnly
    ? 'မြန်မာ သီးသန့် (Token Diet ~50% Quota ချွေတာမှု)'
    : episodeSourceLang === 'en'
    ? 'မြန်မာ + တရုတ် (中文) [English မူရင်းစာ မထည့်ပါ]'
    : 'မြန်မာ + English [တရုတ် မူရင်းစာ မထည့်ပါ]';

  const geminiParallelWorkers = getGeminiTranslateWorkerCount(model);

  onLog(
    `Gemini Turbo Chunking: ${effectiveBatchSize} lines/chunk · ${geminiParallelWorkers}x key-aware worker(s) · ${interChunkDelaySec}s same-key cooldown · ${pairLabel}${
      activeGlossaryCount > 0 ? ` · ${activeGlossaryCount} Glossary Rule(s)` : ''
    }.`,
    'info'
  );

  const workingSegments: SubtitleSegment[] = segments.map((s) => {
    const resolved = resolveSegmentLanguages(s, isSlangRequested, episodeSourceLang);
    return {
      ...s,
      englishText: episodeSourceLang === 'zh' ? resolved.english || undefined : undefined,
      chineseText: episodeSourceLang === 'en' ? resolved.chinese || undefined : undefined,
      perfectBurmeseText: s.perfectBurmeseText || resolved.perfectMyanmar || undefined,
      slangBurmeseText: s.slangBurmeseText || resolved.slangMyanmar || undefined,
      burmeseText: resolved.myanmar || s.burmeseText,
    };
  });
  const totalBatches = Math.ceil(workingSegments.length / effectiveBatchSize);

  const getLinesNeedingTranslation = (slice: SubtitleSegment[]) =>
    options.onlyMissingSlang
      ? slice.filter((item) => segmentNeedsSlangTranslation(item))
      : options.onlyMissingEnglish
      ? slice.filter((item) =>
          segmentNeedsSecondaryTranslation(item, episodeSourceLang)
        )
      : options.onlyUntranslated
      ? slice.filter(
          (item) =>
            !item.burmeseText.trim() ||
            (isSlangRequested && segmentNeedsSlangTranslation(item)) ||
            (!singleLanguageOnly &&
              (targetLanguage === 'bilingual' || targetLanguage === 'english') &&
              segmentNeedsSecondaryTranslation(item, episodeSourceLang))
        )
      : slice;

  const resolvedWorkerCount = Math.max(
    1,
    Math.min(geminiParallelWorkers, totalBatches)
  );
  let nextBatchCursor = 0;
  let completedBatchCount = 0;
  let fatalBatchError: unknown = null;

  const isBatchRunAborted = () =>
    Boolean(fatalBatchError) || Boolean(options.shouldAbort?.());

  const processSingleBatch = async (batchIdx: number): Promise<void> => {
    if (isBatchRunAborted()) {
      throw new Error('PIPELINE_PAUSED_BY_USER');
    }

    const startIdx = batchIdx * effectiveBatchSize;
    const endIdx = Math.min(startIdx + effectiveBatchSize, workingSegments.length);
    const currentBatch = workingSegments.slice(startIdx, endIdx);

    const linesToTranslate = getLinesNeedingTranslation(currentBatch);

    const batchLabel = `Chunk ${batchIdx + 1}/${totalBatches} (Lines ${currentBatch[0].id}–${
      currentBatch[currentBatch.length - 1].id
    })`;

    if (linesToTranslate.length === 0) {
      completedBatchCount++;
      const pct = Math.round((completedBatchCount / totalBatches) * 100);
      onProgress(pct, `Skipping already translated ${batchLabel}...`);
      onLog(`${batchLabel} already translated — skipping to next checkpoint chunk.`, 'info');
      return;
    }

    const buildPreviousContextLines = (beforeGlobalIdx: number) => {
      const contextStartIdx = Math.max(0, beforeGlobalIdx - CONTEXT_WINDOW_SIZE);
      return workingSegments
        .slice(contextStartIdx, beforeGlobalIdx)
        .filter((item) => item.burmeseText.trim().length > 0 || item.originalText.trim().length > 0)
        .map((item) =>
          singleLanguageOnly
            ? {
                id: item.id,
                s: item.originalText,
                ...(item.burmeseText.trim() ? { m: item.burmeseText } : {}),
              }
            : {
                id: item.id,
                s: item.originalText,
                ...(item.burmeseText.trim() ? { m: item.burmeseText } : {}),
                ...(episodeSourceLang === 'en'
                  ? item.chineseText
                    ? { sec: item.chineseText }
                    : {}
                  : item.englishText
                  ? { sec: item.englishText }
                  : {}),
              }
        );
    };

    const firstUntranslatedGlobalIdx = workingSegments.findIndex(
      (s) => s.id === linesToTranslate[0].id
    );
    const previousContextLines = buildPreviousContextLines(firstUntranslatedGlobalIdx);

    const resolveNearbySceneSpeakerHint = (item: SubtitleSegment): string | undefined => {
      if (item.sceneSpeakerHint?.trim()) return item.sceneSpeakerHint.trim();
      const nearest = workingSegments.find(
        (other) =>
          other.id !== item.id &&
          Boolean(other.sceneSpeakerHint?.trim()) &&
          other.endTime >= item.startTime - 2.0 &&
          other.startTime <= item.endTime + 2.0
      );
      return nearest?.sceneSpeakerHint?.trim() || undefined;
    };

    const batchPayload = linesToTranslate.map((item) => {
      const isVis = item.source === 'visual_ocr' || Boolean(item.isVisualOcr);
      const resolvedHint = resolveNearbySceneSpeakerHint(item);
      const base: {
        id: number;
        source: string;
        my?: string;
        speakerGender?: SpeakerGender;
        onScreenCaption?: boolean;
        sceneSpeakerHint?: string;
      } = options.onlyMissingEnglish
        ? {
            id: item.id,
            source: item.originalText,
            my: item.perfectBurmeseText || item.burmeseText || undefined,
          }
        : {
            id: item.id,
            source: item.originalText,
          };
      if (item.speakerGender && item.speakerGender !== 'unknown') {
        base.speakerGender = item.speakerGender;
      }
      if (isVis) {
        base.onScreenCaption = true;
      }
      if (resolvedHint) {
        base.sceneSpeakerHint = resolvedHint;
      }
      return base;
    });

    const myanmarStyleDesc = isSlangRequested ? 'MYANMAR SLANG' : 'PERFECT SPOKEN MYANMAR';
    const styleDesc = singleLanguageOnly
      ? `${genre} · ${myanmarStyleDesc}`
      : `${genre} · ${myanmarStyleDesc} + ${
          episodeSourceLang === 'en' ? 'CHINESE (中文)' : 'ENGLISH'
        }`;

    const batchMinStartSec =
      linesToTranslate.length > 0
        ? Math.min(...linesToTranslate.map((s) => s.startTime))
        : 0;
    const batchMaxEndSec =
      linesToTranslate.length > 0
        ? Math.max(...linesToTranslate.map((s) => s.endTime))
        : 0;
    const batchVisualSceneContext = sliceVisualSceneContextForBatch(
      options.visualSceneLog,
      batchMinStartSec,
      batchMaxEndSec
    );

    const buildBatchPrompt = (
      payloadItems: typeof batchPayload,
      contextLinesOverride = previousContextLines
    ): string => {
      const promptSections: string[] = [];
      if (contextLinesOverride.length > 0) {
        promptSections.push(
          'PREVIOUS CONTEXT (read-only):',
          JSON.stringify(contextLinesOverride)
        );
      }
      if (batchVisualSceneContext) {
        promptSections.push(
          'VISUAL SCENE CONTEXT (read-only — use for accurate pronouns, speaker gender/age, emotion & physical actions):',
          batchVisualSceneContext
        );
      }

      promptSections.push(
        singleLanguageOnly
          ? `Translate ${payloadItems.length} lines (${myanmarStyleDesc}). JSON array [{id, burmese}]:`
          : `Translate ${payloadItems.length} lines (${styleDesc}). JSON array [{id, burmese, secondary}]:`,
        JSON.stringify(payloadItems)
      );
      return promptSections.join('\n');
    };

    const pct = Math.round((batchIdx / totalBatches) * 100);
    onProgress(pct, `Translating ${batchLabel} (${linesToTranslate.length} lines) with ${model}...`);
    onLog(
      `Sending ${batchLabel} (${linesToTranslate.length} line(s)) to Gemini (${model}) [${styleDesc}]...`,
      'info'
    );

    const applyTranslatedItemsToWorkingSegments = (
      itemsToApply: GeminiTranslatedItem[],
      emitCheckpoint: boolean
    ): number => {
      const translationMap = new Map<number, { burmese: string; secondary: string }>();
      for (const item of itemsToApply) {
        // Coerce string or numeric IDs safely (Groq/OpenRouter JSON outputs often emit `"id": "12"`)
        const numId = Number(item?.id);
        if (Number.isFinite(numId) && numId > 0) {
          const rawBurmese =
            typeof item.burmese === 'string' && item.burmese.trim()
              ? item.burmese.trim()
              : typeof item.slang === 'string'
              ? item.slang.trim()
              : '';
          const rawSecondary =
            typeof item.secondary === 'string' && item.secondary.trim()
              ? item.secondary.trim()
              : episodeSourceLang === 'en'
              ? typeof item.chinese === 'string'
                ? item.chinese.trim()
                : ''
              : typeof item.english === 'string'
              ? item.english.trim()
              : '';

          translationMap.set(numId, {
            burmese: rawBurmese,
            secondary: rawSecondary,
          });
        }
      }

      const stripOnScreenPrefix = (text: string): string =>
        text
          .replace(/^(?:\(\s*စာတန်း\s*\)|\[\s*စာတန်း\s*\]|【\s*စာတန်း\s*】|\[\s*on-?screen\s*\]|\(\s*on-?screen\s*\))\s*[:：\-–—]?\s*/gi, '')
          .trim();

      let newlyMatched = 0;
      for (let i = startIdx; i < endIdx; i++) {
        const seg = workingSegments[i];
        const isVisSeg = seg.source === 'visual_ocr' || Boolean(seg.isVisualOcr);
        const translated = translationMap.get(seg.id);
        if (translated) {
          const cleanBurmese = isVisSeg
            ? stripOnScreenPrefix(translated.burmese)
            : translated.burmese;
          const cleanSecondary = isVisSeg
            ? stripOnScreenPrefix(translated.secondary)
            : translated.secondary;

          if (options.onlyMissingEnglish) {
            if (episodeSourceLang === 'en') {
              seg.chineseText = cleanSecondary || seg.chineseText;
              seg.englishText = undefined;
            } else {
              seg.englishText = cleanSecondary || seg.englishText;
              seg.chineseText = undefined;
            }
            if (!seg.burmeseText.trim() && cleanBurmese) {
              seg.burmeseText = cleanBurmese;
            }
          } else if (isSlangRequested) {
            const nextSlang = cleanBurmese || seg.slangBurmeseText || seg.burmeseText;
            seg.slangBurmeseText = nextSlang;
            seg.burmeseText = nextSlang;
            if (episodeSourceLang === 'en') {
              seg.chineseText = cleanSecondary || seg.chineseText;
              seg.englishText = undefined;
            } else {
              seg.englishText = cleanSecondary || seg.englishText;
              seg.chineseText = undefined;
            }
          } else {
            const nextPerfect = cleanBurmese || seg.perfectBurmeseText || seg.burmeseText;
            seg.perfectBurmeseText = nextPerfect;
            seg.burmeseText = nextPerfect;
            if (episodeSourceLang === 'en') {
              seg.chineseText = cleanSecondary || seg.chineseText;
              seg.englishText = undefined;
            } else {
              seg.englishText = cleanSecondary || seg.englishText;
              seg.chineseText = undefined;
            }
          }

          const cleanResolved = resolveSegmentLanguages(seg, isSlangRequested, episodeSourceLang);
          seg.burmeseText = isVisSeg
            ? stripOnScreenPrefix(cleanResolved.myanmar || seg.burmeseText)
            : cleanResolved.myanmar || seg.burmeseText;
          if (episodeSourceLang === 'en') {
            seg.chineseText = cleanResolved.chinese || seg.chineseText;
            seg.englishText = undefined;
          } else {
            seg.englishText = cleanResolved.english || seg.englishText;
            seg.chineseText = undefined;
          }
          newlyMatched++;
        } else {
          if (isSlangRequested && seg.slangBurmeseText) {
            seg.burmeseText = seg.slangBurmeseText;
          } else if (!isSlangRequested && seg.perfectBurmeseText) {
            seg.burmeseText = seg.perfectBurmeseText;
          }
        }
      }

      if (emitCheckpoint && onBatchUpdated && newlyMatched > 0) {
        onBatchUpdated([...workingSegments]);
      }
      return newlyMatched;
    };

    const shouldSplitSliceOnError = (errMsg: string): boolean => {
      if (errMsg === 'PIPELINE_PAUSED_BY_USER') return false;
      const lower = errMsg.toLowerCase();
      return (
        lower.includes('ai_router_timeout_or_json') ||
        lower.includes('gateway_html_error') ||
        lower.includes('malformed json') ||
        lower.includes('json') ||
        lower.includes('schema') ||
        lower.includes('truncat') ||
        lower.includes('empty') ||
        lower.includes('mismatch') ||
        lower.includes('timed out') ||
        lower.includes('timeout') ||
        errMsg.includes('502') ||
        errMsg.includes('504')
      );
    };

    const translateSliceWithSelfHealing = async (
      slicePayload: typeof batchPayload,
      sliceLabel: string
    ): Promise<number> => {
      if (options.shouldAbort?.()) {
        throw new Error('PIPELINE_PAUSED_BY_USER');
      }
      const firstSliceGlobalIdx = workingSegments.findIndex(
        (s) => s.id === slicePayload[0].id
      );
      const sliceContext =
        firstSliceGlobalIdx >= 0
          ? buildPreviousContextLines(firstSliceGlobalIdx)
          : previousContextLines;
      const expectedIds = new Set(slicePayload.map((item) => item.id));

      let splitNeeded = false;
      let splitReason = '';

      try {
        const translatedItems = await callServerGeminiWithRetry(
          model,
          systemInstruction,
          buildBatchPrompt(slicePayload, sliceContext),
          episodeSourceLang,
          onLog,
          sliceLabel,
          options.shouldAbort,
          singleLanguageOnly,
          onProgress,
          pct
        );

        const validById = new Map<number, GeminiTranslatedItem>();
        if (Array.isArray(translatedItems)) {
          for (const item of translatedItems) {
            const numId = Number(item?.id);
            if (!expectedIds.has(numId)) continue;
            const hasPrimary =
              (typeof item?.burmese === 'string' && item.burmese.trim().length > 0) ||
              (typeof item?.slang === 'string' && item.slang.trim().length > 0);
            const hasSecondary =
              (typeof item?.secondary === 'string' && item.secondary.trim().length > 0) ||
              (typeof item?.english === 'string' && item.english.trim().length > 0) ||
              (typeof item?.chinese === 'string' && item.chinese.trim().length > 0);
            if (options.onlyMissingEnglish ? hasSecondary : hasPrimary) {
              validById.set(numId, { ...item, id: numId });
            }
          }
        }

        if (
          validById.size < slicePayload.length &&
          slicePayload.length > MIN_SELF_HEAL_SPLIT_FLOOR
        ) {
          splitNeeded = true;
          splitReason = `missing/mismatched line count (${validById.size}/${slicePayload.length})`;
        } else {
          // Merge validated results strictly in original index order via workingSegments[startIdx..endIdx]
          const orderedItems = slicePayload
            .map((p) => validById.get(p.id))
            .filter((it): it is GeminiTranslatedItem => Boolean(it));
          return applyTranslatedItemsToWorkingSegments(orderedItems, true);
        }
      } catch (sliceErr) {
        const errMsg = sliceErr instanceof Error ? sliceErr.message : String(sliceErr);
        if (errMsg === 'PIPELINE_PAUSED_BY_USER') {
          throw sliceErr;
        }
        if (
          slicePayload.length > MIN_SELF_HEAL_SPLIT_FLOOR &&
          shouldSplitSliceOnError(errMsg)
        ) {
          splitNeeded = true;
          splitReason = errMsg.slice(0, 120);
        } else {
          throw sliceErr;
        }
      }

      if (splitNeeded && slicePayload.length > MIN_SELF_HEAL_SPLIT_FLOOR) {
        const mid = Math.ceil(slicePayload.length / 2);
        const leftHalf = slicePayload.slice(0, mid);
        const rightHalf = slicePayload.slice(mid);
        onProgress(
          pct,
          `⚡ ${sliceLabel} · Self-Heal Split (${leftHalf.length} + ${rightHalf.length} lines)...`
        );
        onLog(
          `[Stage3 Self-Heal Split] ${sliceLabel} (${slicePayload.length}L) splitting sequentially into ${leftHalf.length}+${rightHalf.length} (${splitReason})...`,
          'warn'
        );
        // Sequential execution (no Promise.all) to protect Free Tier RPM/TPM
        const leftMatched = await translateSliceWithSelfHealing(
          leftHalf,
          `${sliceLabel} [1/2 · ${leftHalf.length}L]`
        );
        const rightMatched = await translateSliceWithSelfHealing(
          rightHalf,
          `${sliceLabel} [2/2 · ${rightHalf.length}L]`
        );
        return leftMatched + rightMatched;
      }

      return 0;
    };

    let matchedCount = await translateSliceWithSelfHealing(batchPayload, batchLabel);

    // Automatic missing-line repair if any line IDs were omitted from this batch
    const stillMissingPayload = batchPayload.filter((p) => {
      const seg = workingSegments.find((w) => w.id === p.id);
      if (!seg) return false;
      if (options.onlyMissingSlang) return segmentNeedsSlangTranslation(seg);
      if (options.onlyMissingEnglish) return segmentNeedsSecondaryTranslation(seg, episodeSourceLang);
      return !seg.burmeseText.trim();
    });

    if (stillMissingPayload.length > 0 && stillMissingPayload.length < batchPayload.length && !options.shouldAbort?.()) {
      onProgress(
        pct,
        `🔧 Auto-Repair: Retrying ${stillMissingPayload.length} missing line(s) in ${batchLabel}...`
      );
      if (interChunkDelaySec > 0) {
        await applySmartInterBatchPacing({
          profile: 'burmese_translate',
          sameKeyCooldownSeconds: Math.min(4, interChunkDelaySec),
          nextLabel: `${batchLabel} [Missing-Line Repair]`,
          progressPercent: pct,
          onLog,
          onProgress,
          shouldAbort: options.shouldAbort,
        });
      }
      onLog(
        `[Auto-Repair] ${stillMissingPayload.length} line(s) were skipped in ${batchLabel}. Retrying missing lines automatically...`,
        'warn'
      );
      try {
        const repairItems = await callServerGeminiWithRetry(
          model,
          systemInstruction,
          buildBatchPrompt(stillMissingPayload),
          episodeSourceLang,
          onLog,
          `${batchLabel} [Missing-Line Repair]`,
          options.shouldAbort,
          singleLanguageOnly,
          onProgress,
          pct
        );
        matchedCount += applyTranslatedItemsToWorkingSegments(repairItems, true);
      } catch (repairErr) {
        const repairMsg = repairErr instanceof Error ? repairErr.message : String(repairErr);
        if (repairMsg === 'PIPELINE_PAUSED_BY_USER') {
          throw repairErr;
        }
        onLog(`[Auto-Repair] Deferred ${stillMissingPayload.length} line(s) to next resume: ${repairMsg}`, 'warn');
      }
    }

    onLog(
      `${batchLabel} complete: localized ${Math.min(matchedCount, linesToTranslate.length)}/${linesToTranslate.length} lines (${
        singleLanguageOnly
          ? 'Myanmar Only'
          : episodeSourceLang === 'en'
          ? 'Myanmar + Chinese 中文'
          : 'Myanmar + English'
      }).`,
      'success'
    );

    completedBatchCount++;
    if (onBatchUpdated) {
      onBatchUpdated([...workingSegments]);
    }

  };

  const runTranslationWorker = async (workerIndex: number) => {
    if (workerIndex > 0) {
      await abortableSleep(workerIndex * 1_500, options.shouldAbort);
    }
    while (true) {
      if (isBatchRunAborted()) return;
      const idx = nextBatchCursor++;
      if (idx >= totalBatches) break;
      try {
        await processSingleBatch(idx);
      } catch (err) {
        if (!fatalBatchError) {
          fatalBatchError = err;
        }
        return;
      }
    }
  };

  await Promise.all(
    Array.from({ length: resolvedWorkerCount }, (_, workerIndex) =>
      runTranslationWorker(workerIndex)
    )
  );

  if (fatalBatchError) {
    throw fatalBatchError;
  }

  // Targeted 1-pass Pure Burmese Foreign-Script Cleanup Guard:
  // Catches any stray CJK/Hanzi/Kana/Hangul or untranslated English phrase leaks and rewrites ONLY those lines via Gemini.
  if (!options.onlyMissingEnglish && !options.shouldAbort?.()) {
    const segmentHasBurmeseLeak = (seg: SubtitleSegment): boolean => {
      const fields = [seg.burmeseText, seg.perfectBurmeseText, seg.slangBurmeseText];
      return fields.some(
        (text) => Boolean(text?.trim()) && hasForeignScriptLeak(text!, glossaryEntries)
      );
    };
    const leakedSegments = workingSegments.filter(segmentHasBurmeseLeak);

    if (leakedSegments.length > 0) {
      onLog(
        `[Pure Burmese Guard] Detected ${leakedSegments.length} line(s) with stray CJK/foreign script leaks — running 1 fast targeted Gemini cleanup pass...`,
        'warn'
      );
      onProgress(
        97,
        `✨ Pure Burmese Guard: Cleaning ${leakedSegments.length} leaked line(s) via Gemini...`
      );

      const cleanupSystemInstruction = [
        buildSystemInstruction(genre, isSlangRequested, episodeSourceLang, glossaryEntries, true),
        'CRITICAL CLEANUP TASK: Each input item had stray Chinese/CJK/Japanese/Korean, untranslated English words, or Latin letters glued inside Myanmar words (hybrid typos like `ကittenဆရာ` / `ကittenစာ` → rewrite as natural pure Burmese e.g. `ကြောင်ဆရာ` / `ကြောင်စာ`) in `currentDraft`. Match the tone and pronouns of `prevLine` / `nextLine` (read-only context) and rewrite ONLY `burmese` for each `id` in 100% pure, natural spoken Myanmar script with ZERO foreign-script leaks, preserving Glossary spellings.',
      ].join('\n\n');

      const CLEANUP_SLICE_SIZE = 25;
      let totalCleaned = 0;

      for (let cIdx = 0; cIdx < leakedSegments.length; cIdx += CLEANUP_SLICE_SIZE) {
        if (options.shouldAbort?.()) break;
        const slice = leakedSegments.slice(cIdx, cIdx + CLEANUP_SLICE_SIZE);
        const cleanupPayload = slice.map((seg) => {
          const globalIdx = workingSegments.findIndex((w) => w.id === seg.id);
          const prevSeg = globalIdx > 0 ? workingSegments[globalIdx - 1] : null;
          const nextSeg =
            globalIdx >= 0 && globalIdx < workingSegments.length - 1
              ? workingSegments[globalIdx + 1]
              : null;
          return {
            id: seg.id,
            source: seg.originalText,
            currentDraft: seg.burmeseText,
            ...(prevSeg
              ? {
                  prevLine: {
                    s: prevSeg.originalText,
                    ...(prevSeg.burmeseText?.trim() ? { m: prevSeg.burmeseText } : {}),
                  },
                }
              : {}),
            ...(nextSeg
              ? {
                  nextLine: {
                    s: nextSeg.originalText,
                    ...(nextSeg.burmeseText?.trim() ? { m: nextSeg.burmeseText } : {}),
                  },
                }
              : {}),
            ...(seg.speakerGender && seg.speakerGender !== 'unknown'
              ? { speakerGender: seg.speakerGender }
              : {}),
            ...(seg.sceneSpeakerHint ? { sceneSpeakerHint: seg.sceneSpeakerHint } : {}),
          };
        });
        const cleanupPrompt = [
          `REWRITE ${cleanupPayload.length} LEAKED SUBTITLE LINES INTO 100% PURE NATURAL SPOKEN BURMESE (ZERO CJK/ENGLISH LEAKS).`,
          'Return ONLY a JSON array with `id` and `burmese`:',
          JSON.stringify(cleanupPayload),
        ].join('\n');

        const cleanupModel: GeminiModelOption = resolveSupportedGeminiTranslationModel(model);

        try {
          const cleanupRes = await executeBurmeseTranslateTask({
            geminiModel: cleanupModel,
            systemInstruction: cleanupSystemInstruction,
            promptContent: cleanupPrompt,
            sourceLang: episodeSourceLang,
            singleLanguageOnly: true,
            label: `Pure Burmese Cleanup (${cIdx + 1}-${Math.min(
              leakedSegments.length,
              cIdx + CLEANUP_SLICE_SIZE
            )}/${leakedSegments.length})`,
            progressPercent: 98,
            routingMode: 'gemini_first',
            geminiOnlyIfConfigured: true,
            onLog,
            onProgress,
            shouldAbort: options.shouldAbort,
          });

          const stripOnScreenPrefix = (text: string): string =>
            text
              .replace(
                /^(?:\(\s*စာတန်း\s*\)|\[\s*စာတန်း\s*\]|【\s*စာတန်း\s*】|\[\s*on-?screen\s*\]|\(\s*on-?screen\s*\))\s*[:：\-–—]?\s*/gi,
                ''
              )
              .trim();

          for (const item of cleanupRes.items) {
            const numId = Number(item?.id);
            const cleanedText = typeof item?.burmese === 'string' ? item.burmese.trim() : '';
            if (!Number.isFinite(numId) || !cleanedText) continue;
            const targetSeg = workingSegments.find((w) => w.id === numId);
            if (!targetSeg) continue;
            const isVis = targetSeg.source === 'visual_ocr' || Boolean(targetSeg.isVisualOcr);
            const finalText = isVis ? stripOnScreenPrefix(cleanedText) : cleanedText;
            if (!finalText) continue;
            targetSeg.burmeseText = finalText;
            if (isSlangRequested) {
              targetSeg.slangBurmeseText = finalText;
            } else {
              targetSeg.perfectBurmeseText = finalText;
            }
            totalCleaned++;
          }
        } catch (cleanupErr) {
          const cMsg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
          if (cMsg === 'PIPELINE_PAUSED_BY_USER') {
            throw cleanupErr;
          }
          onLog(
            `[Pure Burmese Guard] Cleanup slice skipped (${cMsg.slice(0, 140)}) — keeping existing draft.`,
            'warn'
          );
        }
      }

      if (totalCleaned > 0) {
        if (onBatchUpdated) {
          onBatchUpdated([...workingSegments]);
        }
        onLog(
          `[Pure Burmese Guard] Cleaned ${totalCleaned}/${leakedSegments.length} leaked line(s) into pure natural spoken Burmese.`,
          'success'
        );
      }
    }
  }

  onProgress(
    100,
    `Localized all ${workingSegments.length} subtitle lines (${
      isSlangRequested ? 'Myanmar Slang' : 'Perfect Myanmar'
    }${
      singleLanguageOnly
        ? ''
        : ` + ${episodeSourceLang === 'en' ? 'Chinese 中文' : 'English'}`
    }).`
  );
  return workingSegments;
}

/**
 * Re-translates a single subtitle line into the 2 target languages (Myanmar + English for Chinese source,
 * or Myanmar + Chinese for English source) using surrounding lines as read-only context.
 */
export async function retranslateSingleSubtitleLine(
  targetId: number,
  allSegments: SubtitleSegment[],
  model: GeminiModelOption,
  genre: TranslationGenre,
  slangMode: boolean,
  _targetLanguage: TargetLanguageMode,
  forceSlang: boolean,
  glossaryEntries: GlossaryEntry[],
  onLog: (message: string, level?: LogLevel) => void
): Promise<{
  burmese: string;
  perfectBurmese?: string;
  slangBurmese?: string;
  english?: string;
  chinese?: string;
}> {
  const targetIndex = allSegments.findIndex((s) => s.id === targetId);
  if (targetIndex === -1) {
    throw new Error(`Subtitle line #${targetId} not found.`);
  }

  const episodeSourceLang = detectTranscriptSourceLanguage(allSegments);
  const targetSegment = allSegments[targetIndex];
  const effectiveSlang = forceSlang || slangMode;
  const systemInstruction = buildSystemInstruction(
    genre,
    effectiveSlang,
    episodeSourceLang,
    glossaryEntries
  );

  const prevContext = allSegments
    .slice(Math.max(0, targetIndex - 3), targetIndex)
    .map((s) => ({
      id: s.id,
      source: s.originalText,
      burmese: s.burmeseText,
      secondary: episodeSourceLang === 'en' ? s.chineseText : s.englishText,
    }));

  const nextContext = allSegments
    .slice(targetIndex + 1, Math.min(allSegments.length, targetIndex + 3))
    .map((s) => ({
      id: s.id,
      source: s.originalText,
      burmese: s.burmeseText,
      secondary: episodeSourceLang === 'en' ? s.chineseText : s.englishText,
    }));

  const secondaryName =
    episodeSourceLang === 'en' ? 'SIMPLIFIED CHINESE (简体中文)' : 'FLUENT ENGLISH';

  const instructionHeader = effectiveSlang
    ? `RE-TRANSLATE THIS SINGLE LINE INTO 2 LANGUAGES ONLY: EXPRESSIVE SPOKEN MYANMAR SLANG (မြန်မာဗန်းစကား — no literary endings) AND ${secondaryName}, matching the surrounding pronouns & active Glossary:`
    : `RE-TRANSLATE THIS SINGLE LINE INTO 2 LANGUAGES ONLY: CONCISE NATURAL SPOKEN MYANMAR (no textbook stiffness) AND ${secondaryName}, matching the surrounding pronouns & active Glossary:`;

  const prompt = [
    'SURROUNDING DIALOGUE CONTEXT (Read-Only for tone, honorific & pronoun continuity):',
    JSON.stringify({ previousLines: prevContext, followingLines: nextContext }, null, 2),
    '',
    instructionHeader,
    JSON.stringify(
      [
        {
          id: targetSegment.id,
          source: targetSegment.originalText,
          currentAttempt: targetSegment.burmeseText || undefined,
          ...(targetSegment.speakerGender && targetSegment.speakerGender !== 'unknown'
            ? { speakerGender: targetSegment.speakerGender }
            : {}),
          ...(targetSegment.sceneSpeakerHint
            ? { sceneSpeakerHint: targetSegment.sceneSpeakerHint }
            : {}),
        },
      ],
      null,
      2
    ),
  ].join('\n');

  onLog(
    `Re-translating line #${targetId} via ${model} (${
      effectiveSlang ? 'Myanmar Slang' : 'Perfect Myanmar'
    } + ${episodeSourceLang === 'en' ? 'Chinese 中文' : 'English'})...`,
    'info'
  );

  const items = await callServerGeminiWithRetry(
    model,
    systemInstruction,
    prompt,
    episodeSourceLang,
    onLog,
    `Line #${targetId}`
  );

  const found = items.find((i) => Number(i.id) === targetId) ?? items[0];
  if (!found || (!found.burmese && !found.secondary && !found.slang && !found.english && !found.chinese)) {
    throw new Error(`AI did not return a translation for line #${targetId}.`);
  }

  const burmeseText = (found.burmese || found.slang || '').trim();
  const secondaryText = (
    found.secondary ||
    (episodeSourceLang === 'en' ? found.chinese : found.english) ||
    ''
  ).trim();

  onLog(
    `Line #${targetId} re-translated (${effectiveSlang ? 'Myanmar Slang' : 'Perfect Myanmar'} + ${
      episodeSourceLang === 'en' ? 'Chinese 中文' : 'English'
    }).`,
    'success'
  );
  return {
    burmese: burmeseText,
    perfectBurmese: effectiveSlang ? targetSegment.perfectBurmeseText : burmeseText,
    slangBurmese: effectiveSlang ? burmeseText : targetSegment.slangBurmeseText,
    english: episodeSourceLang === 'zh' ? secondaryText : undefined,
    chinese: episodeSourceLang === 'en' ? secondaryText : undefined,
  };
}

/**
 * Automatically extracts recurring character names, honorifics, titles, and special terms.
 * Offloads to Groq Free Text Pool first to preserve Gemini daily quota, falling back to
 * Gemini's Vision/General bucket (`gemini-3.6-flash` -> `gemini-3.5-flash-lite`) if needed.
 */
export async function extractGlossaryFromTranscript(
  segments: SubtitleSegment[],
  genre: TranslationGenre,
  onLog: (message: string, level?: LogLevel) => void
): Promise<Array<Omit<GlossaryEntry, 'id'>>> {
  if (segments.length === 0) {
    throw new Error('No transcript lines available to analyze.');
  }

  // Sample up to 250 lines across the transcript so even full-length movies fit cleanly
  const sampledLines = segments
    .slice(0, 250)
    .map((s) => `[#${s.id}] ${s.originalText}`)
    .join('\n');

  onLog(
    `[AI Router · Glossary] Analyzing ${Math.min(
      segments.length,
      250
    )} transcript lines (Groq → Gemini) to auto-detect character names & terms...`,
    'info'
  );

  const systemInstruction = [
    'You are an expert Myanmar (Burmese) subtitle localization Continuity Editor & Series Bible Curator.',
    `Genre context: ${genre}.`,
    'Analyze the provided subtitle transcript and extract recurring character names, honorifics/titles, sects/ranks, items/techniques/slang, or key locations.',
    'Follow this 4-CATEGORY TERMINOLOGY STANDARD strictly for every `myanmarTranslation`:',
    '1. People & Places: Phonetic Burmese transliteration only — do NOT translate literal meaning (e.g., `萧炎 -> ရှောင်ယန်`).',
    `2. Ranks & Titles: Standard Myanmar drama terms (e.g., ${PROMPT_TERMINOLOGY_RANK_EXAMPLES}).`,
    `3. Items, Techniques & Everyday Nouns: Natural meaningful Burmese (e.g., ${PROMPT_TERMINOLOGY_ITEM_EXAMPLES}).`,
    '4. Honorifics & Chinese Slang/Social Terms: Natural spoken Burmese equivalents matching speaker relationship (e.g., `师兄 -> ဂိုဏ်းတူအစ်ကို`, `大小姐 -> သခင်မလေး`), avoiding stiff literal textbook phrasing.',
    'Return ONLY a valid JSON array of objects (no markdown fences, no commentary), each containing:',
    '- "originalTerm": exact name, title, or special term from the transcript',
    '- "myanmarTranslation": clean Burmese localization following the 4 categories above',
    '- "pronounNote": concise character role & Burmese pronoun rule (e.g., "Male lead - uses ငါ/မင်း with peers, ကျွန်တော်/ဆရာ with elders")',
  ].join('\n');

  const res = await executeGeneralTextTask({
    systemInstruction,
    message: `Extract key character names, titles, and recurring special terms from this transcript:\n\n${sampledLines}`,
    temperature: 0.2,
    label: 'Auto-Glossary Extraction',
    onLog,
  });

  const rawEntries = parseJsonArrayFromLlmText<Record<string, unknown>>(res.text);
  const entries = rawEntries
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      originalTerm: String(item.originalTerm ?? item.term ?? '').trim(),
      myanmarTranslation: String(item.myanmarTranslation ?? item.burmese ?? '').trim(),
      pronounNote: String(item.pronounNote ?? item.note ?? '').trim(),
    }))
    .filter((e) => e.originalTerm && e.myanmarTranslation);

  onLog(
    `[${res.providerUsed.toUpperCase()} · ${res.modelUsed}] Auto-detected ${entries.length} character name(s) and key term(s) from transcript.`,
    'success'
  );
  return entries;
}

export class RateLimitGracefulPauseError extends Error {
  public readonly completedChunks: number;
  public readonly totalChunks: number;
  public readonly segments: SubtitleSegment[];
  public readonly rawReason: string;

  constructor(params: {
    completedChunks: number;
    totalChunks: number;
    segments: SubtitleSegment[];
    rawReason: string;
  }) {
    super(
      `PIPELINE_PAUSED_RATE_LIMIT: Checkpoint saved at chunk ${params.completedChunks}/${params.totalChunks} (${params.segments.length} lines). ${params.rawReason}`
    );
    this.name = 'RateLimitGracefulPauseError';
    this.completedChunks = params.completedChunks;
    this.totalChunks = params.totalChunks;
    this.segments = params.segments;
    this.rawReason = params.rawReason;
  }
}

function isRateLimitErrorMessage(msg: string): boolean {
  const lower = (msg || '').toLowerCase();
  return (
    lower.includes('429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota') ||
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('too many requests')
  );
}

export interface GeminiAudioTranscribeOptions {
  startChunkIndex?: number;
  existingSegments?: SubtitleSegment[];
  onChunkCompleted?: (completedChunksCount: number, accumulatedSegments: SubtitleSegment[]) => void;
  onActiveGeminiKeySwitched?: (newActiveKey: string, keyIndex: number, poolSize: number) => void;
  onGracefulPause?: (info: {
    completedChunks: number;
    totalChunks: number;
    segments: SubtitleSegment[];
    reason: string;
  }) => void;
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
  groqFallback?: {
    groqApiKey: string;
    whisperModel: WhisperModelOption;
    languageHint?: string;
    glossaryEntries?: GlossaryEntry[];
    prompt?: string;
  };
}

/**
 * Primary Stage 2 Speech-to-Text Engine with Dynamic Fallback Intelligence:
 * - Tracks per-key health & rate-limit cooldowns across the user's Gemini BYOK Key Pool.
 * - On HTTP 429 per chunk, immediately marks the limited key in cooldown and automatically
 *   rotates to the next healthy Gemini API key in the pool (persisting the new active key).
 * - If all Gemini keys hit 429, attempts a brief smart cooldown wait (if retry window <= 20s),
 *   then seamlessly falls back to Groq Whisper if configured.
 * - If all keys & fallbacks remain rate-limited, saves a resume-ready checkpoint at the exact
 *   chunk boundary and gracefully pauses via `RateLimitGracefulPauseError` instead of failing.
 */
export async function transcribeAudioChunksWithGemini(
  chunks: ExtractedAudioChunk[],
  _model: GeminiModelOption,
  onLog: (message: string, level?: LogLevel) => void,
  onProgress: (percent: number, subText: string) => void,
  options: GeminiAudioTranscribeOptions = {}
): Promise<SubtitleSegment[]> {
  const groqPrimaryKey = options.groqFallback?.groqApiKey || '';
  const groqPreferredModel: WhisperModelOption =
    options.groqFallback?.whisperModel || 'whisper-large-v3';

  if (!hasSavedGroqApiKey(groqPrimaryKey)) {
    throw new Error(
      'STAGE_POOL_EXHAUSTED [Groq Audio STT (whisper-large-v3 -> whisper-large-v3-turbo)]: Stage 1 Audio STT (0% Gemini Quota) အတွက် Groq API Key ထည့်သွင်းထားခြင်း မရှိပါ။ Settings တွင် Groq API Key (gsk_...) ထည့်သွင်းပြီး Resume နှိပ်ပါ။ (No Groq API key configured for Stage 1 Audio STT. Add a Groq API key and click Resume.)'
    );
  }

  const startChunkIndex = options.startChunkIndex ?? 0;
  const interChunkDelaySec = Math.max(
    0,
    Math.min(30, Math.round(options.interChunkDelaySeconds ?? 12))
  );
  const allSegments: SubtitleSegment[] = options.existingSegments
    ? [...options.existingSegments]
    : [];
  let globalId = allSegments.length + 1;

  if (startChunkIndex > 0 && startChunkIndex < chunks.length) {
    onLog(
      `Resuming Stage 1/2A Audio STT (Groq Dedicated) from chunk ${startChunkIndex + 1} of ${chunks.length} (${allSegments.length} lines already saved)...`,
      'info'
    );
  }
  onLog(
    `Stage 1/2A Engine: Groq Dedicated Audio STT [whisper-large-v3 -> whisper-large-v3-turbo] (0% Gemini Quota used) · ${chunks.length} audio chunk(s)${
      chunks.length > 1 && interChunkDelaySec > 0
        ? ` · ${interChunkDelaySec}s Quota-Saver Cooldown`
        : ''
    }.`,
    'info'
  );

  for (let chunkIndex = startChunkIndex; chunkIndex < chunks.length; chunkIndex++) {
    if (options.shouldAbort?.()) {
      throw new Error('PIPELINE_PAUSED_BY_USER');
    }

    const chunk = chunks[chunkIndex];
    const sizeMb = (chunk.sizeBytes / (1024 * 1024)).toFixed(2);
    const offsetSeconds =
      typeof chunk.startOffsetSeconds === 'number'
        ? chunk.startOffsetSeconds
        : chunks
            .slice(0, chunkIndex)
            .reduce((acc, prev) => acc + Math.max(1, prev.durationSeconds ?? 180), 0);
    const chunkLabel = `Audio Chunk ${chunkIndex + 1}/${chunks.length} (${chunk.filename})`;
    const progressStart = Math.round((chunkIndex / chunks.length) * 100);

    onProgress(
      progressStart,
      `Groq Audio STT: Transcribing chunk ${chunkIndex + 1} of ${chunks.length} (${chunk.filename}, ${sizeMb} MB)...`
    );

    const rawHint = options.groqFallback?.languageHint;
    const explicitLangHint =
      rawHint === 'zh' || rawHint === 'en' ? rawHint : undefined;
    const inferredLanguageHint =
      explicitLangHint ||
      (allSegments.length > 0 ? detectTranscriptSourceLanguage(allSegments) : undefined);
    const whisperPrompt =
      options.groqFallback?.prompt ||
      buildWhisperSttPrompt(inferredLanguageHint, options.groqFallback?.glossaryEntries);

    let chunkSegments: Array<{
      start: number;
      end: number;
      text: string;
      speakerGender?: SpeakerGender;
    }> | null = null;
    const usedEngineLabel = 'Groq Whisper (whisper-large-v3 -> whisper-large-v3-turbo)';

    try {
      chunkSegments = await transcribeSingleAudioChunkWithGroq(
        chunk,
        groqPrimaryKey,
        groqPreferredModel,
        onLog,
        options.shouldAbort,
        inferredLanguageHint,
        whisperPrompt
      );
    } catch (groqErr) {
      const groqMsg = groqErr instanceof Error ? groqErr.message : String(groqErr);
      if (groqMsg === 'PIPELINE_PAUSED_BY_USER') {
        throw groqErr;
      }
      if (options.onChunkCompleted) {
        options.onChunkCompleted(chunkIndex, [...allSegments]);
      }
      if (groqMsg.includes('STAGE_POOL_EXHAUSTED') || isRateLimitErrorMessage(groqMsg)) {
        options.onGracefulPause?.({
          completedChunks: chunkIndex,
          totalChunks: chunks.length,
          segments: [...allSegments],
          reason: groqMsg,
        });
        throw new RateLimitGracefulPauseError({
          completedChunks: chunkIndex,
          totalChunks: chunks.length,
          segments: [...allSegments],
          rawReason: groqMsg,
        });
      }
      throw new Error(`Groq Audio STT failed on ${chunkLabel}: ${groqMsg}`);
    }

    const prevGlobalEndSec =
      allSegments.length > 0 ? allSegments[allSegments.length - 1].endTime : undefined;
    const cleanChunkSegments: RawTranscriptSegment[] = chunkSegments
      .map((seg) => ({
        start: Math.max(0, Number(seg.start) || 0),
        end: Math.max((Number(seg.start) || 0) + 0.2, Number(seg.end) || (Number(seg.start) || 0) + 1.5),
        text: (seg.text || '').trim(),
        ...(seg.speakerGender ? { speakerGender: seg.speakerGender } : {}),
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
        ...(seg.speakerGender ? { speakerGender: seg.speakerGender } : {}),
      });
      addedForChunk++;
    }

    onLog(
      `Chunk ${chunkIndex + 1}/${chunks.length} complete via ${usedEngineLabel}: extracted ${addedForChunk} subtitle lines.`,
      'success'
    );

    if (options.onChunkCompleted) {
      options.onChunkCompleted(chunkIndex + 1, [...allSegments]);
    }

    // Pace next Gemini Audio STT chunk with a live abortable countdown to avoid 1-min RPM/TPM limit
    const hasMoreChunks = chunkIndex < chunks.length - 1;
    if (hasMoreChunks && interChunkDelaySec > 0) {
      const pctAfterChunk = Math.round(((chunkIndex + 1) / chunks.length) * 100);
      onLog(
        `[Gemini Audio Quota-Saver] Cooling down ${interChunkDelaySec}s before Chunk ${chunkIndex + 2}/${chunks.length} to prevent 1-min API limit...`,
        'info'
      );
      for (let secLeft = interChunkDelaySec; secLeft > 0; secLeft--) {
        if (options.shouldAbort?.()) {
          throw new Error('PIPELINE_PAUSED_BY_USER');
        }
        onProgress(
          pctAfterChunk,
          `⏳ Gemini Audio STT Cooldown: ${secLeft}s ကျန် (Chunk ${chunkIndex + 2}/${chunks.length} မပို့မီ 1-min limit ကာကွယ်နေသည်)...`
        );
        await abortableSleep(1000, options.shouldAbort);
      }
    }
  }

  const cleanedSegments = cleanWhisperRepeatLoopSegments(allSegments, onLog);
  onProgress(
    100,
    `Transcribed ${cleanedSegments.length} total subtitle segments across ${chunks.length} chunk(s) via Groq Audio STT.`
  );
  return cleanedSegments;
}
