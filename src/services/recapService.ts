import type {
  RecapAspectTemplate,
  RecapBrandingPayload,
  RecapDeliveryStyle,
  RecapLogoPosition,
  RecapRenderStreamEvent,
  RecapRenderSubtitleMode,
  RecapSegment,
  RecapStreamEvent,
  RecapVisionSceneLogEntry,
  RecapVisualAnalysisMode,
  RecapVoiceId,
} from '../types/recap';
import {
  getVideoFingerprint,
  type GeminiModelOption,
  type MasterAnalysisCache,
  type OverlayDisplayMode,
  type OverlayStyleConfig,
  type SubtitleSegment,
} from '../types/subtitle';
import type { EpisodeContinuityPromptContext } from '../types/episode';
import { resolveSupportedGeminiModel } from '../config/aiModels';
import { snapSegmentsToSpeechVAD } from '../utils/audioVadSync';
import {
  abortableSleep,
  executeBurmeseTranslateTask,
  loadGeminiKeysOrdered,
  loadGitHubTokensOrdered,
  loadGroqKeysOrdered,
} from './aiTaskRouter';
import { extractAndChunkAudio } from './ffmpegService';
import { transcribeAudioChunksWithGroq } from './groqService';
import {
  segmentsToVisualOcrCaptions,
  streamExtractOnScreenDialogueFromVideo,
} from './visionOcrService';
import { mergeAudioAndVisualDialogue } from '../utils/dialogueMergeEngine';

export const RECAP_CHUNK_DURATION_SEC = 120; // 2-minute chunks for raw video multimodal upload
export const RECAP_TEXT_CHUNK_DURATION_SEC = 240; // 4-minute chunks for text/scene-log Master Cache script writer (~50% less Gemini RPD + smoother continuity)

export interface RichClientSrtItem {
  startTime: number;
  endTime: number;
  originalText: string;
  burmeseText?: string;
  source?: 'audio' | 'visual_ocr';
  isVisualOcr?: boolean;
  speakerGender?: string;
  speakerHint?: string;
  sceneSpeakerHint?: string;
}

export interface GenerateRecapScriptOptions {
  videoFile: File | null;
  workspaceSegments?: SubtitleSegment[];
  customSrtText?: string;
  /**
   * Slice 3: Unified MasterAnalysisCache ("Extract Once, Use Everywhere")
   */
  masterAnalysisCache?: MasterAnalysisCache | null;
  onUpdateMasterCache?: (
    patch: Partial<MasterAnalysisCache>,
    explicitFile?: File | null
  ) => void;
  /**
   * Slice 3 Direction B (Recap -> Subtitle): Syncs extracted source segments
   * (Audio STT + Spatial Vision OCR with xPct/yPct) into original workspace segments
   * when original workspace segments are empty/untranslated.
   */
  onSyncWorkspaceSourceSegments?: (segments: SubtitleSegment[]) => void;
  /**
   * Visual Analysis Mode:
   * - 'dense_storyboard': 1-Pass Unified Master Vision (6-Panel 1.5s/2.0s + Spatial OCR + Scene Log Cache)
   * - 'srt_only': Fast SRT/Workspace subtitle & Stage 2B OCR mode
   */
  visualAnalysisMode?: RecapVisualAnalysisMode;
  /**
   * Optional pre-cached Vision Scene Logs from component state
   */
  cachedVisionSceneLogs?: RecapVisionSceneLogEntry[];
  /**
   * When true, forces Pass 1 Vision Analysis to re-run and refresh the Vision Scene Log cache
   */
  forceRefreshVisionCache?: boolean;
  /** Legacy flag kept for backward compatibility */
  includeVisualStoryboards?: boolean;
  /** Optional Resume support: start from a specific 0-based chunkIndex */
  startFromChunkIndex?: number;
  /** Optional existing segments when resuming from an earlier chunk */
  initialSegments?: RecapSegment[];
  /** Optional existing character names when resuming from an earlier chunk */
  initialCharacterNames?: string[];
  geminiApiKey?: string;
  geminiApiKeyPool?: string[];
  groqApiKey?: string;
  groqApiKeyPool?: string[];
  preferredModel?: string;
  glossaryContext?: string;
  /** Optional Smart 10-Minute Part Mode continuity context from previous episode parts */
  episodeContinuity?: EpisodeContinuityPromptContext;
  signal?: AbortSignal;
  onEvent?: (event: RecapStreamEvent) => void;
}

export interface GenerateRecapScriptResult {
  segments: RecapSegment[];
  modelUsed: string;
  totalChunks: number;
  characterNames: string[];
  visionSceneLogs: RecapVisionSceneLogEntry[];
  usedCachedVisionLogs: boolean;
}

interface SceneBeat {
  beatId: number;
  sourceStart: number;
  sourceEnd: number;
  items: RichClientSrtItem[];
  promptBlock: string;
}

/**
 * Slice 3 Helper: Slices a timestamped MasterAnalysisCache `visualSceneLog`
 * (e.g. `[10.0s–16.0s] Male lead in black suit...`) into 2-minute chunk entries.
 */
export function sliceVisualSceneLogForChunks(
  fullSceneLog: string,
  chunkBoundaries: Array<{ chunkStart: number; chunkEnd: number }>,
  mode: RecapVisualAnalysisMode = 'dense_storyboard',
  modelUsed = 'master-cache/gpt-4.1-unified'
): RecapVisionSceneLogEntry[] {
  const trimmed = (fullSceneLog || '').trim();
  if (!trimmed || chunkBoundaries.length === 0) return [];

  const rawLines = trimmed
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const parsedLines = rawLines.map((line) => {
    const match = line.match(
      /\[?\s*(\d+(?:\.\d+)?)s?\s*(?:[–—-]|to)\s*(\d+(?:\.\d+)?)s?\s*\]?/i
    );
    if (match) {
      return {
        start: Number(match[1]) || 0,
        end: Number(match[2]) || Number(match[1]) || 0,
        line,
      };
    }
    return {
      start: -1,
      end: -1,
      line,
    };
  });

  return chunkBoundaries.map(({ chunkStart, chunkEnd }, chunkIndex) => {
    const matching = parsedLines.filter(
      (item) =>
        item.start >= 0 &&
        item.end >= chunkStart - 1 &&
        item.start <= chunkEnd + 1
    );
    const untimed = parsedLines.filter((item) => item.start < 0);
    const chosenLines =
      matching.length > 0
        ? matching.map((m) => m.line)
        : untimed.length > 0
        ? untimed.map((u) => u.line)
        : rawLines;

    return {
      chunkIndex,
      chunkStart,
      chunkEnd,
      sceneLogText: chosenLines.join('\n'),
      modelUsed,
      mode,
      fromCache: true,
    };
  });
}

// ============================================================================
// TWO-PASS VISION SCENE LOG CACHE (IN-MEMORY + SESSIONSTORAGE)
// ============================================================================

const inMemoryVisionLogCache = new Map<string, RecapVisionSceneLogEntry[]>();

export function buildVisionCacheKey(
  videoFile: File | null,
  mode: RecapVisualAnalysisMode = 'dense_storyboard'
): string {
  if (!videoFile) return '';
  return `recap_v2_vision_${videoFile.name}_${videoFile.size}_${mode}`;
}

export function getCachedVisionSceneLogs(
  videoFile: File | null,
  mode: RecapVisualAnalysisMode = 'dense_storyboard'
): RecapVisionSceneLogEntry[] {
  if (!videoFile || mode === 'srt_only') return [];
  const key = buildVisionCacheKey(videoFile, mode);
  if (!key) return [];

  const mem = inMemoryVisionLogCache.get(key);
  if (mem && mem.length > 0) {
    return mem;
  }

  try {
    const raw = sessionStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        inMemoryVisionLogCache.set(key, parsed);
        return parsed;
      }
    }
  } catch {
    // Ignore storage parse error
  }
  return [];
}

export function saveCachedVisionSceneLogs(
  videoFile: File | null,
  mode: RecapVisualAnalysisMode,
  entries: RecapVisionSceneLogEntry[]
): void {
  if (!videoFile || mode === 'srt_only') return;
  const key = buildVisionCacheKey(videoFile, mode);
  if (!key) return;
  const sorted = [...entries].sort((a, b) => a.chunkIndex - b.chunkIndex);
  inMemoryVisionLogCache.set(key, sorted);
  try {
    sessionStorage.setItem(key, JSON.stringify(sorted));
  } catch {
    // Ignore sessionStorage quota errors
  }
}

export function clearCachedVisionSceneLogs(videoFile?: File | null): void {
  if (!videoFile) {
    inMemoryVisionLogCache.clear();
    return;
  }
  const prefix = `recap_v2_vision_${videoFile.name}_${videoFile.size}_`;
  for (const k of Array.from(inMemoryVisionLogCache.keys())) {
    if (k.startsWith(prefix)) {
      inMemoryVisionLogCache.delete(k);
    }
  }
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith(prefix)) {
        sessionStorage.removeItem(k);
      }
    }
  } catch {
    // Ignore
  }
}

function isPlayableVideoFile(file: File | null): file is File {
  if (!file) return false;
  if (file.type && file.type.startsWith('video/')) return true;
  return /\.(mp4|mkv|mov|webm|avi|m4v)$/i.test(file.name || '');
}

function mergeDistinctKeys(
  primary?: string,
  pool?: string[],
  fallbackStorageKeys: string[] = []
): { primaryKey: string; poolKeys: string[] } {
  const ordered: string[] = [];
  const add = (k?: string) => {
    const trimmed = (k || '').trim();
    if (trimmed && !ordered.includes(trimmed)) {
      ordered.push(trimmed);
    }
  };
  add(primary);
  if (Array.isArray(pool)) {
    for (const k of pool) add(k);
  }
  for (const k of fallbackStorageKeys) {
    add(k);
  }
  return {
    primaryKey: ordered[0] || '',
    poolKeys: ordered,
  };
}

/**
 * V2 Strict Spoken Burmese Sanitizer:
 * - Strips banned endings/words (`~တာပေါ့`, `~ဗျ`, `~ဗျာ`, `~ရှာတယ်`, `~ပါတော့သည်`, `~ဖြစ်သည်`, `~၏`, `သူမ`)
 * - Removes narrator opinions, moralizing, and meta-reactions (`ရယ်ရတယ်နော်`, `ချစ်ဖို့ကောင်းနေတာပဲနော်`, etc.)
 * - Caps each beat to at most 2 punchy sentences.
 */
export function enforceSpokenBurmeseRecapStyle(rawText: string): string {
  let text = (rawText || '').trim();
  if (!text) return '';

  text = text
    // Strip forbidden narrator meta-reactions & opinions
    .replace(/ရယ်ရတယ်နော်[။၊\s]*/g, '')
    .replace(/ချစ်ဖို့ကောင်းနေတာပဲနော်[။၊\s]*/g, '')
    .replace(/ချစ်ဖို့ကောင်းလိုက်တာနော်[။၊\s]*/g, '')
    .replace(/တကယ့်ကို\s*ရယ်ချင်စရာပါပဲ[။၊\s]*/g, '')
    .replace(/ပျော်စရာမြင်ကွင်းလေးနဲ့ပဲ\s*ပြီးဆုံးသွားခဲ့ပါတော့တယ်/g, 'အဆုံးသတ်သွားတော့တယ်')
    .replace(/သနားစရာကောင်းပြီး\s*/g, '')
    .replace(/လောကကြီးမှာ[^၊။]*[၊။]\s*/g, '')
    // Replace banned pronoun "သူမ"
    .replace(/သူမရဲ့/g, 'သူ့ရဲ့')
    .replace(/သူမကို/g, 'သူ့ကို')
    .replace(/သူမက/g, 'သူက')
    .replace(/သူမဟာ/g, 'သူဟာ')
    .replace(/သူမ/g, 'သူ')
    // Replace literary/banned endings into natural spoken Burmese WITHOUT forcing "~ပါတယ်။"
    .replace(/သောကြောင့်/g, 'တာကြောင့်')
    .replace(/သဖြင့်/g, 'တဲ့အတွက်')
    .replace(/မည်ဖြစ်သည်/g, 'တော့မှာပဲ')
    .replace(/ဖြစ်လေသည်/g, 'ဖြစ်သွားတယ်')
    .replace(/ပါတော့သည်/g, 'တော့တယ်')
    .replace(/လေတော့သည်/g, 'တော့တယ်')
    .replace(/ဖြစ်သည်(?=[။\s]|$)/g, 'ဖြစ်တယ်')
    .replace(/ခဲ့သည်(?=[။\s]|$)/g, 'ခဲ့တယ်')
    .replace(/လိုက်သည်(?=[။\s]|$)/g, 'လိုက်တယ်')
    .replace(/နေသည်(?=[။\s]|$)/g, 'နေတယ်')
    .replace(/သွားသည်(?=[။\s]|$)/g, 'သွားတယ်')
    .replace(/လာသည်(?=[။\s]|$)/g, 'လာတယ်')
    .replace(/ရသည်(?=[။\s]|$)/g, 'ရတယ်')
    .replace(/သိရသည်(?=[။\s]|$)/g, 'သိလိုက်ရတယ်')
    .replace(/ပြောသည်(?=[။\s]|$)/g, 'ပြောလိုက်တယ်')
    .replace(/ဆိုသည်(?=[။\s]|$)/g, 'ဆိုတယ်')
    .replace(/၏(?=[။၊\s]|$)/g, 'ရဲ့')
    // Replace banned colloquial filler endings ("~တာပေါ့", "~ဗျ", "~ဗျာ", "~ရှာတယ်")
    // without forcing stiff "~ပါတယ်။" endings
    .replace(/နေခဲ့တာပေါ့/g, 'နေခဲ့တယ်')
    .replace(/လိုက်တာပေါ့/g, 'လိုက်တယ်')
    .replace(/သွားတာပေါ့/g, 'သွားတယ်')
    .replace(/ခဲ့တာပေါ့/g, 'ခဲ့တယ်')
    .replace(/ဖြစ်တာပေါ့/g, 'ဖြစ်သွားတယ်')
    .replace(/တာပေါ့ဗျာ/g, 'တယ်')
    .replace(/တာပေါ့ဗျ/g, 'တယ်')
    .replace(/တာပေါ့နော်/g, 'တယ်')
    .replace(/တာပေါ့(?=[။၊\s]|$)/g, 'တယ်')
    .replace(/ပေါ့ဗျာ(?=[။၊\s]|$)/g, 'တယ်')
    .replace(/ပေါ့ဗျ(?=[။၊\s]|$)/g, 'တယ်')
    .replace(/ခင်ဗျာ(?=[။၊\s]|$)/g, '')
    .replace(/ဗျာ(?=[။၊\s]|$)/g, '')
    .replace(/ဗျ(?=[။၊\s]|$)/g, '')
    .replace(/ရှာပါတယ်/g, 'လိုက်တယ်')
    .replace(/ရှာတော့တယ်/g, 'တော့တယ်')
    .replace(/ရှာတယ်/g, 'တယ်')
    .replace(/\s+/g, ' ')
    .trim();

  // Enforce max 2 sentences per beat while preserving natural spoken endings
  // (~တယ်။, ~လိုက်တယ်။, ~တော့တယ်။, ~သွားရော။, ~လိုက်ရော။, ~နေတာ။, ~ဖြစ်သွားပြီ။, ~မဟုတ်ဘူး။, ~ပဲ။)
  const sentences = text
    .split(/([။!?]+)/)
    .reduce<string[]>((acc, part) => {
      if (!part.trim()) return acc;
      if (/^[။!?]+$/.test(part)) {
        if (acc.length > 0) acc[acc.length - 1] += '။';
      } else {
        acc.push(part.trim());
      }
      return acc;
    }, []);
  if (sentences.length > 2) {
    text = sentences.slice(0, 2).join(' ');
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (text && !/[။!?]$/.test(text)) {
    text = `${text}။`;
  }

  return text;
}

function resolveClientStoryArcRole(
  chunkIndex: number,
  totalChunks: number
): {
  roleTag: 'OPENING_HOOK' | 'BODY_ESCALATION' | 'CLIMAX_ENDING';
  roleInstruction: string;
} {
  if (chunkIndex === 0 && totalChunks === 1) {
    return {
      roleTag: 'OPENING_HOOK',
      roleInstruction:
        'STORY ARC ROLE: [OPENING_HOOK + COMPLETE_SHORT_ARC] — Open Beat #1 with a direct, vivid action/setting hook (NO narrator greeting), build the conflict across 7s–9s atomic beats (24–32 Burmese words max per beat), and finish the final beat with the concrete ending action on screen (ZERO moralizing or narrator commentary).',
    };
  }
  if (chunkIndex === 0) {
    return {
      roleTag: 'OPENING_HOOK',
      roleInstruction:
        'STORY ARC ROLE: [OPENING_HOOK] (First 2-Minute Chunk) — Open Beat #1 immediately with the concrete scene action and characters in crisp spoken Burmese (အပြောစကား). Do NOT conclude the movie at the end of this chunk.',
    };
  }
  if (chunkIndex === totalChunks - 1) {
    return {
      roleTag: 'CLIMAX_ENDING',
      roleInstruction:
        'STORY ARC ROLE: [CLIMAX_ENDING] (Final 2-Minute Chunk) — Continue seamlessly from PREVIOUS CHUNK NARRATION CONTEXT. Deliver the final climax and end on the exact final action shown on screen/SRT (NEVER add a moral lesson or "ပျော်စရာမြင်ကွင်းလေးနဲ့ပဲ ပြီးဆုံးသွားခဲ့ပါတော့တယ်").',
    };
  }
  return {
    roleTag: 'BODY_ESCALATION',
    roleInstruction:
      'STORY ARC ROLE: [BODY_ESCALATION] (Middle Continuation Chunk) — Continue 100% seamlessly from PREVIOUS CHUNK NARRATION CONTEXT. Escalate the conflict, plot twists, and character actions in tight 7s–9s atomic beats (24–32 words max per beat).',
  };
}

/**
 * V2 Atomic Beat Grouper:
 * Pre-groups a 2-minute chunk's subtitle + Stage 2B Vision OCR items into 7s–9s atomic Scene Beats
 * (~14–16 beats per 2-minute chunk, ~18–26 beats for a 3-minute video) with exact `sourceStart` and `sourceEnd`.
 */
function buildSceneBeatsForChunk(
  chunkSrtItems: RichClientSrtItem[],
  chunkStart: number,
  chunkEnd: number
): SceneBeat[] {
  const chunkDur = Math.max(8, chunkEnd - chunkStart);
  const targetBeatCount = Math.max(
    2,
    Math.min(18, Math.round(chunkDur / 8.0))
  );

  // If no subtitles exist in this chunk, create evenly spaced 8-second atomic visual beats
  if (chunkSrtItems.length === 0) {
    const step = chunkDur / targetBeatCount;
    const visualBeats: SceneBeat[] = [];
    for (let idx = 0; idx < targetBeatCount; idx++) {
      const sStart = Number((chunkStart + idx * step).toFixed(2));
      const sEnd = Number(
        Math.min(chunkEnd, chunkStart + (idx + 1) * step).toFixed(2)
      );
      visualBeats.push({
        beatId: idx + 1,
        sourceStart: sStart,
        sourceEnd: sEnd,
        items: [],
        promptBlock: `[SCENE BEAT #${idx + 1} | ${sStart}s – ${sEnd}s]\n  • (Visual Scene Action in [${sStart}s-${sEnd}s] — refer to Visual Scene Log)`,
      });
    }
    return visualBeats;
  }

  const sorted = [...chunkSrtItems].sort((a, b) => a.startTime - b.startTime);
  const effectiveBeatCount = Math.max(
    1,
    Math.min(targetBeatCount, sorted.length)
  );
  const targetLinesPerBeat = Math.max(
    1,
    Math.ceil(sorted.length / effectiveBeatCount)
  );
  const targetBeatDurationSec = chunkDur / effectiveBeatCount;

  const rawGroups: RichClientSrtItem[][] = [];
  let currentGroup: RichClientSrtItem[] = [];
  let currentGroupStart = Math.max(chunkStart, sorted[0].startTime);

  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i];
    currentGroup.push(item);

    const remainingItems = sorted.length - 1 - i;
    const remainingBeatsNeeded = effectiveBeatCount - rawGroups.length - 1;
    const elapsedInBeat = item.endTime - currentGroupStart;
    const nextItemGap =
      i + 1 < sorted.length ? sorted[i + 1].startTime - item.endTime : 0;

    const shouldCloseBeat =
      remainingBeatsNeeded > 0 &&
      remainingItems >= remainingBeatsNeeded &&
      (currentGroup.length >= targetLinesPerBeat ||
        (elapsedInBeat >= targetBeatDurationSec * 0.8 && nextItemGap >= 0.45) ||
        elapsedInBeat >= targetBeatDurationSec * 1.15);

    if (shouldCloseBeat) {
      rawGroups.push(currentGroup);
      currentGroup = [];
      if (i + 1 < sorted.length) {
        currentGroupStart = Math.max(chunkStart, sorted[i + 1].startTime);
      }
    }
  }
  if (currentGroup.length > 0) {
    rawGroups.push(currentGroup);
  }

  return rawGroups.map((group, idx) => {
    const rawStart = Math.max(chunkStart, group[0].startTime);
    const rawEnd = Math.min(
      chunkEnd,
      Math.max(rawStart + 2.0, group[group.length - 1].endTime)
    );
    const sourceStart = Number(rawStart.toFixed(2));
    const sourceEnd = Number(rawEnd.toFixed(2));

    const linesText = group
      .map((item) => {
        const s = Math.max(chunkStart, item.startTime).toFixed(1);
        const e = Math.min(chunkEnd, item.endTime).toFixed(1);
        const isOcr = item.isVisualOcr || item.source === 'visual_ocr';
        const tags: string[] = [isOcr ? 'On-Screen OCR' : 'Audio'];
        if (item.speakerGender && item.speakerGender !== 'unknown') {
          tags.push(`Voice:${item.speakerGender}`);
        }
        if (item.sceneSpeakerHint) {
          tags.push(`Scene:${item.sceneSpeakerHint}`);
        }
        if (item.speakerHint) {
          tags.push(`Speaker:${item.speakerHint}`);
        }
        const combinedText =
          item.burmeseText &&
          item.originalText &&
          item.burmeseText !== item.originalText
            ? `${item.originalText} | ${item.burmeseText}`
            : item.burmeseText || item.originalText;
        return `  • [${s}s-${e}s] (${tags.join(', ')}) ${combinedText}`;
      })
      .join('\n');

    return {
      beatId: idx + 1,
      sourceStart,
      sourceEnd,
      items: group,
      promptBlock: `[SCENE BEAT #${idx + 1} | ${sourceStart}s – ${sourceEnd}s]\n${linesText}`,
    };
  });
}

/**
 * Extracts character/speaker hints from the chunk's SRT items so continuity is tracked.
 */
function harvestCharacterHintsFromChunk(items: RichClientSrtItem[]): string[] {
  const hints = new Set<string>();
  for (const item of items) {
    if (item.speakerHint && item.speakerHint.trim().length <= 40) {
      hints.add(item.speakerHint.trim());
    }
    if (item.sceneSpeakerHint && item.sceneSpeakerHint.trim().length <= 40) {
      hints.add(item.sceneSpeakerHint.trim());
    }
  }
  return Array.from(hints).slice(0, 12);
}

/**
 * LAYER 1 (PRIMARY FOR SRT-ONLY OR CACHED VISION LOG + SRT FUSION):
 * Uses `executeBurmeseTranslateTask` from `src/services/aiTaskRouter.ts` with V2 Atomic Beat rules,
 * 24–32 word cap per beat, 3 Few-Shot Burmese examples, and Pass 1 Cached Vision Scene Log fusion.
 */
async function generateChunkViaAiTaskRouter(params: {
  chunkIndex: number;
  totalChunks: number;
  chunkStart: number;
  chunkEnd: number;
  sceneBeats: SceneBeat[];
  visionSceneLog?: string;
  startSegmentId: number;
  glossaryContext?: string;
  establishedCharacters: string[];
  recentNarrations: string[];
  preferredModel?: string;
  progressPct: number;
  signal?: AbortSignal;
  onEvent?: (event: RecapStreamEvent) => void;
}): Promise<{
  segments: RecapSegment[];
  modelUsed: string;
}> {
  const {
    chunkIndex,
    totalChunks,
    chunkStart,
    chunkEnd,
    sceneBeats,
    visionSceneLog,
    startSegmentId,
    glossaryContext,
    establishedCharacters,
    recentNarrations,
    preferredModel,
    progressPct,
    signal,
    onEvent,
  } = params;

  const { roleTag, roleInstruction } = resolveClientStoryArcRole(
    chunkIndex,
    totalChunks
  );

  const systemInstruction = [
    `Role: You are an Elite Burmese Movie Recap Scriptwriter & Visual Storyteller (Recap Studio V2 — Tight Cinema Pacing, Zero-Fluff Spoken Burmese / အပြောစကား).`,
    ``,
    `Task: For EACH Atomic Scene Beat (id: 1 to ${sceneBeats.length}) below, fuse the [PLOT GROUND TRUTH — DIALOGUE & OCR] and [CACHED VISUAL SCENE LOG] into ONE crisp, 7s–9s third-person Burmese Movie Recap beat.`,
    ``,
    `STRICT V2 ATOMIC BEAT & WORD-BUDGET RULES:`,
    `1. 24–32 Burmese Words MAX Per Beat (1 to 2 Punchy Sentences MAX):`,
    `   - Every beat MUST be 1 to 2 punchy sentences MAX (24 to 32 Burmese words maximum). NEVER write 3-sentence paragraphs!`,
    `   - Keep total script length around ~700–760 Burmese words per 3 minutes of video so 1.3x–1.4x Edge-TTS narration sits at ~90%–95% of the video duration (NEVER longer than the video).`,
    `2. SRT IS PLOT GROUND TRUTH + VISUAL SCENE LOG IS VISUAL TEXTURE:`,
    `   - NEVER invent reasons, motives, or twists that contradict the SRT dialogue/captions.`,
    `   - Fuse concrete visual gags, props, costumes, and reactions from the Visual Scene Log directly with what the characters say in the SRT.`,
    `3. STRICT NEGATIVE CONSTRAINT — ZERO NARRATOR OPINIONS, MORALS, OR FLUFF:`,
    `   - NEVER insert narrator commentary, rhetorical questions, or moral lessons ("ရယ်ရတယ်နော်", "ချစ်ဖို့ကောင်းနေတာပဲနော်", "လောကကြီးမှာ...", "သနားစရာကောင်းပြီး...", "တကယ့်ကို ရယ်ချင်စရာပါပဲ", "ပျော်စရာမြင်ကွင်းလေးနဲ့ပဲ ပြီးဆုံးသွားခဲ့ပါတော့တယ်").`,
    `   - STRICTLY BANNED ENDINGS & WORDS: NEVER use "~တာပေါ့", "~ဗျ", "~ဗျာ", "~ရှာတယ်", "~ပါတော့သည်", "~ဖြစ်သည်", "~၏", or "သူမ".`,
    `   - Use natural, varied everyday spoken Burmese storytelling endings (avoid repeating stiff "~ပါတယ်။" on every sentence): "~တယ်။", "~လိုက်တယ်။", "~တော့တယ်။", "~သွားရော။", "~လိုက်ရော။", "~နေတာ။", "~ဖြစ်သွားပြီ။", "~မဟုတ်ဘူး။", "~ပဲ။", "~ခဲ့တယ်။".`,
    `4. 3 CONCISE FEW-SHOT BURMESE BEAT EXAMPLES (MODEL YOUR PACING & TONE ON THESE):`,
    `   - Example Beat A (Visual Gag + Dialogue Fusion, 26 words):`,
    `     "ရွှေရောင်ဝတ်စုံနဲ့ ဘုရင်ကြီးက ခွေးစကားပြန်စက် တပ်ထားတဲ့ ခွေးလေးရဲ့ မကျေမနပ် ဟောင်သံကို ကြားတော့ ချက်ချင်း မျက်နှာပျက်သွားရော။ အနားက အစောင့်တွေကတော့ ဘာလုပ်ရမှန်းမသိဘဲ အံ့ဩတကြီး ဝိုင်းကြည့်နေကြတော့တယ်။"`,
    `   - Example Beat B (Fast Action + Prop Detail, 25 words):`,
    `     "အဲဒီအချိန်မှာပဲ ဧရာမကြောင်ကြီးက နံရံကို ဖောက်ထွက်လာလို့ သူတို့နှစ်ယောက်လုံး ရွှေရောင်လွန်ပူကြီးကို ဆွဲပြီး အနောက်ဘက်တံခါးဆီ အမြန်ဆုံး ထွက်ပြေးသွားကြတယ်။"`,
    `   - Example Beat C (Plot Reveal from SRT Ground Truth, 27 words):`,
    `     "တကယ်တော့ ဒီလျှို့ဝှက်မြေပုံက အတုဖြစ်နေပြီး သူ့ရဲ့ လုပ်ဖော်ကိုင်ဖက်ကိုယ်တိုင်က ရန်သူ့လက်ထဲ တိတ်တဆိတ် ရောင်းစားခဲ့တယ်ဆိုတာ သူ သိလိုက်ရတော့တယ်။"`,
    `5. Exact Beat Count (1 Narration Object per Scene Beat ID):`,
    `   - Return exactly ${sceneBeats.length} JSON objects in a JSON array: [{"id": 1, "burmese": "..."}, ...] where "id" matches SCENE BEAT #1 .. #${sceneBeats.length}.`,
  ].join('\n');

  const promptContent = [
    `=== CHUNK ${chunkIndex + 1} OF ${totalChunks} | TIMELINE: ${chunkStart.toFixed(1)}s to ${chunkEnd.toFixed(1)}s | ROLE: [${roleTag}] ===`,
    roleInstruction,
    ``,
    glossaryContext
      ? `=== CHARACTER & TERM GLOSSARY ===\n${glossaryContext}\n`
      : '',
    establishedCharacters.length > 0
      ? `=== ESTABLISHED CHARACTERS FROM PREVIOUS CHUNKS ===\n${establishedCharacters.join(', ')}\n`
      : '',
    recentNarrations.length > 0
      ? `=== PREVIOUS CHUNK NARRATION CONTEXT (Continue seamlessly without repeating) ===\n${recentNarrations.join('\n')}\n`
      : '',
    visionSceneLog && visionSceneLog.trim()
      ? `=== PASS 1 CACHED VISUAL SCENE LOG (CONCRETE COSTUMES, PROPS, FACIAL EXPRESSIONS & VISUAL GAGS) ===\n${visionSceneLog.trim()}\n`
      : '',
    `=== PLOT GROUND TRUTH — ATOMIC SCENE BEATS (${sceneBeats.length} BEATS · 24–32 BURMESE WORDS MAX PER BEAT) ===`,
    sceneBeats.map((b) => b.promptBlock).join('\n\n'),
  ]
    .filter(Boolean)
    .join('\n');

  const resolvedGeminiModel: GeminiModelOption =
    resolveSupportedGeminiModel(preferredModel);

  const routerRes = await executeBurmeseTranslateTask({
    geminiModel: resolvedGeminiModel,
    systemInstruction,
    promptContent,
    sourceLang: 'zh',
    singleLanguageOnly: true,
    label: `Recap Chunk ${chunkIndex + 1}/${totalChunks}`,
    progressPercent: progressPct,
    signal,
    onProgress: (_pct, subText) => {
      onEvent?.({
        type: 'progress',
        pct: progressPct,
        message: subText,
      });
    },
  });

  const byId = new Map<number, string>();
  routerRes.items.forEach((item, idx) => {
    const cleanText = enforceSpokenBurmeseRecapStyle(item.burmese || '');
    if (!cleanText) return;
    const numericId = Number(item.id);
    if (Number.isFinite(numericId) && numericId >= 1 && !byId.has(numericId)) {
      byId.set(numericId, cleanText);
    } else if (!byId.has(idx + 1)) {
      byId.set(idx + 1, cleanText);
    }
  });

  const segments: RecapSegment[] = [];
  let nextId = startSegmentId;

  for (let i = 0; i < sceneBeats.length; i++) {
    const beat = sceneBeats[i];
    const matchedText =
      byId.get(beat.beatId) ||
      (routerRes.items[i]?.burmese
        ? enforceSpokenBurmeseRecapStyle(routerRes.items[i].burmese)
        : '');
    if (matchedText) {
      segments.push({
        id: nextId++,
        sourceStart: beat.sourceStart,
        sourceEnd: beat.sourceEnd,
        text: matchedText,
      });
    }
  }

  if (segments.length === 0 && routerRes.items.length > 0) {
    const step = (chunkEnd - chunkStart) / routerRes.items.length;
    routerRes.items.forEach((item, idx) => {
      const cleanText = enforceSpokenBurmeseRecapStyle(item.burmese || '');
      if (!cleanText) return;
      const sStart = Number((chunkStart + idx * step).toFixed(2));
      const sEnd = Number(
        Math.min(chunkEnd, sStart + Math.max(2, step)).toFixed(2)
      );
      segments.push({
        id: nextId++,
        sourceStart: sStart,
        sourceEnd: sEnd,
        text: cleanText,
      });
    });
  }

  if (segments.length === 0) {
    throw new Error('Empty recap segments returned from AI router');
  }

  return {
    segments,
    modelUsed: `${routerRes.providerUsed}/${routerRes.modelUsed}`,
  };
}

/**
 * Parse raw .srt string into RichClientSrtItem[] on the client so chunk-by-chunk
 * requests can slice it cleanly by [chunkStart, chunkEnd].
 */
export function parseRawSrtToRichItems(srtText: string): RichClientSrtItem[] {
  if (!srtText || !srtText.trim()) return [];
  const blocks = srtText
    .replace(/\r\n/g, '\n')
    .trim()
    .split(/\n\s*\n/);

  const parseTimestamp = (raw: string): number => {
    const clean = raw.trim().replace(',', '.');
    const parts = clean.split(':');
    if (parts.length === 3) {
      return (
        (Number(parts[0]) || 0) * 3600 +
        (Number(parts[1]) || 0) * 60 +
        (Number(parts[2]) || 0)
      );
    }
    if (parts.length === 2) {
      return (Number(parts[0]) || 0) * 60 + (Number(parts[1]) || 0);
    }
    return Number(clean) || 0;
  };

  const items: RichClientSrtItem[] = [];
  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) continue;
    const timeLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeLineIdx === -1) continue;
    const [startRaw, endRaw] = lines[timeLineIdx].split('-->');
    const startTime = parseTimestamp(startRaw || '00:00:00,000');
    const endTime = parseTimestamp(endRaw || '00:00:02,000');
    const text = lines.slice(timeLineIdx + 1).join(' ');
    if (text) {
      items.push({
        startTime,
        endTime: Math.max(endTime, startTime + 0.5),
        originalText: text,
        source: 'audio',
      });
    }
  }
  return items;
}

/**
 * Probes video duration quickly in the browser without extracting frames.
 */
async function probeBrowserVideoDurationSec(
  videoFile: File,
  fallbackSec: number
): Promise<number> {
  const objectUrl = URL.createObjectURL(videoFile);
  const video = document.createElement('video');
  video.preload = 'metadata';
  video.muted = true;
  try {
    const dur = await new Promise<number>((resolve) => {
      const timer = window.setTimeout(() => resolve(fallbackSec), 6000);
      video.onloadedmetadata = () => {
        window.clearTimeout(timer);
        resolve(
          Number.isFinite(video.duration) && video.duration > 1
            ? video.duration
            : fallbackSec
        );
      };
      video.onerror = () => {
        window.clearTimeout(timer);
        resolve(fallbackSec);
      };
      video.src = objectUrl;
    });
    return dur;
  } finally {
    try {
      video.removeAttribute('src');
      video.load();
    } catch {
      // Ignore
    }
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * LAYER 2 (SERVER MULTIMODAL / PASS 2 SCRIPT WRITER CHUNK CALL WITH AUTO-RETRY):
 * Calls `POST /api/recap/generate-chunk` with automatic retry if a 429 rate-limit or transient timeout occurs.
 */
async function callServerRecapChunkWithRetry(params: {
  payload: Record<string, unknown>;
  chunkIndex: number;
  totalChunks: number;
  progressPct: number;
  signal?: AbortSignal;
  onEvent?: (event: RecapStreamEvent) => void;
}): Promise<{
  segments: RecapSegment[];
  characterNames?: string[];
  modelUsed?: string;
}> {
  const { payload, chunkIndex, totalChunks, progressPct, signal, onEvent } =
    params;
  let lastErrorMsg = `Chunk ${chunkIndex + 1}/${totalChunks} failed`;

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const response = await fetch('/api/recap/generate-chunk', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal,
    });

    const rawText = await response.text().catch(() => '');
    let parsedBody: any = null;
    try {
      parsedBody = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsedBody = null;
    }

    if (response.ok && parsedBody && Array.isArray(parsedBody.segments)) {
      return {
        segments: parsedBody.segments.map((s: RecapSegment) => ({
          ...s,
          text: enforceSpokenBurmeseRecapStyle(s.text),
        })),
        characterNames: parsedBody.characterNames,
        modelUsed: parsedBody.modelUsed,
      };
    }

    const isHtmlGateway =
      rawText.trim().startsWith('<') ||
      /^<!doctype\s+html/i.test(rawText.trim());
    lastErrorMsg =
      parsedBody?.error ||
      (isHtmlGateway
        ? `Server gateway timeout (HTTP ${response.status}) on Chunk ${chunkIndex + 1}/${totalChunks}.`
        : rawText.slice(0, 220)) ||
      `Chunk ${chunkIndex + 1}/${totalChunks} failed (HTTP ${response.status})`;

    const isRetryable429OrTransient =
      attempt === 1 &&
      (response.status === 429 ||
        response.status >= 500 ||
        /429|rate.?limit|resource_exhausted|quota|timeout/i.test(lastErrorMsg));

    if (isRetryable429OrTransient) {
      const waitSec = 10;
      for (let s = waitSec; s > 0; s--) {
        if (signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        onEvent?.({
          type: 'progress',
          pct: progressPct,
          message: `⏳ Chunk ${chunkIndex + 1}/${totalChunks}: API Rate-Limit Cooldown စောင့်ပြီး ပြန်ကြိုးစားနေသည် (${s}s)...`,
        });
        await abortableSleep(1000, undefined, signal);
      }
      continue;
    }

    break;
  }

  throw new Error(lastErrorMsg);
}

/**
 * Recap Studio V2 — Two-Pass Vision Cache + 3-Layer Unbreakable Burmese Movie Recap Script Generator.
 *
 * UPGRADE 1: User-Selectable Visual Analysis Mode + Adaptive 2.5s Dense Storyboard + Vision Cache:
 * - `'dense_storyboard'`: Extracts High-Res 3x3 Storyboard Contact Sheets (JPEG 0.85, top timestamp strip outside frame)
 *   using Adaptive Frame Density (<=5 min: 2.5s/frame; 5–15 min: 4.0s/frame; >15 min: 6.0s/frame, or Ultra 2.5s).
 * - `'light_video_1_5fps'`: Uploads video via 8 MB chunked uploader (`/api/recap/upload-chunk`), converts each 2-minute chunk
 *   via Native FFmpeg to lightweight muted 480p, 1.5fps MP4 (`-an -vf "fps=1.5,scale=-2:480" -crf 28`), and sends to Gemini Multimodal.
 * - `'srt_only'`: Uses existing workspace subtitles & Stage 2B OCR captions when no video is loaded or SRT Only is chosen.
 *
 * TWO-PASS VISION CACHE (`Pass 1 -> Vision Scene Log` -> `Pass 2 -> Script Writer`):
 * - Pass 1 generates & caches a concise timestamped Visual Scene Log (keyed by filename + size + mode + density).
 * - Pass 2 receives BOTH the cached Visual Scene Log AND the full SRT dialogue (marked strictly as Plot Ground Truth).
 * - Clicking "Regenerate Script" on the same video reuses the cached Visual Scene Log instantly without re-scanning frames or re-uploading video!
 */
export async function generateRecapScriptStream(
  options: GenerateRecapScriptOptions
): Promise<GenerateRecapScriptResult> {
  const currentFingerprint = getVideoFingerprint(options.videoFile);
  const isMasterCacheMatch = Boolean(
    currentFingerprint &&
      options.masterAnalysisCache &&
      options.masterAnalysisCache.videoFingerprint === currentFingerprint
  );

  const mapSubtitleSegToRichItem = (seg: SubtitleSegment): RichClientSrtItem => ({
    startTime: seg.startTime,
    endTime: seg.endTime,
    originalText: seg.originalText,
    burmeseText: seg.perfectBurmeseText || seg.burmeseText,
    source: seg.source,
    isVisualOcr: Boolean(seg.isVisualOcr || seg.source === 'visual_ocr'),
    speakerGender: seg.speakerGender,
    speakerHint: seg.speakerHint,
    sceneSpeakerHint: seg.sceneSpeakerHint,
  });

  // 1. Collect rich SRT items (including Stage 2A speakerGender & Stage 2B Vision OCR captions/cues)
  let richSrtItems: RichClientSrtItem[] = [];

  if (options.customSrtText && options.customSrtText.trim()) {
    richSrtItems = parseRawSrtToRichItems(options.customSrtText);
  } else if (
    options.workspaceSegments &&
    options.workspaceSegments.length > 0
  ) {
    richSrtItems = options.workspaceSegments
      .map(mapSubtitleSegToRichItem)
      .filter((s) => s.originalText || s.burmeseText);
  }

  // Direction A (Subtitle -> Recap): Merge any cached audioSegments and visualOcrSegments from masterAnalysisCache
  let effectiveAudioSegments: SubtitleSegment[] =
    isMasterCacheMatch &&
    !options.forceRefreshVisionCache &&
    Array.isArray(options.masterAnalysisCache?.audioSegments)
      ? options.masterAnalysisCache!.audioSegments
      : [];
  let effectiveVisualOcrSegments: SubtitleSegment[] =
    isMasterCacheMatch &&
    !options.forceRefreshVisionCache &&
    Array.isArray(options.masterAnalysisCache?.visualOcrSegments)
      ? options.masterAnalysisCache!.visualOcrSegments
      : [];

  const mergeCachedSourceIntoRichItems = (
    audioSegs: SubtitleSegment[],
    ocrSegs: SubtitleSegment[]
  ) => {
    const existingKeys = new Set(
      richSrtItems.map(
        (item) =>
          `${item.isVisualOcr ? 'ocr' : 'aud'}_${item.startTime.toFixed(1)}_${(
            item.originalText || ''
          )
            .trim()
            .slice(0, 30)}`
      )
    );
    for (const seg of [...audioSegs, ...ocrSegs]) {
      const rich = mapSubtitleSegToRichItem(seg);
      if (!rich.originalText && !rich.burmeseText) continue;
      const key = `${rich.isVisualOcr ? 'ocr' : 'aud'}_${rich.startTime.toFixed(
        1
      )}_${(rich.originalText || '').trim().slice(0, 30)}`;
      if (!existingKeys.has(key)) {
        existingKeys.add(key);
        richSrtItems.push(rich);
      }
    }
    richSrtItems.sort((a, b) => a.startTime - b.startTime);
  };

  if (
    !options.customSrtText?.trim() &&
    (effectiveAudioSegments.length > 0 || effectiveVisualOcrSegments.length > 0)
  ) {
    mergeCachedSourceIntoRichItems(
      effectiveAudioSegments,
      effectiveVisualOcrSegments
    );
  }

  const hasSubtitles = richSrtItems.length > 0;
  const maxSrtEndSec = hasSubtitles
    ? Math.max(...richSrtItems.map((s) => Number(s.endTime) || 0))
    : 0;

  const hasVideo = isPlayableVideoFile(options.videoFile);

  if (!hasSubtitles && !hasVideo) {
    throw new Error(
      'Please select a video file or load subtitles (.SRT) before generating a Movie Recap script.'
    );
  }

  // Resolve effective Visual Analysis Mode
  let visualAnalysisMode: RecapVisualAnalysisMode =
    options.visualAnalysisMode ||
    (options.includeVisualStoryboards
      ? 'dense_storyboard'
      : hasVideo
      ? 'dense_storyboard'
      : 'srt_only');

  if (!hasVideo && visualAnalysisMode !== 'srt_only') {
    visualAnalysisMode = 'srt_only';
  }

  // Merge props keys with localStorage key pools so all configured keys are guaranteed available
  const geminiMerged = mergeDistinctKeys(
    options.geminiApiKey,
    options.geminiApiKeyPool,
    loadGeminiKeysOrdered()
  );
  const groqMerged = mergeDistinctKeys(
    options.groqApiKey,
    options.groqApiKeyPool,
    loadGroqKeysOrdered()
  );
  const githubTokens = loadGitHubTokensOrdered();

  const hasAnyApiKey =
    geminiMerged.poolKeys.length > 0 ||
    groqMerged.poolKeys.length > 0 ||
    githubTokens.length > 0;

  if (!hasAnyApiKey && !hasSubtitles) {
    throw new Error(
      'မိမိကိုယ်ပိုင် API Key (Gemini, Groq, သို့မဟုတ် GitHub Models) အနည်းဆုံး တစ်ခု ထည့်သွင်းရန် လိုအပ်ပါသည် — အပေါ်ညာဘက်ရှိ Keys ခလုတ်တွင် ထည့်သွင်းပေးပါ။'
    );
  }

  // ==========================================================================
  // SLICE 3 DIRECTION B (Recap -> Subtitle):
  // If running Recap FIRST on a brand-new video where Audio STT is missing,
  // run Stage 1 Groq STT (whisper-large-v3 -> whisper-large-v3-turbo) and save
  // audioSegments into masterAnalysisCache so Subtitle Studio can reuse it!
  // ==========================================================================
  const hasAudioGroundTruth = richSrtItems.some((item) => !item.isVisualOcr);
  if (
    hasVideo &&
    options.videoFile &&
    !hasAudioGroundTruth &&
    effectiveAudioSegments.length === 0 &&
    groqMerged.poolKeys.length > 0
  ) {
    try {
      options.onEvent?.({
        type: 'progress',
        pct: 3,
        message:
          '🎙️ [Master Cache · Stage 1 Groq STT] Extracting ground-truth dialogue via whisper-large-v3 (Extract Once, Use Everywhere)...',
      });
      const extractedChunks = await extractAndChunkAudio(
        options.videoFile,
        () => {},
        (ffPct, ffSubText) => {
          options.onEvent?.({
            type: 'progress',
            pct: Math.max(3, Math.min(8, Math.round(3 + (ffPct / 100) * 5))),
            message: `🎙️ [Stage 1 Audio Prep] ${ffSubText || `${ffPct}%`}`,
          });
        },
        480
      );
      const snappedAudioSegments = await transcribeAudioChunksWithGroq(
        extractedChunks,
        groqMerged.primaryKey,
        'whisper-large-v3',
        () => {},
        (sttPct, sttSubText) => {
          options.onEvent?.({
            type: 'progress',
            pct: Math.max(8, Math.min(18, Math.round(8 + (sttPct / 100) * 10))),
            message: sttSubText || '🎙️ [Stage 1 Groq STT] Transcribing audio...',
          });
        },
        {
          shouldAbort: () => Boolean(options.signal?.aborted),
          onBeforeMergeChunkSegments: async ({
            chunk,
            rawSegments,
            chunkOffsetSec,
            prevGlobalEndSec,
          }) => {
            const vadRes = await snapSegmentsToSpeechVAD(
              chunk.blob,
              rawSegments,
              chunkOffsetSec,
              prevGlobalEndSec
            );
            return vadRes.segments;
          },
        }
      );
      if (snappedAudioSegments.length > 0) {
        effectiveAudioSegments = snappedAudioSegments;
        options.onUpdateMasterCache?.(
          { audioSegments: snappedAudioSegments },
          options.videoFile
        );
        mergeCachedSourceIntoRichItems(
          effectiveAudioSegments,
          effectiveVisualOcrSegments
        );
        if (
          !options.workspaceSegments ||
          options.workspaceSegments.length === 0
        ) {
          options.onSyncWorkspaceSourceSegments?.(snappedAudioSegments);
        }
      }
    } catch (sttErr: any) {
      if (sttErr?.name === 'AbortError' || options.signal?.aborted) {
        throw sttErr;
      }
      const sttMsg = String(sttErr?.message || sttErr || '');
      if (sttMsg.includes('STAGE_POOL_EXHAUSTED')) {
        throw sttErr;
      }
    }
  }

  const updatedMaxSrtEndSec =
    richSrtItems.length > 0
      ? Math.max(...richSrtItems.map((s) => Number(s.endTime) || 0))
      : maxSrtEndSec;

  let totalDurationSec = Math.max(20, updatedMaxSrtEndSec);
  if (hasVideo && options.videoFile) {
    totalDurationSec = Math.max(
      totalDurationSec,
      await probeBrowserVideoDurationSec(options.videoFile, totalDurationSec)
    );
  }

  // Build 4-minute chunk boundaries for Master Cache / SRT / 1-Pass Vision (cuts Gemini RPD in half + smoother narrative)
  const activeChunkDurationSec = RECAP_TEXT_CHUNK_DURATION_SEC;
  const chunkBoundaries: Array<{ chunkStart: number; chunkEnd: number }> = [];
  const rawChunkCount = Math.max(
    1,
    Math.ceil(totalDurationSec / activeChunkDurationSec)
  );
  for (let i = 0; i < rawChunkCount; i++) {
    const cStart = Number((i * activeChunkDurationSec).toFixed(2));
    const cEnd = Number(
      Math.min(
        totalDurationSec,
        (i + 1) * activeChunkDurationSec
      ).toFixed(2)
    );
    if (
      i === rawChunkCount - 1 &&
      chunkBoundaries.length > 0 &&
      cEnd - cStart < 20
    ) {
      chunkBoundaries[chunkBoundaries.length - 1].chunkEnd = cEnd;
    } else {
      chunkBoundaries.push({ chunkStart: cStart, chunkEnd: cEnd });
    }
  }

  const totalChunks = chunkBoundaries.length;
  const startChunk = Math.max(
    0,
    Math.min(totalChunks - 1, options.startFromChunkIndex || 0)
  );

  // Prepare Two-Pass Vision Scene Log Cache map for this video + mode + density
  if (options.forceRefreshVisionCache && options.videoFile) {
    clearCachedVisionSceneLogs(options.videoFile);
  }

  const existingCachedLogs = options.forceRefreshVisionCache
    ? []
    : options.cachedVisionSceneLogs && options.cachedVisionSceneLogs.length > 0
    ? options.cachedVisionSceneLogs
    : getCachedVisionSceneLogs(options.videoFile, visualAnalysisMode);

  const visionLogByChunkIndex = new Map<number, RecapVisionSceneLogEntry>();
  for (const entry of existingCachedLogs) {
    if (
      typeof entry.chunkIndex === 'number' &&
      entry.sceneLogText &&
      entry.sceneLogText.trim().length > 0
    ) {
      visionLogByChunkIndex.set(entry.chunkIndex, entry);
    }
  }

  // Direction A (Subtitle -> Recap): Hydrate visionLogByChunkIndex directly from masterAnalysisCache.visualSceneLog
  if (
    visionLogByChunkIndex.size === 0 &&
    !options.forceRefreshVisionCache &&
    isMasterCacheMatch &&
    visualAnalysisMode !== 'srt_only' &&
    options.masterAnalysisCache?.visualSceneLog &&
    options.masterAnalysisCache.visualSceneLog.trim().length > 0
  ) {
    const slicedMasterLogs = sliceVisualSceneLogForChunks(
      options.masterAnalysisCache.visualSceneLog,
      chunkBoundaries,
      visualAnalysisMode
    );
    for (const entry of slicedMasterLogs) {
      visionLogByChunkIndex.set(entry.chunkIndex, entry);
    }
    if (slicedMasterLogs.length > 0) {
      saveCachedVisionSceneLogs(
        options.videoFile,
        visualAnalysisMode,
        slicedMasterLogs
      );
    }
  }

  // Direction B (Recap -> Subtitle): Unified 1-Pass Master Vision Engine!
  // Uses the EXACT SAME Audio-Guided Adaptive (1.5s silent / 2.0s dialogue) + 6-Panel Contact Sheet (3x2/2x3)
  // engine as Subtitle Studio, with sheet-by-sheet incremental checkpoint saves into masterAnalysisCache.
  // Never triggers a second duplicate Vision pass in dense_storyboard mode!
  let masterUnifiedVisionDone = Boolean(
    !options.forceRefreshVisionCache &&
      isMasterCacheMatch &&
      options.masterAnalysisCache?.visualOcrScanned &&
      visionLogByChunkIndex.size > 0
  );

  const needsHybridUnifiedVisionForMasterCache =
    hasVideo &&
    Boolean(options.videoFile) &&
    visualAnalysisMode === 'dense_storyboard' &&
    !masterUnifiedVisionDone;

  if (needsHybridUnifiedVisionForMasterCache && options.videoFile) {
    const canResumePartialMasterVision =
      Boolean(isMasterCacheMatch) &&
      !options.forceRefreshVisionCache &&
      !options.masterAnalysisCache?.visualOcrScanned &&
      typeof options.masterAnalysisCache?.visualLastScannedSec === 'number' &&
      options.masterAnalysisCache.visualLastScannedSec > 0;
    const resumeStartAfterSec = canResumePartialMasterVision
      ? options.masterAnalysisCache!.visualLastScannedSec!
      : 0;
    const resumeExistingCaptions = canResumePartialMasterVision
      ? segmentsToVisualOcrCaptions(options.masterAnalysisCache?.visualOcrSegments || [])
      : [];
    const resumeExistingSceneLog = canResumePartialMasterVision
      ? options.masterAnalysisCache?.visualSceneLog || ''
      : '';

    options.onEvent?.({
      type: 'progress',
      pct: 18,
      message:
        resumeStartAfterSec > 0
          ? `👁️ [1-Pass Unified Vision · Resume] Resuming 6-panel scan after ${resumeStartAfterSec.toFixed(1)}s (0 duplicate sheets)...`
          : `👁️ [1-Pass Unified Master Vision] Audio-guided sampling (1.5s silent / 2.0s spoken) for Spatial OCR + Story Scene Log...`,
    });

    const ocrResult = await streamExtractOnScreenDialogueFromVideo(
      options.videoFile,
      {
        audioSegments: effectiveAudioSegments,
        silentIntervalSec: 1.5,
        dialogueIntervalSec: 2.0,
        startAfterSec: resumeStartAfterSec > 0 ? resumeStartAfterSec : undefined,
        maxWidth: 640,
        signal: options.signal,
      },
      {
        auto6PanelGrid: true,
        intervalSec: 1.75,
        geminiModel: resolveSupportedGeminiModel(options.preferredModel),
        geminiApiKey: options.geminiApiKey,
        geminiApiKeyPool: options.geminiApiKeyPool,
        existingCaptions: resumeExistingCaptions,
        existingSceneLog: resumeExistingSceneLog,
        onSheetCompleted: (partial) => {
          options.onUpdateMasterCache?.(
            {
              visualOcrSegments: partial.visualOcrSegments,
              visualOcrScanned: false,
              visualLastScannedSec: partial.lastScannedSec,
              ...(partial.visualSceneLog
                ? {
                    visualSceneLog: partial.visualSceneLog,
                    visualSceneLogMode: 'unified_ocr_6panel',
                  }
                : {}),
            },
            options.videoFile
          );
        },
        shouldAbort: () => Boolean(options.signal?.aborted),
        signal: options.signal,
        onProgress: (ocrPct: number, subText?: string) => {
          options.onEvent?.({
            type: 'progress',
            pct: Math.min(42, 18 + Math.round((ocrPct / 100) * 24)),
            message:
              subText ||
              `👁️ [1-Pass Streaming Vision] Scanning 6-panel contact sheets (${ocrPct}%)...`,
          });
        },
      }
    );

    const ocrTooManyFailed =
      ocrResult.contactSheetsCount > 0 &&
      (ocrResult.succeededSheets === 0 ||
        ocrResult.failedSheets / ocrResult.contactSheetsCount > 0.3);

    effectiveVisualOcrSegments = ocrResult.visualOcrSegments;
    masterUnifiedVisionDone = !ocrTooManyFailed;

    options.onUpdateMasterCache?.(
      {
        visualOcrSegments: ocrResult.visualOcrSegments,
        visualOcrScanned: !ocrTooManyFailed,
        ...(!ocrTooManyFailed ? { visualLastScannedSec: undefined } : {}),
        ...(ocrResult.visualSceneLog
          ? {
              visualSceneLog: ocrResult.visualSceneLog,
              visualSceneLogMode: 'unified_ocr_6panel',
            }
          : {}),
      },
      options.videoFile
    );

    // Merge spatial OCR lines into richSrtItems for Pass 2 Burmese Recap Writer
    mergeCachedSourceIntoRichItems(
      effectiveAudioSegments,
      effectiveVisualOcrSegments
    );

    // Sync merged Audio + Spatial OCR lines into original workspace segments if workspace has no translated lines yet
    const baseAudioForWorkspace =
      effectiveAudioSegments.length > 0
        ? effectiveAudioSegments
        : (options.workspaceSegments || []).filter(
            (s) => !s.isVisualOcr && s.source !== 'visual_ocr'
          );
    const mergedForWorkspace = mergeAudioAndVisualDialogue(
      baseAudioForWorkspace,
      segmentsToVisualOcrCaptions(effectiveVisualOcrSegments)
    );
    if (mergedForWorkspace.mergedSegments.length > 0) {
      options.onSyncWorkspaceSourceSegments?.(
        mergedForWorkspace.mergedSegments
      );
    }

    // Slice unified visualSceneLog into 2-minute chunk entries so the chunk loop hits cache immediately (0 duplicate Vision calls!)
    if (ocrResult.visualSceneLog && ocrResult.visualSceneLog.trim()) {
      const slicedUnifiedLogs = sliceVisualSceneLogForChunks(
        ocrResult.visualSceneLog,
        chunkBoundaries,
        'dense_storyboard',
        `${ocrResult.providerUsed || 'github'}/${
          ocrResult.modelsUsed?.[0] || 'openai/gpt-4.1-mini'
        }`
      );
      for (const entry of slicedUnifiedLogs) {
        visionLogByChunkIndex.set(entry.chunkIndex, entry);
      }
      saveCachedVisionSceneLogs(
        options.videoFile,
        visualAnalysisMode,
        slicedUnifiedLogs
      );
    }
  }

  let usedCachedVisionLogs = false;

  const accumulatedSegments: RecapSegment[] = Array.isArray(
    options.initialSegments
  )
    ? [...options.initialSegments]
    : [];
  const establishedCharacters = new Set<string>([
    ...(Array.isArray(options.initialCharacterNames)
      ? options.initialCharacterNames
      : []),
    ...(Array.isArray(options.episodeContinuity?.characterNames)
      ? options.episodeContinuity!.characterNames
      : []),
  ]);
  let lastModelUsed = options.preferredModel || 'gemini-4-hydrogen';

  for (let chunkIndex = startChunk; chunkIndex < totalChunks; chunkIndex++) {
    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const { chunkStart, chunkEnd } = chunkBoundaries[chunkIndex];
    const chunkSrtItems = richSrtItems.filter(
      (item) => item.endTime >= chunkStart && item.startTime <= chunkEnd
    );
    const ocrCountInChunk = chunkSrtItems.filter((i) => i.isVisualOcr).length;

    // Harvest speaker/character hints from Stage 2A / Stage 2B
    for (const hint of harvestCharacterHintsFromChunk(chunkSrtItems)) {
      establishedCharacters.add(hint);
    }

    // ======================================================================
    // PASS 1 CACHE LOOKUP: Reuse 1-Pass Unified Master Vision Scene Log
    // ======================================================================
    let chunkVisionSceneLog = '';
    if (hasVideo && visualAnalysisMode === 'dense_storyboard') {
      const cachedEntry = visionLogByChunkIndex.get(chunkIndex);
      if (cachedEntry && cachedEntry.sceneLogText.trim().length > 0) {
        chunkVisionSceneLog = cachedEntry.sceneLogText;
        usedCachedVisionLogs = true;
        const cacheHitEntry: RecapVisionSceneLogEntry = {
          ...cachedEntry,
          fromCache: true,
        };
        visionLogByChunkIndex.set(chunkIndex, cacheHitEntry);

        const cachePct = Math.max(
          4,
          Math.min(95, Math.round(((chunkIndex + 0.2) / totalChunks) * 100))
        );
        options.onEvent?.({
          type: 'progress',
          pct: cachePct,
          message: `⚡ Chunk ${chunkIndex + 1}/${totalChunks}: Reusing Cached Visual Scene Log (${Math.floor(chunkStart)}s–${Math.floor(chunkEnd)}s · 0 frames re-scanned)...`,
        });
        options.onEvent?.({
          type: 'vision_log_done',
          chunkIndex,
          totalChunks,
          entry: cacheHitEntry,
        });
      }
    }

    // If a 2-minute window has 0 dialogue and 0 visual scene logs, skip calling the API for this empty gap
    if (chunkSrtItems.length === 0 && !chunkVisionSceneLog) {
      const donePct = Math.min(
        99,
        Math.round(((chunkIndex + 1) / totalChunks) * 100)
      );
      options.onEvent?.({
        type: 'chunk_done',
        chunkIndex,
        totalChunks,
        segments: [],
        characterNames: Array.from(establishedCharacters),
        modelUsed: lastModelUsed,
      });
      options.onEvent?.({
        type: 'progress',
        pct: donePct,
        message: `Chunk ${chunkIndex + 1}/${totalChunks}: Silent window (${Math.floor(chunkStart)}s–${Math.floor(chunkEnd)}s) skipped...`,
      });
      continue;
    }

    // ======================================================================
    // PASS 2: SCRIPT WRITER (CACHED VISUAL SCENE LOG + SRT PLOT GROUND TRUTH)
    // ======================================================================
    const genPct = Math.max(
      5,
      Math.min(96, Math.round(((chunkIndex + 0.45) / totalChunks) * 100))
    );
    const sceneBeats = buildSceneBeatsForChunk(
      chunkSrtItems,
      chunkStart,
      chunkEnd
    );

    options.onEvent?.({
      type: 'progress',
      pct: genPct,
      message: `✍️ Chunk ${chunkIndex + 1}/${totalChunks} [Pass 2 · V2 Atomic Beats]: Writing ${sceneBeats.length} beats (${chunkSrtItems.length} SRT${
        ocrCountInChunk > 0 ? ` + ${ocrCountInChunk} OCR` : ''
      } lines${chunkVisionSceneLog ? ' + Cached Vision Log' : ''}, ${Math.floor(chunkStart)}s–${Math.floor(chunkEnd)}s)...`,
    });

    const nextSegmentId =
      accumulatedSegments.reduce((max, s) => Math.max(max, s.id), 0) + 1;
    const recentNarrations =
      accumulatedSegments.length > 0
        ? accumulatedSegments
            .slice(-3)
            .map(
              (seg) =>
                `[${seg.sourceStart.toFixed(1)}s-${seg.sourceEnd.toFixed(1)}s] ${seg.text}`
            )
        : Array.isArray(options.episodeContinuity?.previousEndingBeats)
        ? options.episodeContinuity!.previousEndingBeats.slice(-3)
        : [];

    let newSegs: RecapSegment[] = [];
    let chunkCharacterNames: string[] = [];

    // Stage 3 Burmese Writer (Gemini Dedicated, Locked Chain: ['gemini-4-hydrogen', 'gemini-3.8-flash'])
    // Do NOT silently fall back to local synthesizer when Gemini keys are exhausted; throw STAGE_POOL_EXHAUSTED to pause cleanly at checkpoint.
    try {
      const serverChunk = await callServerRecapChunkWithRetry({
        payload: {
          chunkIndex,
          totalChunks,
          chunkStart,
          chunkEnd,
          visionSceneLog: chunkVisionSceneLog || undefined,
          chunkSrtItems,
          glossaryContext: options.glossaryContext,
          establishedCharacters: Array.from(establishedCharacters),
          recentNarrations,
          startSegmentId: nextSegmentId,
          geminiApiKey: geminiMerged.primaryKey,
          geminiApiKeyPool: geminiMerged.poolKeys,
          groqApiKey: groqMerged.primaryKey,
          groqApiKeyPool: groqMerged.poolKeys,
          preferredModel: options.preferredModel,
          ...(options.episodeContinuity
            ? {
                episodeContinuity: {
                  partNumber: options.episodeContinuity.partNumber,
                  totalParts: options.episodeContinuity.totalParts,
                  rollingStorySummary:
                    options.episodeContinuity.rollingStorySummary,
                },
              }
            : {}),
        },
        chunkIndex,
        totalChunks,
        progressPct: genPct,
        signal: options.signal,
        onEvent: options.onEvent,
      });
      newSegs = serverChunk.segments;
      chunkCharacterNames = serverChunk.characterNames || [];
      if (serverChunk.modelUsed) lastModelUsed = serverChunk.modelUsed;
    } catch (serverErr: any) {
      if (serverErr?.name === 'AbortError' || options.signal?.aborted) {
        throw serverErr;
      }
      const sMsg = String(serverErr?.message || serverErr || '');
      if (
        sMsg.includes('STAGE_POOL_EXHAUSTED') ||
        sMsg.includes('HTTP 503') ||
        sMsg.includes('High Demand') ||
        sMsg.includes('HTTP 403') ||
        sMsg.includes('GATEWAY_HTML_ERROR')
      ) {
        throw serverErr;
      }
      const routerChunk = await generateChunkViaAiTaskRouter({
        chunkIndex,
        totalChunks,
        chunkStart,
        chunkEnd,
        sceneBeats,
        visionSceneLog: chunkVisionSceneLog || undefined,
        startSegmentId: nextSegmentId,
        glossaryContext: options.glossaryContext,
        establishedCharacters: Array.from(establishedCharacters),
        recentNarrations,
        preferredModel: options.preferredModel,
        progressPct: genPct,
        signal: options.signal,
        onEvent: options.onEvent,
      });
      newSegs = routerChunk.segments;
      lastModelUsed = routerChunk.modelUsed;
    }

    for (const c of chunkCharacterNames) {
      if (c) establishedCharacters.add(c);
    }

    accumulatedSegments.push(...newSegs);

    const donePct = Math.min(
      99,
      Math.round(((chunkIndex + 1) / totalChunks) * 100)
    );
    options.onEvent?.({
      type: 'chunk_done',
      chunkIndex,
      totalChunks,
      segments: newSegs,
      characterNames: Array.from(establishedCharacters),
      modelUsed: lastModelUsed,
    });
    options.onEvent?.({
      type: 'progress',
      pct: donePct,
      message: `Chunk ${chunkIndex + 1}/${totalChunks} completed (${accumulatedSegments.length} atomic recap beats so far)...`,
    });
  }

  const finalVisionLogs = Array.from(visionLogByChunkIndex.values()).sort(
    (a, b) => a.chunkIndex - b.chunkIndex
  );

  options.onEvent?.({
    type: 'progress',
    pct: 100,
    message: `Completed all ${totalChunks} chunks (${accumulatedSegments.length} Burmese Movie Recap beats)!`,
  });
  options.onEvent?.({
    type: 'done',
    segments: accumulatedSegments,
    modelUsed: lastModelUsed,
  });

  return {
    segments: accumulatedSegments,
    modelUsed: lastModelUsed,
    totalChunks,
    characterNames: Array.from(establishedCharacters),
    visionSceneLogs: finalVisionLogs,
    usedCachedVisionLogs,
  };
}

function formatSrtTimecode(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.round((safe - Math.floor(safe)) * 1000);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad3 = (n: number) => String(Math.min(999, n)).padStart(3, '0');
  return `${pad2(hrs)}:${pad2(mins)}:${pad2(secs)},${pad3(ms)}`;
}

/**
 * Format RecapSegment[] into a standard downloadable Burmese Recap .srt file.
 * Uses exact `ttsStart`/`ttsEnd` timestamps when rendered voiceover sync is available,
 * otherwise falls back to `sourceStart`/`sourceEnd`.
 */
export function buildRecapSrt(segments: RecapSegment[]): string {
  return segments
    .map((seg, idx) => {
      const startSec =
        typeof seg.ttsStart === 'number' && Number.isFinite(seg.ttsStart)
          ? seg.ttsStart
          : seg.sourceStart;
      const endSec =
        typeof seg.ttsEnd === 'number' && Number.isFinite(seg.ttsEnd)
          ? seg.ttsEnd
          : seg.sourceEnd;
      const start = formatSrtTimecode(startSec);
      const end = formatSrtTimecode(Math.max(endSec, startSec + 0.5));
      return `${idx + 1}\n${start} --> ${end}\n${seg.text.trim()}`;
    })
    .join('\n\n');
}

/**
 * Format RecapSegment[] into a clean continuous Burmese Movie Recap narration script (.txt).
 */
export function buildRecapPlainText(segments: RecapSegment[]): string {
  return segments
    .map((seg, idx) => {
      const startSec =
        typeof seg.ttsStart === 'number' && Number.isFinite(seg.ttsStart)
          ? seg.ttsStart
          : seg.sourceStart;
      const endSec =
        typeof seg.ttsEnd === 'number' && Number.isFinite(seg.ttsEnd)
          ? seg.ttsEnd
          : seg.sourceEnd;
      return `[${idx + 1}] (${formatSrtTimecode(startSec).replace(',000', '')} - ${formatSrtTimecode(endSec).replace(',000', '')})\n${seg.text.trim()}`;
    })
    .join('\n\n');
}

/**
 * Convert RecapSegment[] into main workspace SubtitleSegment[] so the user can preview,
 * fine-tune, or hardsub-render the recap directly on the main studio timeline.
 * Automatically uses exact `ttsStart`/`ttsEnd` timestamps whenever rendered voiceover sync exists!
 */
export function mapRecapToSubtitleSegments(
  recapSegments: RecapSegment[]
): SubtitleSegment[] {
  return recapSegments.map((seg, idx) => {
    const hasTtsSync =
      typeof seg.ttsStart === 'number' &&
      Number.isFinite(seg.ttsStart) &&
      typeof seg.ttsEnd === 'number' &&
      Number.isFinite(seg.ttsEnd);
    const startSec = hasTtsSync ? seg.ttsStart! : seg.sourceStart;
    const endSec = hasTtsSync
      ? Math.max(seg.ttsEnd!, startSec + 0.4)
      : Math.max(seg.sourceEnd, startSec + 0.8);

    return {
      id: idx + 1,
      startTime: Number(startSec.toFixed(3)),
      endTime: Number(endSec.toFixed(3)),
      originalText: hasTtsSync
        ? `[Recap Voiceover #${idx + 1} · ${formatSrtTimecode(seg.sourceStart).replace(',000', '')}–${formatSrtTimecode(seg.sourceEnd).replace(',000', '')}]`
        : `[Recap Scene #${idx + 1}]`,
      burmeseText: seg.text.trim(),
      perfectBurmeseText: seg.text.trim(),
    };
  });
}

// ============================================================================
// SLICE 2: 12MB 3x-PARALLEL CHUNKED UPLOAD/DOWNLOAD, PRE-TTS OVERLAP & RENDER
// ============================================================================

const UPLOAD_CHUNK_BYTES = 12 * 1024 * 1024; // 12 MB chunks (safe under 20 MB Express / 32 MB Cloud Run cap)
const DOWNLOAD_CHUNK_BYTES = 12 * 1024 * 1024; // 12 MB chunks (safe under 16 MB server clamp / 32 MB Cloud Run cap)
const PARALLEL_TRANSFER_WORKERS = 3;
const cachedUploadIdByFileKey = new Map<string, string>();
const cachedAssetIdByFileKey = new Map<string, string>();
const GATEWAY_RETRY_DELAYS_MS = [2500, 4500, 7500, 11000];

function isGatewayRestartResponse(status: number, rawBody = ''): boolean {
  if (status === 502 || status === 503 || status === 504) return true;
  const trimmed = rawBody.trim().toLowerCase();
  return (
    trimmed.includes('starting server') ||
    trimmed.startsWith('<!doctype html') ||
    trimmed.startsWith('<html')
  );
}

function isTransientNetworkError(err: unknown): boolean {
  const msg = String((err as Error)?.message || err || '').toLowerCase();
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('load failed') ||
    msg.includes('connection') ||
    msg.includes('starting server')
  );
}

function isMissingUploadOnServerError(msg: string): boolean {
  const lower = (msg || '').toLowerCase();
  return (
    lower.includes('not found on server') ||
    lower.includes('re-uploaded') ||
    lower.includes('uploaded source video not found')
  );
}

/**
 * Uploads a small optional Recap asset (`bgm` audio or `logo` image) to `POST /api/recap/upload-asset`
 * with automatic Server Restart ("Starting Server...") retry protection.
 */
export async function uploadRecapAssetFile(
  file: File,
  assetType: 'bgm' | 'logo',
  onProgress?: (message: string) => void,
  signal?: AbortSignal,
  forceFresh = false
): Promise<string> {
  const assetKey = `${assetType}_${file.name}_${file.size}_${file.lastModified}`;
  if (!forceFresh) {
    const cached = cachedAssetIdByFileKey.get(assetKey);
    if (cached) return cached;
  }

  const assetId = `${assetType}_${Date.now()}_${Math.random()
    .toString(36)
    .slice(2, 10)
    .replace(/[^a-zA-Z0-9]/g, '')}`;

  const query = new URLSearchParams({
    assetId,
    assetType,
    filename: file.name || (assetType === 'logo' ? 'logo.png' : 'bgm.mp3'),
  });

  onProgress?.(
    assetType === 'logo'
      ? `Channel Logo (${file.name}) တင်ပို့နေပါသည်...`
      : `နောက်ခံတေးဂီတ BGM (${file.name}) တင်ပို့နေပါသည်...`
  );

  let lastErr = '';
  for (let attempt = 0; attempt <= GATEWAY_RETRY_DELAYS_MS.length; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const res = await fetch(`/api/recap/upload-asset?${query.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
        signal,
      });
      const text = await res.text().catch(() => '');
      if (res.ok && !isGatewayRestartResponse(res.status, text)) {
        cachedAssetIdByFileKey.set(assetKey, assetId);
        return assetId;
      }
      if (
        isGatewayRestartResponse(res.status, text) &&
        attempt < GATEWAY_RETRY_DELAYS_MS.length
      ) {
        const waitMs = GATEWAY_RETRY_DELAYS_MS[attempt];
        onProgress?.(
          `App Server ခေတ္တပြန်စနေသည် — ${Math.round(
            waitMs / 1000
          )}s စောင့်ပြီး ${assetType.toUpperCase()} ဖိုင်ကို အလိုအလျောက် ပြန်တင်ပို့ပါမည်...`
        );
        await abortableSleep(waitMs, undefined, signal);
        continue;
      }
      let parsedMsg = text.slice(0, 180);
      try {
        parsedMsg = JSON.parse(text)?.error || parsedMsg;
      } catch {
        // ignore
      }
      lastErr = `HTTP ${res.status}: ${parsedMsg}`;
      break;
    } catch (err) {
      if (signal?.aborted) throw err;
      if (
        isTransientNetworkError(err) &&
        attempt < GATEWAY_RETRY_DELAYS_MS.length
      ) {
        const waitMs = GATEWAY_RETRY_DELAYS_MS[attempt];
        onProgress?.(
          `ချိတ်ဆက်မှု ခေတ္တပြတ်တောက်သွားသည် — ${Math.round(
            waitMs / 1000
          )}s စောင့်ပြီး ${assetType.toUpperCase()} ပြန်တင်ပို့ပါမည်...`
        );
        await abortableSleep(waitMs, undefined, signal);
        continue;
      }
      throw err;
    }
  }

  throw new Error(
    `Failed to upload ${assetType.toUpperCase()} asset "${file.name}": ${lastErr}`
  );
}

/**
 * Uploads a video file in 12 MB binary chunks (up to 3x parallel with positional `chunkOffset`)
 * to `POST /api/recap/upload-chunk`.
 * Reuses an already-uploaded `uploadId` if the exact file is still present on the server.
 * Includes automatic retry + full restart guard if the server restarts ("Starting Server...") mid-upload.
 */
export async function uploadVideoInChunks(
  file: File,
  onProgress?: (pct: number, message: string) => void,
  signal?: AbortSignal,
  forceFresh = false
): Promise<string> {
  const fileKey = `${file.name}_${file.size}_${file.lastModified}`;
  if (!forceFresh) {
    const cachedUploadId = cachedUploadIdByFileKey.get(fileKey);
    if (cachedUploadId) {
      try {
        const checkRes = await fetch(
          `/api/recap/upload-check/${encodeURIComponent(cachedUploadId)}`,
          { signal }
        );
        const checkText = await checkRes.text().catch(() => '');
        if (checkRes.ok && !isGatewayRestartResponse(checkRes.status, checkText)) {
          const checkData = JSON.parse(checkText) as { exists?: boolean };
          if (checkData?.exists) {
            onProgress?.(
              100,
              `Reusing uploaded ${(file.size / (1024 * 1024)).toFixed(1)} MB source video...`
            );
            return cachedUploadId;
          }
        }
      } catch {
        // Fall through to fresh upload
      }
    }
  } else {
    cachedUploadIdByFileKey.delete(fileKey);
  }

  const totalBytes = Math.max(1, file.size);
  const totalChunks = Math.max(1, Math.ceil(totalBytes / UPLOAD_CHUNK_BYTES));
  const maxFullRestarts = 2;

  for (let fullAttempt = 0; fullAttempt <= maxFullRestarts; fullAttempt++) {
    const uploadId = `up_${Date.now()}_${Math.random()
      .toString(36)
      .slice(2, 10)
      .replace(/[^a-zA-Z0-9]/g, '')}`;
    let needsFullRestart = false;
    let fatalError: Error | null = null;
    let uploadedChunksCount = 0;
    let uploadedBytesCount = 0;

    const uploadSingleChunk = async (chunkIndex: number): Promise<void> => {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (needsFullRestart || fatalError) return;

      const start = chunkIndex * UPLOAD_CHUNK_BYTES;
      const end = Math.min(totalBytes, start + UPLOAD_CHUNK_BYTES);
      const sliceBlob = file.slice(start, end);
      const chunkByteLen = end - start;

      const query = new URLSearchParams({
        uploadId,
        chunkIndex: String(chunkIndex),
        totalChunks: String(totalChunks),
        chunkOffset: String(start),
        filename: file.name || 'source_video.mp4',
      });

      let chunkSucceeded = false;
      let lastChunkError = '';

      for (let attempt = 0; attempt <= GATEWAY_RETRY_DELAYS_MS.length; attempt++) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        if (needsFullRestart || fatalError) return;
        try {
          const res = await fetch(`/api/recap/upload-chunk?${query.toString()}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
            },
            body: sliceBlob,
            signal,
          });
          const resText = await res.text().catch(() => '');
          if (res.ok && !isGatewayRestartResponse(res.status, resText)) {
            chunkSucceeded = true;
            break;
          }

          const isGwRestart = isGatewayRestartResponse(res.status, resText);
          if (isGwRestart) {
            const waitMs =
              GATEWAY_RETRY_DELAYS_MS[
                Math.min(attempt, GATEWAY_RETRY_DELAYS_MS.length - 1)
              ];
            const pctNow = Math.round((uploadedBytesCount / totalBytes) * 100);
            onProgress?.(
              pctNow,
              `App Server ခေတ္တပြန်စနေသည် ("Starting Server...") — ${Math.round(
                waitMs / 1000
              )}s စောင့်ပြီး Chunk ${chunkIndex + 1}/${totalChunks} ပြန်ချိတ်ဆက်နေပါသည်...`
            );
            await abortableSleep(waitMs, undefined, signal);
            // If server restarted AFTER chunk 0, /tmp may have been cleared -> restart cleanly from chunk 0
            if (chunkIndex > 0 && fullAttempt < maxFullRestarts) {
              needsFullRestart = true;
              return;
            }
            continue;
          }

          lastChunkError = `HTTP ${res.status}: ${resText.slice(0, 160)}`;
          break;
        } catch (err) {
          if (signal?.aborted) throw err;
          if (
            isTransientNetworkError(err) &&
            attempt < GATEWAY_RETRY_DELAYS_MS.length
          ) {
            const waitMs = GATEWAY_RETRY_DELAYS_MS[attempt];
            const pctNow = Math.round((uploadedBytesCount / totalBytes) * 100);
            onProgress?.(
              pctNow,
              `ချိတ်ဆက်မှု ခေတ္တပြတ်တောက်သွားသည် — ${Math.round(
                waitMs / 1000
              )}s စောင့်ပြီး Chunk ${chunkIndex + 1}/${totalChunks} ပြန်တင်ပို့ပါမည်...`
            );
            await abortableSleep(waitMs, undefined, signal);
            if (chunkIndex > 0 && fullAttempt < maxFullRestarts) {
              needsFullRestart = true;
              return;
            }
            continue;
          }
          throw err;
        }
      }

      if (!chunkSucceeded && !needsFullRestart) {
        throw new Error(
          `Failed to upload video chunk ${chunkIndex + 1}/${totalChunks} (${lastChunkError})`
        );
      }

      if (chunkSucceeded) {
        uploadedChunksCount++;
        uploadedBytesCount = Math.min(totalBytes, uploadedBytesCount + chunkByteLen);
        const pct = Math.min(
          99,
          Math.round((uploadedBytesCount / totalBytes) * 100)
        );
        onProgress?.(
          pct,
          `Uploading video (${uploadedChunksCount}/${totalChunks} · ${(
            uploadedBytesCount /
            (1024 * 1024)
          ).toFixed(1)} / ${(totalBytes / (1024 * 1024)).toFixed(1)} MB · ${
            totalChunks > 1 ? '3x parallel' : 'fast'
          })...`
        );
      }
    };

    // Send chunk 0 first to create upload dir + meta.json & confirm server awake
    onProgress?.(
      2,
      `Uploading video chunk 1/${totalChunks} (${(
        totalBytes /
        (1024 * 1024)
      ).toFixed(1)} MB)...`
    );
    await uploadSingleChunk(0);

    // Upload remaining chunks with up to 3 parallel workers using positional byte offsets
    if (!needsFullRestart && totalChunks > 1) {
      let nextChunkIdx = 1;
      const workerCount = Math.min(PARALLEL_TRANSFER_WORKERS, totalChunks - 1);

      const runUploadWorker = async () => {
        while (nextChunkIdx < totalChunks && !needsFullRestart && !fatalError) {
          const idx = nextChunkIdx++;
          try {
            await uploadSingleChunk(idx);
          } catch (err) {
            if (!fatalError) {
              fatalError = err instanceof Error ? err : new Error(String(err));
            }
            return;
          }
        }
      };

      await Promise.all(
        Array.from({ length: workerCount }, () => runUploadWorker())
      );

      if (fatalError && !needsFullRestart) {
        throw fatalError;
      }
    }

    if (!needsFullRestart) {
      cachedUploadIdByFileKey.set(fileKey, uploadId);
      onProgress?.(
        100,
        `Uploaded ${(totalBytes / (1024 * 1024)).toFixed(1)} MB video!`
      );
      return uploadId;
    }

    onProgress?.(
      5,
      `Server ပြန်စပြီးဖြစ်သဖြင့် ဗီဒီယိုဖိုင်ကို အစမှ သန့်ရှင်းစွာ အလိုအလျောက် ပြန်တင်ပို့နေပါသည်...`
    );
  }

  throw new Error(
    'Upload interrupted repeatedly by App Server restart. Please retry shortly.'
  );
}

/**
 * Downloads the rendered Recap MP4 in 12 MB binary slices (up to 3x parallel)
 * so files larger than 32 MB never trigger Google Cloud Run's HTTP 500 `ResponseTooLargeError`.
 */
async function downloadRenderedVideoInChunks(
  downloadUrl: string,
  onProgress?: (pct: number, message: string) => void,
  signal?: AbortSignal
): Promise<Blob> {
  const sep = downloadUrl.includes('?') ? '&' : '?';
  let meta: { ok?: boolean; size?: number; fileName?: string } | null = null;
  let lastMetaStatus = 0;
  for (let attempt = 0; attempt <= 3; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const metaRes = await fetch(`${downloadUrl}${sep}meta=1`, { signal });
      lastMetaStatus = metaRes.status;
      const metaText = await metaRes.text().catch(() => '');
      if (metaRes.ok && !isGatewayRestartResponse(metaRes.status, metaText)) {
        meta = JSON.parse(metaText) as {
          ok?: boolean;
          size?: number;
          fileName?: string;
        };
        break;
      }
      if (isGatewayRestartResponse(metaRes.status, metaText) && attempt < 3) {
        await abortableSleep(GATEWAY_RETRY_DELAYS_MS[attempt], undefined, signal);
        continue;
      }
      break;
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt < 3) {
        await abortableSleep(GATEWAY_RETRY_DELAYS_MS[attempt], undefined, signal);
        continue;
      }
      throw err;
    }
  }

  if (!meta) {
    throw new Error(
      `Failed to fetch rendered Recap MP4 metadata (HTTP ${lastMetaStatus || 500}).`
    );
  }

  const totalBytes = Number(meta?.size) || 0;

  if (totalBytes <= 0) {
    throw new Error('Rendered Recap MP4 file is empty (0 bytes).');
  }

  const totalChunks = Math.max(1, Math.ceil(totalBytes / DOWNLOAD_CHUNK_BYTES));
  const chunkBlobs: Blob[] = new Array(totalChunks);
  let nextChunkIdx = 0;
  let completedChunks = 0;
  let downloadedBytes = 0;
  let fatalError: Error | null = null;

  const workerCount = Math.min(PARALLEL_TRANSFER_WORKERS, totalChunks);

  const runDownloadWorker = async () => {
    while (nextChunkIdx < totalChunks && !fatalError) {
      if (signal?.aborted) {
        fatalError = new DOMException('Aborted', 'AbortError');
        return;
      }

      const chunkIndex = nextChunkIdx++;
      const start = chunkIndex * DOWNLOAD_CHUNK_BYTES;
      const end = Math.min(totalBytes - 1, start + DOWNLOAD_CHUNK_BYTES - 1);
      const expectedLen = end - start + 1;

      let sliceBlob: Blob | null = null;
      let lastStatus = 0;

      for (let attempt = 1; attempt <= 4; attempt++) {
        if (signal?.aborted) {
          fatalError = new DOMException('Aborted', 'AbortError');
          return;
        }
        try {
          const chunkRes = await fetch(
            `${downloadUrl}${sep}start=${start}&end=${end}`,
            { signal }
          );
          lastStatus = chunkRes.status;
          const ct = (chunkRes.headers.get('content-type') || '').toLowerCase();
          if (chunkRes.ok && !ct.includes('text/html')) {
            sliceBlob = await chunkRes.blob();
            break;
          }
        } catch (err) {
          if (signal?.aborted) {
            fatalError = err instanceof Error ? err : new DOMException('Aborted', 'AbortError');
            return;
          }
        }
        if (attempt < 4) {
          await abortableSleep(1200 * attempt, undefined, signal);
        }
      }

      if (!sliceBlob) {
        fatalError = new Error(
          `Failed to fetch rendered Recap MP4 chunk ${
            chunkIndex + 1
          }/${totalChunks} (HTTP ${lastStatus || 500}).`
        );
        return;
      }

      chunkBlobs[chunkIndex] = sliceBlob;
      completedChunks++;
      downloadedBytes = Math.min(totalBytes, downloadedBytes + expectedLen);
      const pct = Math.min(
        99,
        Math.round((downloadedBytes / totalBytes) * 100)
      );
      onProgress?.(
        pct,
        `Loading rendered Recap MP4 (${completedChunks}/${totalChunks} · ${(
          downloadedBytes /
          (1024 * 1024)
        ).toFixed(1)} / ${(totalBytes / (1024 * 1024)).toFixed(1)} MB)...`
      );
    }
  };

  await Promise.all(
    Array.from({ length: workerCount }, () => runDownloadWorker())
  );

  if (fatalError) {
    throw fatalError;
  }

  return new Blob(chunkBlobs, { type: 'video/mp4' });
}

/**
 * Best-effort background Pre-TTS starter: overlaps Edge-TTS synthesis with video upload
 * so voiceover is already ready (or nearly ready) by the time chunked upload completes.
 */
async function startPreTtsSynthesis(params: {
  segments: RecapSegment[];
  voice: RecapVoiceId;
  speed: number;
  deliveryStyle: RecapDeliveryStyle;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  try {
    const validSegs = params.segments
      .map((s) => ({ text: String(s.text || '').trim() }))
      .filter((s) => s.text.length > 0);
    if (validSegs.length === 0 || validSegs.length > 250) return undefined;

    const res = await fetch('/api/recap/pre-tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        segments: validSegs,
        voice: params.voice,
        speed: params.speed,
        deliveryStyle: params.deliveryStyle,
      }),
      signal: params.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok || isGatewayRestartResponse(res.status, text)) {
      return undefined;
    }
    const parsed = JSON.parse(text) as { ok?: boolean; preTtsJobId?: string };
    return parsed?.ok && parsed.preTtsJobId ? parsed.preTtsJobId : undefined;
  } catch {
    // Best-effort only: `/api/recap/render` cleanly falls back to direct 8x Edge-TTS
    return undefined;
  }
}

/**
 * Auditions a 1-sentence Burmese Edge-TTS voice sample (`Thiha` or `Nilar`, `1.1x–1.5x`, `energetic`/`natural`).
 * Returns an object URL (`blob:...`) pointing to the polished MP3 audio.
 */
export async function previewRecapVoice(params: {
  voice: RecapVoiceId;
  speed: number;
  deliveryStyle: RecapDeliveryStyle;
  sampleText?: string;
  signal?: AbortSignal;
}): Promise<string> {
  const res = await fetch('/api/recap/preview-voice', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      voice: params.voice,
      speed: params.speed,
      deliveryStyle: params.deliveryStyle,
      sampleText: params.sampleText,
    }),
    signal: params.signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    let parsedErr = '';
    try {
      parsedErr = JSON.parse(errText)?.error || '';
    } catch {
      parsedErr = errText.slice(0, 180);
    }
    throw new Error(
      parsedErr || `Voice preview failed (HTTP ${res.status})`
    );
  }

  const audioBlob = await res.blob();
  return URL.createObjectURL(audioBlob);
}

export interface RenderRecapBrandingInput {
  logoFile?: File | null;
  logoPosition?: RecapLogoPosition;
  logoScalePct?: number;
  logoOpacity?: number;
  channelHandle?: string;
  aspectTemplate?: RecapAspectTemplate;
  topTitleText?: string;
  bottomTagText?: string;
}

export interface RenderRecapVideoOptions {
  videoFile: File;
  segments: RecapSegment[];
  voice: RecapVoiceId;
  speed: number;
  deliveryStyle: RecapDeliveryStyle;
  subtitleMode?: RecapRenderSubtitleMode;
  applyPermanentBlur?: boolean;
  sourceSubtitles?: SubtitleSegment[];
  overlayStyle?: Partial<OverlayStyleConfig>;
  overlayMode?: OverlayDisplayMode;
  slangMode?: boolean;
  bgmFile?: File | null;
  bgmVolume?: number;
  branding?: RenderRecapBrandingInput;
  onEvent?: (event: RecapRenderStreamEvent) => void;
  signal?: AbortSignal;
}

export interface RenderRecapVideoResult {
  renderedFile: File;
  downloadUrl: string;
  syncedSegments: RecapSegment[];
  remappedOriginalSegments: SubtitleSegment[];
  subtitleModeUsed: RecapRenderSubtitleMode;
  burnedInSubtitles: boolean;
  totalDurationSec: number;
}

/**
 * Full Slice 2 Recap Video Render Pipeline (with Server Restart / `/tmp` Auto-Recovery):
 * 1. Uploads `videoFile` in 8 MB chunks + optional Custom BGM & Channel Logo assets.
 * 2. Calls `POST /api/recap/render` and streams real-time NDJSON progress (Edge-TTS + 1-Pass Jump-Cut + Blur + Subtitles + Branding + BGM).
 * 3. Automatically recovers & re-uploads if App Server restarts ("Starting Server...") mid-session.
 * 4. Downloads the rendered MP4 in 8 MB chunks and wraps it in a browser `File`.
 */
export async function renderRecapVideoStream(
  options: RenderRecapVideoOptions
): Promise<RenderRecapVideoResult> {
  const {
    videoFile,
    segments,
    voice,
    speed,
    deliveryStyle,
    subtitleMode = 'none',
    applyPermanentBlur = false,
    sourceSubtitles = [],
    overlayStyle,
    overlayMode = 'myanmar',
    slangMode = false,
    bgmFile = null,
    bgmVolume = 0.12,
    branding,
    onEvent,
    signal,
  } = options;

  const maxServerRecoveries = 2;
  let doneEvent: Extract<RecapRenderStreamEvent, { type: 'done' }> | null =
    null;

  for (let recoveryAttempt = 0; recoveryAttempt <= maxServerRecoveries; recoveryAttempt++) {
    const forceFreshUpload = recoveryAttempt > 0;

    // Step 1 (Parallel Overlap): Launch Pre-TTS + 3x-parallel Video Upload + optional BGM/Logo uploads simultaneously!
    const [preTtsJobId, uploadId, bgmUploadId, logoUploadId] = await Promise.all([
      startPreTtsSynthesis({
        segments,
        voice,
        speed,
        deliveryStyle,
        signal,
      }),
      uploadVideoInChunks(
        videoFile,
        (upPct, upMsg) => {
          onEvent?.({
            type: 'progress',
            pct: Math.max(1, Math.min(11, Math.round((upPct / 100) * 11))),
            phase: 'upload',
            message: upMsg,
          });
        },
        signal,
        forceFreshUpload
      ),
      bgmFile
        ? uploadRecapAssetFile(
            bgmFile,
            'bgm',
            (msg) =>
              onEvent?.({
                type: 'progress',
                pct: 11,
                phase: 'upload',
                message: msg,
              }),
            signal,
            forceFreshUpload
          )
        : Promise.resolve(undefined),
      branding?.logoFile
        ? uploadRecapAssetFile(
            branding.logoFile,
            'logo',
            (msg) =>
              onEvent?.({
                type: 'progress',
                pct: 12,
                phase: 'upload',
                message: msg,
              }),
            signal,
            forceFreshUpload
          )
        : Promise.resolve(undefined),
    ]);

    const brandingPayload: RecapBrandingPayload | undefined = branding
      ? {
          ...(logoUploadId ? { logoUploadId } : {}),
          logoPosition: branding.logoPosition,
          logoScalePct: branding.logoScalePct,
          logoOpacity: branding.logoOpacity,
          channelHandle: branding.channelHandle,
          aspectTemplate: branding.aspectTemplate,
          topTitleText: branding.topTitleText,
          bottomTagText: branding.bottomTagText,
        }
      : undefined;

    // Step 2: Stream NDJSON from POST /api/recap/render
    let response: Response;
    try {
      response = await fetch('/api/recap/render', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          uploadId,
          ...(preTtsJobId ? { preTtsJobId } : {}),
          bgmUploadId,
          bgmVolume,
          branding: brandingPayload,
          segments,
          voice,
          speed,
          deliveryStyle,
          subtitleMode,
          applyPermanentBlur,
          sourceSubtitles,
          overlayStyle,
          overlayMode,
          slangMode,
        }),
        signal,
      });
    } catch (netErr) {
      if (signal?.aborted) throw netErr;
      if (isTransientNetworkError(netErr) && recoveryAttempt < maxServerRecoveries) {
        const waitMs = GATEWAY_RETRY_DELAYS_MS[recoveryAttempt] || 4000;
        onEvent?.({
          type: 'progress',
          pct: 12,
          phase: 'upload',
          message: `App Server ချိတ်ဆက်မှု ခေတ္တပြတ်တောက်သွားသည် — ${Math.round(
            waitMs / 1000
          )}s စောင့်ပြီး အလိုအလျောက် ပြန်ချိတ်ဆက်မည်...`,
        });
        await abortableSleep(waitMs, undefined, signal);
        continue;
      }
      throw netErr;
    }

    const resContentType = (response.headers.get('content-type') || '').toLowerCase();
    if (!response.ok || !response.body || resContentType.includes('text/html')) {
      const rawErr = await response.text().catch(() => '');
      if (
        isGatewayRestartResponse(response.status, rawErr) &&
        recoveryAttempt < maxServerRecoveries
      ) {
        const waitMs = GATEWAY_RETRY_DELAYS_MS[recoveryAttempt] || 4500;
        onEvent?.({
          type: 'progress',
          pct: 10,
          phase: 'upload',
          message: `App Server ခေတ္တပြန်စနေသည် ("Starting Server...") — ${Math.round(
            waitMs / 1000
          )}s စောင့်ပြီး ဗီဒီယိုဖိုင် ပြန်တင်၍ အလိုအလျောက် Render ဆက်လုပ်မည်...`,
        });
        await abortableSleep(waitMs, undefined, signal);
        continue;
      }
      throw new Error(
        `Recap video render failed (HTTP ${response.status}): ${rawErr.slice(
          0,
          200
        )}`
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let activeJobId: string | undefined;
    let shouldRecoverReupload = false;

    const onAbort = () => {
      if (activeJobId) {
        fetch(`/api/recap/render-cancel/${encodeURIComponent(activeJobId)}`, {
          method: 'POST',
        }).catch(() => {});
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let explicitStreamError: Error | null = null;

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          let event: RecapRenderStreamEvent;
          try {
            event = JSON.parse(line) as RecapRenderStreamEvent;
          } catch {
            continue;
          }

          if ('jobId' in event && event.jobId) {
            activeJobId = event.jobId;
          }

          if (event.type === 'error') {
            if (
              isMissingUploadOnServerError(event.message) &&
              recoveryAttempt < maxServerRecoveries
            ) {
              shouldRecoverReupload = true;
              break;
            }
            explicitStreamError = new Error(event.message);
            throw explicitStreamError;
          }
          if (event.type === 'progress') {
            const mappedPct = Math.max(
              12,
              Math.min(95, Math.round(12 + (event.pct / 100) * 83))
            );
            onEvent?.({
              ...event,
              pct: mappedPct,
            });
          } else if (event.type === 'done') {
            doneEvent = event;
          }
        }
        if (shouldRecoverReupload) break;
      }

      if (!shouldRecoverReupload && buffer.trim()) {
        try {
          const trailing = JSON.parse(buffer.trim()) as RecapRenderStreamEvent;
          if ('jobId' in trailing && trailing.jobId) {
            activeJobId = trailing.jobId;
          }
          if (trailing.type === 'error') {
            if (
              isMissingUploadOnServerError(trailing.message) &&
              recoveryAttempt < maxServerRecoveries
            ) {
              shouldRecoverReupload = true;
            } else {
              explicitStreamError = new Error(trailing.message);
              throw explicitStreamError;
            }
          } else if (trailing.type === 'done') {
            doneEvent = trailing;
          }
        } catch (e) {
          if (explicitStreamError) throw explicitStreamError;
          if (e instanceof Error && e.message && !e.message.includes('JSON')) {
            throw e;
          }
        }
      }
    } catch (readErr) {
      if (signal?.aborted) {
        signal.removeEventListener('abort', onAbort);
        throw readErr;
      }
      if (explicitStreamError) {
        signal?.removeEventListener('abort', onAbort);
        throw explicitStreamError;
      }
      if (!activeJobId) {
        signal?.removeEventListener('abort', onAbort);
        if (
          isTransientNetworkError(readErr) &&
          recoveryAttempt < maxServerRecoveries
        ) {
          shouldRecoverReupload = true;
        } else {
          throw readErr;
        }
      }
    }

    if (shouldRecoverReupload) {
      signal?.removeEventListener('abort', onAbort);
      const waitMs = GATEWAY_RETRY_DELAYS_MS[recoveryAttempt] || 3500;
      onEvent?.({
        type: 'progress',
        pct: 8,
        phase: 'upload',
        message: `Server ခေတ္တပြန်စသွားသဖြင့် ယာယီဖိုင်များကို အလိုအလျောက် ပြန်တင်၍ Render ပြန်စတင်နေပါသည်...`,
      });
      await abortableSleep(waitMs, undefined, signal);
      continue;
    }

    // Fallback Polling: If reverse proxy closed the NDJSON stream early while FFmpeg/TTS is still running
    if (!doneEvent && activeJobId && !signal?.aborted) {
      const pollStart = Date.now();
      const maxPollMs = 15 * 60 * 1000;
      let consecutive404Count = 0;

      while (!doneEvent && Date.now() - pollStart < maxPollMs) {
        if (signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        await abortableSleep(700, undefined, signal);
        if (signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }

        try {
          const statusRes = await fetch(
            `/api/recap/render-status/${encodeURIComponent(activeJobId)}`,
            { signal }
          );
          if (statusRes.status === 404) {
            consecutive404Count++;
            // If container restarted and lost active job entirely, break to trigger clean re-upload recovery
            if (consecutive404Count >= 3 && recoveryAttempt < maxServerRecoveries) {
              shouldRecoverReupload = true;
              break;
            }
            continue;
          }
          if (!statusRes.ok) continue;
          consecutive404Count = 0;
          const statusText = await statusRes.text().catch(() => '');
          if (isGatewayRestartResponse(statusRes.status, statusText)) continue;

          const statusData = JSON.parse(statusText) as {
            jobId: string;
            status: 'running' | 'done' | 'error';
            pct: number;
            phase: 'tts' | 'ffmpeg' | 'done';
            message: string;
            downloadUrl?: string;
            syncedSegments?: RecapSegment[];
            remappedOriginalSegments?: SubtitleSegment[];
            subtitleModeUsed?: RecapRenderSubtitleMode;
            burnedInSubtitles?: boolean;
            totalDurationSec?: number;
            error?: string;
          };

          if (statusData.status === 'error') {
            throw new Error(statusData.error || 'Recap video render failed.');
          }

          if (statusData.status === 'running') {
            const mappedPct = Math.max(
              12,
              Math.min(95, Math.round(12 + (statusData.pct / 100) * 83))
            );
            onEvent?.({
              type: 'progress',
              jobId: activeJobId,
              pct: mappedPct,
              phase: statusData.phase === 'done' ? 'ffmpeg' : statusData.phase,
              message: statusData.message,
            });
          } else if (
            statusData.status === 'done' &&
            statusData.downloadUrl &&
            statusData.syncedSegments
          ) {
            doneEvent = {
              type: 'done',
              jobId: activeJobId,
              downloadUrl: statusData.downloadUrl,
              syncedSegments: statusData.syncedSegments,
              remappedOriginalSegments: statusData.remappedOriginalSegments,
              subtitleModeUsed: statusData.subtitleModeUsed,
              burnedInSubtitles: statusData.burnedInSubtitles,
              totalDurationSec: statusData.totalDurationSec ?? 0,
            };
            break;
          }
        } catch (pollErr) {
          if (signal?.aborted) throw pollErr;
          if (!isTransientNetworkError(pollErr)) {
            signal?.removeEventListener('abort', onAbort);
            throw pollErr;
          }
        }
      }
    }

    signal?.removeEventListener('abort', onAbort);

    if (shouldRecoverReupload && recoveryAttempt < maxServerRecoveries) {
      const waitMs = GATEWAY_RETRY_DELAYS_MS[recoveryAttempt] || 4000;
      onEvent?.({
        type: 'progress',
        pct: 8,
        phase: 'upload',
        message: `Server ခေတ္တပြန်စသွားသဖြင့် အလိုအလျောက် ပြန်တင်ပို့ပြီး Render ပြန်စနေပါသည်...`,
      });
      await abortableSleep(waitMs, undefined, signal);
      continue;
    }

    if (doneEvent) break;
  }

  if (!doneEvent) {
    throw new Error(
      'Render stream closed before returning the completed Recap MP4.'
    );
  }

  // Step 3: Download rendered MP4 in 8 MB chunks (bypasses Cloud Run 32 MB response cap)
  onEvent?.({
    type: 'progress',
    pct: 96,
    phase: 'ffmpeg',
    message: 'Loading rendered Recap MP4 into Studio Preview Player...',
  });

  const mp4Blob = await downloadRenderedVideoInChunks(
    doneEvent.downloadUrl,
    (dlPct, dlMsg) => {
      onEvent?.({
        type: 'progress',
        pct: Math.max(96, Math.min(99, Math.round(96 + (dlPct / 100) * 3))),
        phase: 'ffmpeg',
        message: dlMsg,
      });
    },
    signal
  );

  const baseName = (videoFile.name || 'movie').replace(/\.[^/.]+$/, '');
  const usedSubMode: RecapRenderSubtitleMode =
    doneEvent.subtitleModeUsed ?? subtitleMode;
  const aspectTag = branding?.aspectTemplate === 'tiktok_9_16' ? '_9x16' : '';
  const renderedFileName =
    usedSubMode === 'original_translated'
      ? `recap_subtitled${aspectTag}_${baseName}.mp4`
      : `recap${aspectTag}_${baseName}.mp4`;
  const renderedFile = new File([mp4Blob], renderedFileName, {
    type: 'video/mp4',
  });

  onEvent?.(doneEvent);

  return {
    renderedFile,
    downloadUrl: doneEvent.downloadUrl,
    syncedSegments: doneEvent.syncedSegments,
    remappedOriginalSegments: Array.isArray(doneEvent.remappedOriginalSegments)
      ? doneEvent.remappedOriginalSegments
      : [],
    subtitleModeUsed: usedSubMode,
    burnedInSubtitles: Boolean(doneEvent.burnedInSubtitles),
    totalDurationSec: doneEvent.totalDurationSec,
  };
}

