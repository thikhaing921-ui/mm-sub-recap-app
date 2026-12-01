import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import express from 'express';
import { ThinkingLevel, Type } from '@google/genai';
import {
  GEMINI_QUALITY_TRANSLATE_MODELS,
  GeminiCandidateClient,
  TEMP_MEDIA_ROOT,
  buildGeminiCandidateClients,
  buildOrderedApiKeys,
  ensurePadaukFontDir,
  execFileAsync,
  getRecentServerKeyCallCount,
  getServerKeyRpmWaitMs,
  formatGeminiPoolExhaustedError,
  isExplicitDailyRpdError,
  isGeminiQuotaError,
  isGeminiServerOverloadError,
  isModelUnsupportedForKey,
  isPermanentModelNotFoundError,
  isServerKeyDead,
  isServerKeyModelDailyExhausted,
  isTimeoutErrorMessage,
  markModelUnsupportedForKey,
  markServerKeyDead,
  markServerKeyModelDailyExhausted,
  nextServerRrStartIndex,
  recordServerKeyCall,
  resolveSupportedTranslationModel,
  sleepServerAbortable,
  withHardTimeout,
} from '../shared';
import type {
  RecapAspectTemplate,
  RecapBrandingPayload,
  RecapDeliveryStyle,
  RecapLogoPosition,
  RecapRenderStreamEvent,
  RecapRenderSubtitleMode,
  RecapSegment,
  RecapVoiceId,
} from '../../src/types/recap';
import { hasMyanmarScript } from '../../src/utils/srt.ts';
import type {
  OverlayDisplayMode,
  OverlayStyleConfig,
  SubtitleSegment,
} from '../../src/types/subtitle';
import {
  ENERGETIC_MASTER_AUDIO_FILTER,
  SUPPORTED_RECAP_VOICES,
  probeMediaDurationSec,
  synthesizeAndPolishRecapSegment,
} from '../services/edgeTtsService';

const CHUNK_DURATION_SEC = 120; // 2-minute chunks
const DEFAULT_RECAP_FFMPEG_TIMEOUT_MS = (() => {
  const raw = Number(process.env.RECAP_FFMPEG_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 900_000;
})();
const RECAP_DEBUG_LOG_PATH = path.join(os.tmpdir(), 'mm-subtitle-recap-debug.log');

function appendRecapDebugLog(line: string): void {
  try {
    fs.mkdirSync(path.dirname(RECAP_DEBUG_LOG_PATH), { recursive: true });
    const sanitizedLine = String(line || '')
      .replace(/AIza[0-9A-Za-z_-]{20,}/g, 'AIza***')
      .replace(/gsk_[0-9A-Za-z_-]{16,}/g, 'gsk_***')
      .replace(/github_pat_[0-9A-Za-z_]{16,}/g, 'github_pat_***')
      .replace(/(SESSDATA|cookiesText|bilibiliSessdata)\s*[=:]\s*[^\s;,&]+/gi, '$1=***');
    fs.appendFileSync(
      RECAP_DEBUG_LOG_PATH,
      `[${new Date().toISOString()}] ${sanitizedLine}\n`
    );
  } catch {
    // Ignore file logging errors
  }
}

export interface RichRecapSrtItem {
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

interface ParsedRecapChunkResponse {
  segments: Array<{
    sourceStart?: number;
    sourceEnd?: number;
    text?: string;
  }>;
  characterNames?: string[];
}

/**
 * Enforces Recap Studio V2 Strict Spoken Burmese & Zero-Opinion / Banned-Word Sanitization:
 * - Converts literary markers (`သည်/၏/၌/သောကြောင့်`) to natural spoken Burmese (`တယ်/တာ/ပါတယ်`)
 * - Strips strictly banned endings/words: `"~တာပေါ့"`, `"~ဗျ"`, `"~ဗျာ"`, `"~ရှာတယ်"`, `"~ပါတော့သည်"`, `"~ဖြစ်သည်"`, `"~၏"`, `"သူမ"`
 * - Strips narrator commentary/fluff (`"ရယ်ရတယ်နော်"`, `"ချစ်ဖို့ကောင်းနေတာပဲနော်"`, `"တကယ့်ကို ရယ်ချင်စရာပါပဲ"`, etc.)
 * - Caps each beat to at most 2 punchy sentences so it never exceeds the 24–32 word budget.
 */
export function sanitizeServerRecapBeatText(rawText: string): string {
  let text = (rawText || '').trim();
  if (!text) return '';

  // 1. Strip banned narrator meta-commentary & cheesy reaction clauses
  text = text
    .replace(/တကယ့်?ကို\s*ရယ်ချင်စရာ(?:လေး)?ပါပဲ[။!]*/g, '')
    .replace(/ရယ်ရတယ်နော်[။!]*/g, '')
    .replace(/ချစ်ဖို့ကောင်းနေတာပဲနော်[။!]*/g, '')
    .replace(/ချစ်စရာကောင်းလိုက်တာနော်[။!]*/g, '')
    .replace(/သနားစရာကောင်းပြီး\s*/g, '')
    .replace(/လောကကြီးမှာ\s*[^၊။]+[၊။]\s*/g, '')
    .replace(
      /ပျော်စရာမြင်ကွင်းလေးနဲ့ပဲ\s*ပြီးဆုံးသွားခဲ့ပါတော့တယ်[။!]*/g,
      'ဇာတ်လမ်းလေးက ဒီမှာတင် ပြီးဆုံးသွားတော့တယ်။'
    );

  // 2. Replace banned pronouns & literary markers with natural spoken Burmese
  // (NEVER force-append or force-replace natural spoken endings with "~ပါတယ်။")
  text = text
    .replace(/သူမ၏/g, 'သူ့ရဲ့')
    .replace(/သူမကို/g, 'သူ့ကို')
    .replace(/သူမက/g, 'သူက')
    .replace(/သူမ/g, 'သူ')
    .replace(/သောကြောင့်/g, 'တာကြောင့်')
    .replace(/သဖြင့်/g, 'တဲ့အတွက်')
    .replace(/မည်ဖြစ်သည်/g, 'တော့မှာပဲ')
    .replace(/ပါတော့သည်(?=[။\s]|$)/g, 'တော့တယ်')
    .replace(/ဖြစ်လေသည်(?=[။\s]|$)/g, 'ဖြစ်သွားတယ်')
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
    .replace(/၏(?=\s|[က-အ])/g, 'ရဲ့');

  // 3. Replace strictly banned conversational filler endings (~တာပေါ့, ~ဗျ, ~ဗျာ, ~ရှာတယ်)
  // without forcing stiff "~ပါတယ်။" endings
  text = text
    .replace(/နေခဲ့တာပေါ့/g, 'နေခဲ့တယ်')
    .replace(/လိုက်တာပေါ့/g, 'လိုက်တယ်')
    .replace(/သွားတာပေါ့/g, 'သွားတယ်')
    .replace(/ခဲ့တာပေါ့/g, 'ခဲ့တယ်')
    .replace(/ဖြစ်တာပေါ့/g, 'ဖြစ်သွားတယ်')
    .replace(/တာပေါ့(?=[။\s]|$)/g, 'တယ်')
    .replace(/ရှာပါတယ်(?=[။\s]|$)/g, 'လိုက်တယ်')
    .replace(/ရှာတော့တယ်(?=[။\s]|$)/g, 'တော့တယ်')
    .replace(/ရှာတယ်(?=[။\s]|$)/g, 'တယ်')
    .replace(/ခင်ဗျာ(?=[။\s]|$)/g, '')
    .replace(/ဗျာ(?=[။\s]|$)/g, '')
    .replace(/ဗျ(?=[။\s]|$)/g, '');

  // 4. Enforce max 2 sentences per atomic beat while preserving natural spoken endings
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
    text += '။';
  }
  return text;
}

/**
 * Formats a RichRecapSrtItem with its Stage 2A Audio STT speaker gender
 * AND Stage 2B Vision OCR on-screen caption / scene speaker cues.
 */
function formatRichSrtLineForRecapPrompt(
  item: RichRecapSrtItem,
  chunkStart: number,
  chunkEnd: number
): string {
  const s = Math.max(chunkStart, item.startTime).toFixed(1);
  const e = Math.min(chunkEnd, item.endTime).toFixed(1);

  const isOcr = item.isVisualOcr || item.source === 'visual_ocr';
  const cues: string[] = [];
  if (isOcr) {
    cues.push('On-Screen OCR Text');
  } else {
    cues.push('Spoken Audio');
  }
  if (item.speakerGender && item.speakerGender !== 'unknown') {
    cues.push(`Voice:${item.speakerGender}`);
  }
  if (item.sceneSpeakerHint) {
    cues.push(`Scene:${item.sceneSpeakerHint}`);
  }
  if (item.speakerHint) {
    cues.push(`Note:${item.speakerHint}`);
  }

  const cueTag = cues.length > 0 ? `[${cues.join(' · ')}] ` : '';
  const textPart =
    item.burmeseText &&
    item.originalText &&
    item.burmeseText !== item.originalText
      ? `${item.originalText} | ${item.burmeseText}`
      : item.burmeseText || item.originalText;

  return `[${s}s - ${e}s] ${cueTag}${textPart}`;
}

/**
 * Robust JSON extraction & recovery for Recap chunks.
 */
function parseRecapJsonSafely(rawText: string): ParsedRecapChunkResponse {
  const withoutThink = (rawText || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .trim();

  const cleaned = withoutThink
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!cleaned) {
    throw new Error('Empty JSON output from model.');
  }

  const parseFlexibleTimestampValue = (val: unknown): number | undefined => {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string') {
      const clean = val.trim().replace(/s$/i, '').replace(',', '.');
      if (!clean) return undefined;
      if (clean.includes(':')) {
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
      }
      const num = Number(clean);
      if (Number.isFinite(num)) return num;
    }
    return undefined;
  };

  const normalizeSegmentArray = (
    arr: any[]
  ): Array<{ sourceStart?: number; sourceEnd?: number; text?: string }> => {
    return arr
      .filter((item) => item && typeof item === 'object')
      .map((item) => {
        const text = String(
          item.text ??
            item.burmese ??
            item.burmeseText ??
            item.narration ??
            item.script ??
            item.content ??
            ''
        ).trim();
        const rawStart =
          item.sourceStart ?? item.startTime ?? item.start ?? item.from;
        const rawEnd = item.sourceEnd ?? item.endTime ?? item.end ?? item.to;
        return {
          sourceStart: parseFlexibleTimestampValue(rawStart),
          sourceEnd: parseFlexibleTimestampValue(rawEnd),
          text,
        };
      })
      .filter((item) => item.text && item.text.length > 0);
  };

  const normalizeCandidate = (parsed: any): ParsedRecapChunkResponse | null => {
    if (!parsed) return null;
    if (Array.isArray(parsed)) {
      const segs = normalizeSegmentArray(parsed);
      if (segs.length > 0) return { segments: segs };
      return null;
    }
    if (typeof parsed === 'object') {
      const candidateArr =
        (Array.isArray(parsed.segments) && parsed.segments) ||
        (Array.isArray(parsed.recap) && parsed.recap) ||
        (Array.isArray(parsed.items) && parsed.items) ||
        (Array.isArray(parsed.narration) && parsed.narration) ||
        null;
      if (candidateArr) {
        const segs = normalizeSegmentArray(candidateArr);
        if (segs.length > 0) {
          return {
            segments: segs,
            characterNames: Array.isArray(parsed.characterNames)
              ? parsed.characterNames
              : undefined,
          };
        }
      }
    }
    return null;
  };

  try {
    const direct = normalizeCandidate(JSON.parse(cleaned));
    if (direct) return direct;
  } catch {
    // Fall through
  }

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const slice = cleaned.slice(firstBrace, lastBrace + 1);
    try {
      const recovered = normalizeCandidate(JSON.parse(slice));
      if (recovered) return recovered;
    } catch {
      try {
        const healed = normalizeCandidate(JSON.parse(`${slice}]}`));
        if (healed) return healed;
      } catch {
        // Fall through
      }
    }
  }

  const firstBracket = cleaned.indexOf('[');
  if (firstBracket !== -1 && lastBrace > firstBracket) {
    const arraySlice = `${cleaned.slice(firstBracket, lastBrace + 1)}]`;
    try {
      const recoveredArr = normalizeCandidate(JSON.parse(arraySlice));
      if (recoveredArr) return recoveredArr;
    } catch {
      // Fall through
    }
  }

  throw new Error('Model returned malformed JSON for recap chunk.');
}

function parseStoryboardDataUrl(dataUrl?: string): {
  mimeType: string;
  base64Data: string;
} | null {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const match = dataUrl
    .trim()
    .match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return null;
  const sub = match[1].toLowerCase() === 'jpg' ? 'jpeg' : match[1].toLowerCase();
  return {
    mimeType: `image/${sub}`,
    base64Data: match[2].replace(/\s+/g, ''),
  };
}

interface ServerEpisodeContinuityInput {
  partNumber?: number;
  totalParts?: number;
  rollingStorySummary?: string;
}

function resolveStoryArcRole(
  chunkIndex: number,
  totalChunks: number,
  episodeContinuity?: ServerEpisodeContinuityInput
): {
  roleTag: 'OPENING_HOOK' | 'BODY_ESCALATION' | 'CLIMAX_ENDING';
  roleInstruction: string;
} {
  const partNum = Math.max(1, Number(episodeContinuity?.partNumber) || 1);
  const totalParts = Math.max(1, Number(episodeContinuity?.totalParts) || 1);
  const isContinuationPart = partNum > 1;
  const isFinalEpisodePart = partNum >= totalParts;

  if (isContinuationPart && chunkIndex === 0) {
    return {
      roleTag: 'BODY_ESCALATION',
      roleInstruction: `STORY ARC ROLE: [EPISODE_PART_${partNum}_OF_${totalParts}_CONTINUATION] — Continue 100% seamlessly from Part ${
        partNum - 1
      }'s ending narration and story summary. NEVER re-introduce the movie, NEVER say "ဒီဇာတ်ကားကတော့...", and NEVER repeat events already covered in Part ${
        partNum - 1
      }. Jump straight into the next on-screen action in spoken Burmese (အပြောစကား).`,
    };
  }
  if (!isContinuationPart && isFinalEpisodePart && chunkIndex === 0 && totalChunks === 1) {
    return {
      roleTag: 'OPENING_HOOK',
      roleInstruction:
        'STORY ARC ROLE: [OPENING_HOOK + COMPLETE_SHORT_ARC] — Open Beat #1 with an immediate action/visual hook on screen (zero generic moral intro), track every visual gag & plot beat chronologically, and close the final beat with the concrete on-screen resolution (no cheesy meta sign-off).',
    };
  }
  if (chunkIndex === 0) {
    return {
      roleTag: 'OPENING_HOOK',
      roleInstruction:
        'STORY ARC ROLE: [OPENING_HOOK] (Opening Chunk) — Start immediately with the concrete visual action and characters on screen in spoken Burmese (အပြောစကား). Do NOT conclude the movie at the end of this chunk.',
    };
  }
  if (chunkIndex === totalChunks - 1 && isFinalEpisodePart) {
    return {
      roleTag: 'CLIMAX_ENDING',
      roleInstruction:
        'STORY ARC ROLE: [CLIMAX_ENDING] (Final Chunk) — Continue seamlessly from PREVIOUS CHUNK NARRATION CONTEXT (do NOT re-introduce the movie). Narrate the final payoff and end cleanly on the final on-screen action without narrator commentary.',
    };
  }
  return {
    roleTag: 'BODY_ESCALATION',
    roleInstruction:
      'STORY ARC ROLE: [BODY_ESCALATION] (Middle Continuation Chunk) — Continue 100% seamlessly from PREVIOUS CHUNK NARRATION CONTEXT. NEVER re-introduce the movie or repeat opening phrases. Escalate the conflict, visual gags, and character actions smoothly.',
  };
}

/**
 * PASS 2 SYSTEM PROMPT: Recap Studio V2 Strict Word-Budget, Atomic Beats & Zero-Opinion Storytelling
 */
const V7_RECAP_SYSTEM_PROMPT = `Role: You are an Elite Burmese Movie Recap Scriptwriter & Visual Storyteller (Master of Tight V7 Spoken Burmese / အပြောစကား).

Task: Transform the provided scene timeline (combining the VISUAL SCENE LOG of costumes/props/visual gags with the SRT DIALOGUE PLOT GROUND TRUTH) into tight, chronological 7s–9s atomic Burmese Movie Recap narration beats.

STRICT BEAT LENGTH & WORD-BUDGET RULES (PREVENT EXCEEDING VIDEO DURATION):
1. Atomic 7s–9s Story Beats:
   - Target 7s to 9s atomic story beats scene-by-scene (~18–26 beats for a 3-minute video, or ~14–16 beats per 2-minute chunk).
   - Strictly limit EVERY beat to 24–32 Burmese words MAXIMUM (1 to 2 punchy sentences MAX per beat).
   - NEVER write 3-sentence paragraphs!
   - For a ~3-minute video, total script word count MUST stay around ~700–760 Burmese words so that at 1.3x–1.4x Edge-TTS speed, the final narration duration sits tightly at ~90%–95% of the original video duration — NEVER let narration duration exceed the source scene's duration!
2. SRT Dialogue = Plot Ground Truth + Visual Fusion:
   - The provided SRT Dialogue is the absolute Plot Ground Truth. NEVER invent reasons, motives, or plot twists that contradict the SRT dialogue.
   - Fuse concrete visual details from the Visual Scene Log / Storyboard (costumes, props, facial expressions, kneeling, smirks, visual gags like a giant cat, golden drill, dog translator with glasses, emperor costume) directly into the action of the dialogue beat.
3. STRICT NEGATIVE CONSTRAINT — ZERO Narrator Opinions, Morals, or Fluff:
   - Narrate ONLY what is actually happening on screen and what characters say/do in lively, gripping everyday spoken Burmese storytelling style.
   - STRICTLY FORBIDDEN narrator commentary, meta-remarks, moralizing, or cheesy reactions:
     NEVER write "ရယ်ရတယ်နော်", "ချစ်ဖို့ကောင်းနေတာပဲနော်", "လောကကြီးမှာ...", "သနားစရာကောင်းပြီး...", "တကယ့်ကို ရယ်ချင်စရာပါပဲ", "ပျော်စရာမြင်ကွင်းလေးနဲ့ပဲ ပြီးဆုံးသွားခဲ့ပါတော့တယ်".
   - STRICTLY BANNED endings and words:
     NEVER use "~တာပေါ့", "~ဗျ", "~ဗျာ", "~ရှာတယ်", "~ပါတော့သည်", "~ဖြစ်သည်", "~၏", "သူမ".
   - Use natural, varied everyday spoken Burmese storytelling endings (avoid repeating stiff "~ပါတယ်။" on every sentence):
     "~တယ်။", "~လိုက်တယ်။", "~တော့တယ်။", "~သွားရော။", "~လိုက်ရော။", "~နေတာ။", "~ဖြစ်သွားပြီ။", "~မဟုတ်ဘူး။", "~ပဲ။", "~ခဲ့တယ်။".

FEW-SHOT ATOMIC BURMESE BEAT EXAMPLES (7s–8s pacing, 1–2 sentences, 24–30 words, concrete visual + dialogue fusion, natural spoken endings, zero fluff):
- Example Beat 1 (sourceStart: 0.0, sourceEnd: 7.5):
  "ဧကရာဇ်ဝတ်စုံ ဝတ်ထားတဲ့ လူငယ်လေးက ရွှေရောင်လွန်ပူကြီးကို ကိုင်ပြီး နန်းတော်တံခါးရှေ့မှာ မတ်တပ်ရပ်နေတယ်။ အစောင့်တွေက လန့်ပြီး လှံတွေနဲ့ ဝိုင်းချိန်လိုက်တဲ့အခါ သူက လုံးဝမကြောက်ဘဲ ပြုံးပြလိုက်ရော။"
- Example Beat 2 (sourceStart: 7.5, sourceEnd: 15.5):
  "အဲဒီအချိန်မှာပဲ မျက်မှန်တပ်ထားတဲ့ ခွေးလေးက ဘာသာပြန်စက်နဲ့ လူစကားပြောပြီး ရတနာသေတ္တာသော့ကို တောင်းလိုက်တယ်။ ဘုရင်ကြီးက အံ့ဩသွားပေမဲ့ သဘောတူညီချက်အတိုင်း မြေပုံစာရွက်ကို ထုတ်ပေးလိုက်ရတော့တယ်။"
- Example Beat 3 (sourceStart: 15.5, sourceEnd: 23.0):
  "နောက်ကွယ်ကနေ ဧရာမကြောင်ကြီး ရုတ်တရက် ခုန်ဆင်းလာပြီး ရွှေသေတ္တာကို လက်သည်းနဲ့ ဆွဲယူသွားရော။ သူတို့နှစ်ယောက်လည်း အချိန်မဆိုင်းဘဲ ကြောင်ကြီးနောက်ကို အမြန်ပြေးလိုက်သွားကြတော့တယ်။"`;

const RECAP_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    segments: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          sourceStart: {
            type: Type.NUMBER,
            description:
              'Scene beat start time in seconds on the absolute video timeline',
          },
          sourceEnd: {
            type: Type.NUMBER,
            description:
              'Scene beat end time in seconds on the absolute video timeline (target 7s–9s per beat)',
          },
          text: {
            type: Type.STRING,
            description:
              'Tight 1–2 sentence (24–32 words max) spoken Burmese recap beat with zero narrator opinions and zero banned words',
          },
        },
        required: ['sourceStart', 'sourceEnd', 'text'],
      },
    },
    characterNames: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'Character name mappings used in this chunk for continuity',
    },
  },
  required: ['segments'],
};

const LIGHT_THINKING_VARIANTS: Array<{
  thinking: 'budget_light' | 'level_low' | 'budget_zero' | 'omitted';
  useSchema: boolean;
}> = [
  { thinking: 'budget_light', useSchema: true },
  { thinking: 'level_low', useSchema: true },
  { thinking: 'budget_zero', useSchema: true },
  { thinking: 'omitted', useSchema: true },
  { thinking: 'omitted', useSchema: false },
];

/**
 * PASS 2 (OR SINGLE-PASS): Generates atomic 7s–9s Recap beats for a 2-minute chunk
 * enforcing 24–32 Burmese words/beat, 1–2 sentences max, zero narrator opinions,
 * and fusing the Cached Visual Scene Log with the SRT Plot Ground Truth.
 */
async function executeSingleRecapChunk(params: {
  chunkIndex: number;
  totalChunks: number;
  chunkStart: number;
  chunkEnd: number;
  storyboardDataUrl?: string;
  storyboardDataUrls?: string[];
  visionSceneLog?: string;
  chunkSrtItems: RichRecapSrtItem[];
  glossaryContext: string;
  establishedCharacters: string[];
  recentNarrations: string[];
  episodeContinuity?: ServerEpisodeContinuityInput;
  candidateClients: GeminiCandidateClient[];
  geminiModelChain: string[];
  startSegmentId: number;
  isAborted: () => boolean;
}): Promise<{
  segments: RecapSegment[];
  characterNames: string[];
  modelUsed: string;
}> {
  const {
    chunkIndex,
    totalChunks,
    chunkStart,
    chunkEnd,
    storyboardDataUrl,
    storyboardDataUrls,
    visionSceneLog,
    chunkSrtItems,
    glossaryContext,
    establishedCharacters,
    recentNarrations,
    episodeContinuity,
    candidateClients,
    geminiModelChain,
    startSegmentId,
    isAborted,
  } = params;

  const chunkDur = Math.max(1, chunkEnd - chunkStart);
  const rawUrls =
    Array.isArray(storyboardDataUrls) && storyboardDataUrls.length > 0
      ? storyboardDataUrls
      : storyboardDataUrl
      ? [storyboardDataUrl]
      : [];

  // Only attach raw images in Pass 2 if we don't already have a Pass 1 visionSceneLog
  const storyboardImgs = !visionSceneLog
    ? rawUrls
        .slice(0, 4)
        .map((u) => parseStoryboardDataUrl(u))
        .filter((x): x is { mimeType: string; base64Data: string } => Boolean(x))
    : [];

  if (
    chunkSrtItems.length === 0 &&
    !visionSceneLog &&
    storyboardImgs.length === 0
  ) {
    return {
      segments: [],
      characterNames: [],
      modelUsed: geminiModelChain[0] || 'skipped-empty-window',
    };
  }

  const { roleTag, roleInstruction } = resolveStoryArcRole(
    chunkIndex,
    totalChunks,
    episodeContinuity
  );

  // Target 7s–9s atomic beats (~15 beats per 120s chunk; ~22 beats for a 180s 3-min video)
  const targetAtomicBeats = Math.max(
    2,
    Math.min(20, Math.round(chunkDur / 7.8))
  );
  const minBeats = Math.max(2, targetAtomicBeats - 2);
  const maxBeats = Math.min(22, targetAtomicBeats + 2);
  // Word budget: ~700–760 Burmese words per 180s (3 min) -> ~4.05 words/sec of video
  const chunkWordBudgetMax = Math.max(
    60,
    Math.round((chunkDur / 180) * 740)
  );

  const chunkSrtLines = chunkSrtItems
    .slice(0, 140)
    .map((item) => formatRichSrtLineForRecapPrompt(item, chunkStart, chunkEnd))
    .join('\n');

  const hasVisionOcrLines = chunkSrtItems.some(
    (item) => item.isVisualOcr || item.source === 'visual_ocr'
  );

  const userPrompt = [
    `VIDEO CHUNK ${chunkIndex + 1} OF ${totalChunks} — [${roleTag}]`,
    `ABSOLUTE TIMELINE WINDOW: ${chunkStart.toFixed(1)}s to ${chunkEnd.toFixed(1)}s (Duration: ${chunkDur.toFixed(1)}s)`,
    `STRICT PACING & WORD BUDGET FOR THIS CHUNK:
- Target ${minBeats} to ${maxBeats} atomic story beats (~7s–9s per beat).
- EVERY beat MUST be 1 to 2 punchy sentences MAX (strictly 24–32 Burmese words per beat).
- Total Burmese words across this entire ${chunkDur.toFixed(0)}s chunk MUST NOT exceed ~${chunkWordBudgetMax} words (so 1.3x–1.4x Edge-TTS narration stays at 90%–95% of video duration and NEVER exceeds the original video duration!).`,
    roleInstruction,
    visionSceneLog
      ? `\n=== PASS 1 CACHED VISUAL SCENE LOG (EXACT COSTUMES, PROPS, FACIAL EXPRESSIONS & VISUAL GAGS) ===
${visionSceneLog}
(Weave these concrete visual details — outfits, props, expressions, visual gags — into the matching timestamp beats below!)`
      : storyboardImgs.length > 0
      ? `\nATTACHED 3×3 SCENE STORYBOARD CONTACT SHEET(S):
- Inspect the timestamped panels across ${chunkStart.toFixed(1)}s–${chunkEnd.toFixed(1)}s for exact costumes, props, facial expressions, and visual gags.`
      : '',
    hasVisionOcrLines
      ? `\nPRE-EXTRACTED VISION OCR & SPEAKER CUES INCLUDED:
- Lines tagged [On-Screen OCR Text] were extracted from the screen. Integrate their meaning into the third-person action.`
      : '',
    glossaryContext
      ? `\nSERIES GLOSSARY / CHARACTER NAMES:\n${glossaryContext}`
      : '',
    establishedCharacters.length > 0
      ? `\nESTABLISHED CHARACTERS SO FAR:\n${establishedCharacters.join(', ')}`
      : '',
    episodeContinuity?.rollingStorySummary
      ? `\nPREVIOUS EPISODE PARTS SUMMARY (Part 1..${Math.max(
          1,
          (episodeContinuity.partNumber || 2) - 1
        )} of ${episodeContinuity.totalParts || '?'} — Keep character names & plot 100% consistent, do NOT repeat these prior events):\n${episodeContinuity.rollingStorySummary}`
      : '',
    recentNarrations.length > 0
      ? `\nPREVIOUS CHUNK NARRATION CONTEXT (Continue seamlessly — do NOT repeat):\n${recentNarrations.join('\n')}`
      : '',
    chunkSrtLines
      ? `\n=== FULL SRT DIALOGUE & ON-SCREEN OCR TIMELINE (STRICT PLOT GROUND TRUTH: ${chunkStart.toFixed(1)}s – ${chunkEnd.toFixed(1)}s) ===
CRITICAL GROUND TRUTH RULE: The SRT lines below are the absolute Plot Ground Truth. NEVER invent plot reasons, motives, or twists that contradict these SRT lines!
${chunkSrtLines}`
      : '\n(No subtitle text in this window — narrate the concrete physical actions and visual gags directly from the Visual Scene Log / Storyboard.)',
    `\nFINAL CHECKLIST BEFORE OUTPUTTING JSON:
1. Return ${minBeats}–${maxBeats} chronological atomic beats covering [${chunkStart.toFixed(1)}, ${chunkEnd.toFixed(1)}] (~7s–9s per beat).
2. Each beat "text" MUST be 1–2 sentences (24–32 Burmese words max). NEVER write 3-sentence paragraphs!
3. ZERO narrator opinions, morals, or cheesy commentary ("ရယ်ရတယ်နော်", "ချစ်ဖို့ကောင်းနေတာပဲနော်", "လောကကြီးမှာ...", "တကယ့်ကို ရယ်ချင်စရာပါပဲ" are STRICTLY FORBIDDEN).
4. ZERO banned endings/words ("~တာပေါ့", "~ဗျ", "~ဗျာ", "~ရှာတယ်", "~ပါတော့သည်", "~ဖြစ်သည်", "~၏", "သူမ" are STRICTLY FORBIDDEN).`,
  ]
    .filter(Boolean)
    .join('\n');

  let parsedChunkResult: ParsedRecapChunkResponse | null = null;
  let lastChunkError = 'Unknown generation error';
  let modelUsed = geminiModelChain[0] || 'gemini-4-hydrogen';
  const perAttemptTimeoutMs = 45_000;

  // Stage 3 — Burmese Writer: Movie Recap Script (Gemini Dedicated, 100% Gemini Quota)
  // Locked Chain: ['gemini-4-hydrogen', 'gemini-3.8-flash']
  // Key-First, Model-Second with per-model rateLimitedGeminiKeyIndices scope & Light Thinking
  // ZERO silent fallback to Groq, OpenRouter, or flash-lite models.
  if (candidateClients.length === 0) {
    throw new Error(
      `STAGE_POOL_EXHAUSTED [Gemini Burmese Writer (${geminiModelChain.join(' -> ')})]: မြန်မာစာ Recap Script ရေးသားရန် Gemini API Key လိုအပ်ပါသည်။ Gemini API Key (AIza...) ထည့်သွင်းပြီး Resume နှိပ်ပါ။ (No Gemini API key configured for Stage 3 Burmese Recap Writer. Add a Gemini API key and click Resume.)`
    );
  }

  const startKeyIdx = nextServerRrStartIndex('gemini', candidateClients.length);
  const deadGeminiKeyIndices = new Set<number>();
  let sawQuotaExhausted = false;
  let sawExplicitDailyRpd = false;
  let sawServerOverload = false;
  let sawTimeout = false;

  let consecutiveHydrogenTransient = 0;

  outerGeminiLoop: for (const modelName of geminiModelChain) {
    // Strictly per-model scope: a 429 on gemini-4-hydrogen MUST NOT skip gemini-3.8-flash across the key pool
    const rateLimitedGeminiKeyIndices = new Set<number>();

    // Order keys by Round-Robin cursor, prioritizing keys with immediately open 60s RPM slot (waitMs === 0)
    const orderedGeminiIndices: number[] = [];
    for (let kOffset = 0; kOffset < candidateClients.length; kOffset++) {
      orderedGeminiIndices.push((startKeyIdx + kOffset) % candidateClients.length);
    }
    orderedGeminiIndices.sort((a, b) => {
      const waitA = getServerKeyRpmWaitMs('gemini', candidateClients[a].keyFingerprint, modelName);
      const waitB = getServerKeyRpmWaitMs('gemini', candidateClients[b].keyFingerprint, modelName);
      return waitA - waitB;
    });

    for (const clientIdx of orderedGeminiIndices) {
      if (isAborted()) break outerGeminiLoop;

      if (
        deadGeminiKeyIndices.has(clientIdx) ||
        rateLimitedGeminiKeyIndices.has(clientIdx)
      ) {
        continue;
      }

      const { client, keyFingerprint } = candidateClients[clientIdx];
      if (isServerKeyDead('gemini', keyFingerprint)) {
        deadGeminiKeyIndices.add(clientIdx);
        continue;
      }
      if (
        isModelUnsupportedForKey(keyFingerprint, modelName) ||
        isServerKeyModelDailyExhausted('gemini', keyFingerprint, modelName)
      ) {
        continue;
      }

      // Zero-RPM-Hit Pre-Flight Pacing (Hydrogen: 4 RPM / 15s same-key, Flash: 8 RPM / 7.5s same-key)
      const rpmWaitMs = getServerKeyRpmWaitMs('gemini', keyFingerprint, modelName);
      if (rpmWaitMs > 0) {
        if (rpmWaitMs <= 18_000) {
          await sleepServerAbortable(rpmWaitMs, isAborted);
          if (isAborted()) break outerGeminiLoop;
        } else {
          rateLimitedGeminiKeyIndices.add(clientIdx);
          continue;
        }
      }

      const activeVariants = modelName.startsWith('gemini-4-')
        ? LIGHT_THINKING_VARIANTS.filter(
            (v) => v.thinking !== 'budget_light' && v.thinking !== 'budget_zero'
          )
        : LIGHT_THINKING_VARIANTS;

      const attemptDeadlineAt = Date.now() + perAttemptTimeoutMs;
      for (let vIdx = 0; vIdx < activeVariants.length; vIdx++) {
        if (Date.now() >= attemptDeadlineAt) break;
        const remainingTimeoutMs = Math.max(3_000, attemptDeadlineAt - Date.now());
        const variant = activeVariants[vIdx];
        const thinkingPatch =
          variant.thinking === 'budget_light'
            ? { thinkingConfig: { thinkingBudget: 512 } }
            : variant.thinking === 'level_low'
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
            : variant.thinking === 'budget_zero'
            ? { thinkingConfig: { thinkingBudget: 0 } }
            : {};

        const userParts: Array<
          | { text: string }
          | { inlineData: { mimeType: string; data: string } }
        > = [];
        for (const img of storyboardImgs) {
          userParts.push({
            inlineData: {
              mimeType: img.mimeType,
              data: img.base64Data,
            },
          });
        }
        userParts.push({ text: userPrompt });

        try {
          recordServerKeyCall('gemini', keyFingerprint, modelName);
          const response = await withHardTimeout(
            client.models.generateContent({
              model: modelName,
              contents: [
                {
                  role: 'user',
                  parts: userParts,
                },
              ],
              config: {
                systemInstruction: V7_RECAP_SYSTEM_PROMPT,
                ...(variant.useSchema
                  ? {
                      responseMimeType: 'application/json',
                      responseSchema: RECAP_RESPONSE_SCHEMA,
                    }
                  : { responseMimeType: 'application/json' }),
                ...thinkingPatch,
              },
            }),
            perAttemptTimeoutMs ? remainingTimeoutMs : perAttemptTimeoutMs,
            `Recap chunk ${chunkIndex + 1} (${modelName})`
          );

          const parsed = parseRecapJsonSafely(response.text || '');
          if (parsed.segments.length > 0) {
            parsedChunkResult = parsed;
            modelUsed = modelName;
            break outerGeminiLoop;
          }
        } catch (err: any) {
          const msg = String(err?.message || err || '');
          lastChunkError = msg;
          appendRecapDebugLog(
            `Chunk ${chunkIndex + 1}/${totalChunks} Gemini [${modelName}] key#${clientIdx} variant=${variant.thinking}/${variant.useSchema} err: ${msg.slice(0, 220)}`
          );

          const isKeyInvalid =
            msg.includes('API_KEY_INVALID') ||
            msg.toLowerCase().includes('api key not valid') ||
            msg.includes('403') ||
            msg.includes('PERMISSION_DENIED') ||
            msg.toLowerCase().includes('free tier is not available');

          if (isKeyInvalid) {
            deadGeminiKeyIndices.add(clientIdx);
            markServerKeyDead('gemini', keyFingerprint);
            if (deadGeminiKeyIndices.size >= candidateClients.length) {
              break outerGeminiLoop;
            }
            break;
          }

          if (isPermanentModelNotFoundError(msg)) {
            markModelUnsupportedForKey(keyFingerprint, modelName);
            break;
          }

          const lowerMsg = msg.toLowerCase();
          const isConfigRejected =
            lowerMsg.includes('thinking') ||
            lowerMsg.includes('response_schema') ||
            lowerMsg.includes('responsemimetype') ||
            (msg.includes('INVALID_ARGUMENT') && !isKeyInvalid);

          if (
            isConfigRejected &&
            vIdx < activeVariants.length - 1
          ) {
            continue;
          }

          const isTransient5xx =
            isGeminiServerOverloadError(msg) ||
            isTimeoutErrorMessage(msg) ||
            msg.includes('500') ||
            msg.includes('502') ||
            msg.includes('504') ||
            lowerMsg.includes('fetch failed') ||
            lowerMsg.includes('econnreset');

          if (modelName === 'gemini-4-hydrogen' && isTransient5xx) {
            consecutiveHydrogenTransient += 1;
          }

          if (isGeminiServerOverloadError(msg)) {
            sawServerOverload = true;
            rateLimitedGeminiKeyIndices.add(clientIdx);
            if (modelName === 'gemini-4-hydrogen' && consecutiveHydrogenTransient >= 3) {
              break;
            }
            await sleepServerAbortable(800, isAborted);
            break;
          }

          if (isGeminiQuotaError(msg)) {
            sawQuotaExhausted = true;
            rateLimitedGeminiKeyIndices.add(clientIdx);
            if (isExplicitDailyRpdError(msg)) {
              sawExplicitDailyRpd = true;
              markServerKeyModelDailyExhausted('gemini', keyFingerprint, modelName);
            }
            break;
          }

          if (isTimeoutErrorMessage(msg) || isTransient5xx) {
            if (isTimeoutErrorMessage(msg)) {
              sawTimeout = true;
            } else {
              sawServerOverload = true;
            }
            rateLimitedGeminiKeyIndices.add(clientIdx);
            if (modelName === 'gemini-4-hydrogen' && consecutiveHydrogenTransient >= 3) {
              break;
            }
            await sleepServerAbortable(800, isAborted);
            break;
          }

          rateLimitedGeminiKeyIndices.add(clientIdx);
          break;
        }
      }
      if (modelName === 'gemini-4-hydrogen' && consecutiveHydrogenTransient >= 3) {
        appendRecapDebugLog(
          `Chunk ${chunkIndex + 1}/${totalChunks} Gemini [${modelName}] hit 3 consecutive transient errors — falling back to next model.`
        );
        break;
      }
    }
  }

  if (!parsedChunkResult || !Array.isArray(parsedChunkResult.segments)) {
    if ((sawServerOverload || sawTimeout) && !sawQuotaExhausted) {
      throw new Error(
        `Google Gemini Server ခေတ္တဝန်အားများနေပါသည် (HTTP 503 High Demand / Timeout — Quota ပြည့်ခြင်းမဟုတ်ပါ)။ Chunk ${chunkIndex + 1}/${totalChunks} အတွက် စက္ကန့်အနည်းငယ်စောင့်ပြီး Resume ပြန်နှိပ်ပါ။`
      );
    }
    if (deadGeminiKeyIndices.size >= candidateClients.length) {
      throw new Error(
        `ထည့်သွင်းထားသော Gemini API Key များသည် Free Tier သုံးခွင့်မရှိသော Project (HTTP 403) သို့မဟုတ် Key မှားယွင်းနေပါသည်။ API Key Monitor တွင် "Key စစ်မည်" နှိပ်၍ စစ်ဆေးပါ။ [${lastChunkError.slice(0, 180)}]`
      );
    }
    const poolKind: 'rpm' | 'rpd' =
      sawExplicitDailyRpd || isExplicitDailyRpdError(lastChunkError) ? 'rpd' : 'rpm';
    throw new Error(
      formatGeminiPoolExhaustedError({
        chain: geminiModelChain,
        kind: poolKind,
        detail: lastChunkError,
        label: `Chunk ${chunkIndex + 1}/${totalChunks}`,
      })
    );
  }

  const rawSegs = parsedChunkResult.segments;
  const looksRelative =
    chunkStart > 0 &&
    rawSegs.every(
      (s) =>
        typeof s.sourceEnd === 'number' && s.sourceEnd <= chunkDur + 5
    );

  let nextId = startSegmentId;
  const normalizedSegments: RecapSegment[] = [];
  for (const item of rawSegs) {
    const text = sanitizeServerRecapBeatText(String(item.text || ''));
    if (!text) continue;

    let sStart = Number(item.sourceStart) || 0;
    let sEnd = Number(item.sourceEnd) || sStart + 8;

    if (looksRelative) {
      sStart += chunkStart;
      sEnd += chunkStart;
    }

    sStart = Math.max(chunkStart, Math.min(chunkEnd - 0.5, sStart));
    sEnd = Math.max(sStart + 1.0, Math.min(chunkEnd, sEnd));

    normalizedSegments.push({
      id: nextId++,
      sourceStart: Number(sStart.toFixed(2)),
      sourceEnd: Number(sEnd.toFixed(2)),
      text,
    });
  }

  const characterNames = Array.isArray(parsedChunkResult.characterNames)
    ? parsedChunkResult.characterNames
        .map((c) => (typeof c === 'string' ? c.trim() : ''))
        .filter(Boolean)
    : [];

  return {
    segments: normalizedSegments,
    characterNames,
    modelUsed,
  };
}

function buildProviderPoolsFromBody(body: {
  geminiApiKey?: string;
  geminiApiKeyPool?: string[];
  groqApiKey?: string;
  groqApiKeyPool?: string[];
  preferredModel?: string;
}) {
  let candidateClients: GeminiCandidateClient[] = [];
  try {
    candidateClients = buildGeminiCandidateClients(
      body.geminiApiKey,
      Array.isArray(body.geminiApiKeyPool) ? body.geminiApiKeyPool : []
    );
  } catch {
    candidateClients = [];
  }

  const groqKeys = buildOrderedApiKeys(
    body.groqApiKey,
    Array.isArray(body.groqApiKeyPool) ? body.groqApiKeyPool : []
  );

  const preferredResolved = resolveSupportedTranslationModel(
    body.preferredModel || GEMINI_QUALITY_TRANSLATE_MODELS[0]
  );
  const geminiModelChain = Array.from(
    new Set([preferredResolved, ...GEMINI_QUALITY_TRANSLATE_MODELS])
  );

  return {
    candidateClients,
    groqKeys,
    geminiModelChain,
  };
}

export function createRecapRouter(): express.Router {
  const router = express.Router();

  /**
   * Fast Single-Chunk Endpoint (`POST /api/recap/generate-chunk`)
   * Called chunk-by-chunk from the browser (Pass 2 Script Writer).
   */
  router.post(
    '/api/recap/generate-chunk',
    express.json({ limit: '25mb' }),
    async (req, res) => {
      let clientAborted = false;
      res.on('close', () => {
        if (!res.writableEnded) {
          clientAborted = true;
        }
      });

      try {
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
          chunkIndex?: number;
          totalChunks?: number;
          chunkStart?: number;
          chunkEnd?: number;
          storyboardDataUrl?: string;
          storyboardDataUrls?: string[];
          visionSceneLog?: string;
          chunkSrtItems?: RichRecapSrtItem[];
          glossaryContext?: string;
          establishedCharacters?: string[];
          recentNarrations?: string[];
          episodeContinuity?: ServerEpisodeContinuityInput;
          startSegmentId?: number;
          geminiApiKey?: string;
          geminiApiKeyPool?: string[];
          groqApiKey?: string;
          groqApiKeyPool?: string[];
          preferredModel?: string;
        };

        const {
          candidateClients,
          groqKeys,
          geminiModelChain,
        } = buildProviderPoolsFromBody(body);

        if (candidateClients.length === 0 && groqKeys.length === 0) {
          res.status(400).json({
            error:
              'No API Key configured. Please add your Gemini API Key in the top-right Keys modal.',
          });
          return;
        }

        const chunkIndex = Math.max(0, Number(body.chunkIndex) || 0);
        const totalChunks = Math.max(1, Number(body.totalChunks) || 1);
        const chunkStart = Math.max(0, Number(body.chunkStart) || 0);
        const chunkEnd = Math.max(
          chunkStart + 1,
          Number(body.chunkEnd) || chunkStart + CHUNK_DURATION_SEC
        );

        const chunkSrtItems: RichRecapSrtItem[] = Array.isArray(body.chunkSrtItems)
          ? body.chunkSrtItems
              .map((item: any) => ({
                startTime: Number(item.startTime) || 0,
                endTime: Number(item.endTime) || 0,
                originalText: String(item.originalText || '').trim(),
                burmeseText: String(item.burmeseText || '').trim(),
                source: item.source === 'visual_ocr' ? ('visual_ocr' as const) : ('audio' as const),
                isVisualOcr: Boolean(item.isVisualOcr || item.source === 'visual_ocr'),
                speakerGender: item.speakerGender ? String(item.speakerGender) : undefined,
                speakerHint: item.speakerHint ? String(item.speakerHint) : undefined,
                sceneSpeakerHint: item.sceneSpeakerHint
                  ? String(item.sceneSpeakerHint)
                  : undefined,
              }))
              .filter((item) => item.originalText || item.burmeseText)
          : [];

        appendRecapDebugLog(
          `POST /api/recap/generate-chunk start chunk=${chunkIndex + 1}/${totalChunks} srtCount=${chunkSrtItems.length} hasVisionLog=${Boolean(body.visionSceneLog)} hasStoryboard=${Boolean(body.storyboardDataUrl || body.storyboardDataUrls?.length)} keys(G=${candidateClients.length},Gr=${groqKeys.length})`
        );

        const result = await executeSingleRecapChunk({
          chunkIndex,
          totalChunks,
          chunkStart,
          chunkEnd,
          storyboardDataUrl: body.storyboardDataUrl,
          storyboardDataUrls: body.storyboardDataUrls,
          visionSceneLog: body.visionSceneLog,
          chunkSrtItems,
          glossaryContext: (body.glossaryContext || '').trim(),
          establishedCharacters: Array.isArray(body.establishedCharacters)
            ? body.establishedCharacters
            : [],
          recentNarrations: Array.isArray(body.recentNarrations)
            ? body.recentNarrations
            : [],
          episodeContinuity:
            body.episodeContinuity && typeof body.episodeContinuity === 'object'
              ? {
                  partNumber: Number(body.episodeContinuity.partNumber) || undefined,
                  totalParts: Number(body.episodeContinuity.totalParts) || undefined,
                  rollingStorySummary: String(
                    body.episodeContinuity.rollingStorySummary || ''
                  )
                    .trim()
                    .slice(0, 1400),
                }
              : undefined,
          candidateClients,
          geminiModelChain,
          startSegmentId: Math.max(1, Number(body.startSegmentId) || 1),
          isAborted: () => clientAborted,
        });

        appendRecapDebugLog(
          `POST /api/recap/generate-chunk OK chunk=${chunkIndex + 1}/${totalChunks} model=${result.modelUsed} segs=${result.segments.length}`
        );
        res.json(result);
      } catch (err: any) {
        const errMsg = String(err?.message || err || 'Failed to generate Burmese Movie Recap chunk.');
        appendRecapDebugLog(
          `POST /api/recap/generate-chunk FAIL: ${errMsg}`
        );
        const statusCode = errMsg.includes('STAGE_POOL_EXHAUSTED')
          ? 429
          : errMsg.includes('HTTP 503') || errMsg.includes('High Demand')
          ? 503
          : 500;
        res.status(statusCode).json({
          error: errMsg,
        });
      }
    }
  );

  // ==========================================================================
  // SLICE 2: CHUNKED VIDEO UPLOAD, ENERGETIC EDGE-TTS & MAX 8S JUMP-CUT RENDER
  // ==========================================================================

  /**
   * 1. `POST /api/recap/upload-chunk`
   * Writes raw binary chunks (up to 16 MB each) directly to disk to bypass Cloud Run's 32 MB limit
   * and prevent Buffer.concat RAM bloat. Supports positional `chunkOffset` writes for 3x parallel upload.
   */
  router.post(
    '/api/recap/upload-chunk',
    express.raw({ type: '*/*', limit: '20mb' }),
    async (req, res) => {
      try {
        pruneStaleRecapTempFiles();

        const uploadId = String(
          req.query.uploadId || req.headers['x-upload-id'] || ''
        ).trim();
        const chunkIndex = Number(
          req.query.chunkIndex ?? req.headers['x-chunk-index'] ?? 0
        );
        const totalChunks = Number(
          req.query.totalChunks ?? req.headers['x-total-chunks'] ?? 1
        );
        const rawChunkOffset =
          req.query.chunkOffset ?? req.headers['x-chunk-offset'];
        const hasChunkOffset =
          rawChunkOffset !== undefined && String(rawChunkOffset).trim() !== '';
        const chunkOffset = hasChunkOffset ? Number(rawChunkOffset) : -1;
        const rawFilename = String(
          req.query.filename || req.headers['x-filename'] || 'source_video.mp4'
        );

        if (!/^[a-zA-Z0-9_-]{6,64}$/.test(uploadId)) {
          res.status(400).json({ error: 'Invalid uploadId format.' });
          return;
        }
        if (
          !Number.isInteger(chunkIndex) ||
          chunkIndex < 0 ||
          chunkIndex > 10000 ||
          !Number.isInteger(totalChunks) ||
          totalChunks < 1 ||
          totalChunks > 10000
        ) {
          res.status(400).json({ error: 'Invalid chunk index parameters.' });
          return;
        }
        if (
          hasChunkOffset &&
          (!Number.isInteger(chunkOffset) ||
            chunkOffset < 0 ||
            chunkOffset > 2 * 1024 * 1024 * 1024)
        ) {
          res.status(400).json({ error: 'Invalid chunkOffset parameter.' });
          return;
        }
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          res.status(400).json({ error: 'Empty binary chunk received.' });
          return;
        }

        const safeExtMatch = rawFilename.match(/\.(mp4|mkv|mov|webm|avi|m4v)$/i);
        const ext = safeExtMatch ? safeExtMatch[0].toLowerCase() : '.mp4';
        const safeFileName = path.basename(rawFilename).slice(0, 160);

        const uploadsBaseDir = path.resolve(os.tmpdir(), 'recap_uploads');
        const uploadDir = path.resolve(uploadsBaseDir, uploadId);
        if (!uploadDir.startsWith(uploadsBaseDir + path.sep)) {
          res.status(400).json({ error: 'Invalid upload path.' });
          return;
        }
        await fs.promises.mkdir(uploadDir, { recursive: true });

        const targetFilePath = path.resolve(uploadDir, `source_video${ext}`);
        if (!targetFilePath.startsWith(uploadDir + path.sep)) {
          res.status(400).json({ error: 'Invalid target file path.' });
          return;
        }
        const metaFilePath = path.join(uploadDir, 'meta.json');

        if (hasChunkOffset) {
          // Positional write without O_TRUNC so 3x parallel chunk uploads never clobber each other
          const fh = await fs.promises.open(
            targetFilePath,
            fs.constants.O_CREAT | fs.constants.O_RDWR,
            0o600
          );
          try {
            await fh.write(req.body, 0, req.body.length, chunkOffset);
          } finally {
            await fh.close();
          }
          if (chunkIndex === 0) {
            await fs.promises
              .writeFile(
                metaFilePath,
                JSON.stringify({ fileName: safeFileName, ext }),
                'utf8'
              )
              .catch(() => {});
          }
        } else if (chunkIndex === 0) {
          await fs.promises.writeFile(targetFilePath, req.body);
          await fs.promises
            .writeFile(
              metaFilePath,
              JSON.stringify({ fileName: safeFileName, ext }),
              'utf8'
            )
            .catch(() => {});
        } else {
          await fs.promises.appendFile(targetFilePath, req.body);
        }

        uploadedVideoRegistry.set(uploadId, {
          filePath: targetFilePath,
          uploadDir,
          fileName: safeFileName,
          createdAt: Date.now(),
        });

        res.json({
          ok: true,
          uploadId,
          chunkIndex,
          totalChunks,
          bytesWritten: req.body.length,
        });
      } catch (err: any) {
        appendRecapDebugLog(
          `POST /api/recap/upload-chunk FAIL: ${String(err?.message || err)}`
        );
        res.status(500).json({
          error: err?.message || 'Failed to write video chunk to disk.',
        });
      }
    }
  );

  /**
   * 1B. `POST /api/recap/upload-asset`
   * Uploads small optional Recap assets (`bgm` audio up to 25 MB, or `logo` image up to 5 MB)
   * with strict extension allowlist and path confinement inside `os.tmpdir()/recap_uploads`.
   */
  router.post(
    '/api/recap/upload-asset',
    express.raw({ type: '*/*', limit: '26mb' }),
    async (req, res) => {
      try {
        pruneStaleRecapTempFiles();

        const assetId = String(
          req.query.assetId || req.headers['x-asset-id'] || ''
        ).trim();
        const assetTypeRaw = String(
          req.query.assetType || req.headers['x-asset-type'] || ''
        )
          .trim()
          .toLowerCase();
        const rawFilename = String(
          req.query.filename || req.headers['x-filename'] || 'asset'
        );

        if (!/^[a-zA-Z0-9_-]{6,64}$/.test(assetId)) {
          res.status(400).json({ error: 'Invalid assetId format.' });
          return;
        }
        if (assetTypeRaw !== 'bgm' && assetTypeRaw !== 'logo') {
          res
            .status(400)
            .json({ error: 'Invalid assetType. Expected "bgm" or "logo".' });
          return;
        }
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          res.status(400).json({ error: 'Empty asset file received.' });
          return;
        }

        const maxBytes =
          assetTypeRaw === 'logo' ? 5 * 1024 * 1024 : 25 * 1024 * 1024;
        if (req.body.length > maxBytes) {
          res.status(413).json({
            error:
              assetTypeRaw === 'logo'
                ? 'Logo image must be 5 MB or smaller.'
                : 'BGM audio file must be 25 MB or smaller.',
          });
          return;
        }

        const extMatch =
          assetTypeRaw === 'logo'
            ? rawFilename.match(/\.(png|jpg|jpeg|webp)$/i)
            : rawFilename.match(/\.(mp3|wav|m4a|aac|ogg|flac)$/i);
        if (!extMatch) {
          res.status(400).json({
            error:
              assetTypeRaw === 'logo'
                ? 'Unsupported logo format. Please upload PNG, JPG, or WebP.'
                : 'Unsupported BGM audio format. Please upload MP3, WAV, M4A, AAC, OGG, or FLAC.',
          });
          return;
        }
        const ext = extMatch[0].toLowerCase();

        const uploadsBaseDir = path.resolve(os.tmpdir(), 'recap_uploads');
        const assetDir = path.resolve(uploadsBaseDir, assetId);
        if (!assetDir.startsWith(uploadsBaseDir + path.sep)) {
          res.status(400).json({ error: 'Invalid asset path.' });
          return;
        }
        await fs.promises.mkdir(assetDir, { recursive: true });

        const targetFilePath = path.resolve(assetDir, `${assetTypeRaw}_asset${ext}`);
        if (!targetFilePath.startsWith(assetDir + path.sep)) {
          res.status(400).json({ error: 'Invalid asset file path.' });
          return;
        }

        await fs.promises.writeFile(targetFilePath, req.body);
        await fs.promises
          .writeFile(
            path.join(assetDir, 'asset_meta.json'),
            JSON.stringify({
              assetType: assetTypeRaw,
              fileName: path.basename(rawFilename).slice(0, 120),
              ext,
            }),
            'utf8'
          )
          .catch(() => {});

        uploadedAssetRegistry.set(assetId, {
          assetType: assetTypeRaw,
          filePath: targetFilePath,
          assetDir,
          fileName: path.basename(rawFilename).slice(0, 120),
          createdAt: Date.now(),
        });

        res.json({
          ok: true,
          assetId,
          assetType: assetTypeRaw,
          bytesWritten: req.body.length,
        });
      } catch (err: any) {
        appendRecapDebugLog(
          `POST /api/recap/upload-asset FAIL: ${String(err?.message || err)}`
        );
        res.status(500).json({
          error: err?.message || 'Failed to save uploaded asset file.',
        });
      }
    }
  );

  /**
   * 2. `POST /api/recap/preview-voice`
   * Synthesizes a 1-sentence Burmese voice audition sample using Pure Node.js Edge-TTS + FFmpeg polish.
   */
  router.post(
    '/api/recap/preview-voice',
    express.json({ limit: '1mb' }),
    async (req, res) => {
      const tempDir = path.join(
        os.tmpdir(),
        `recap_voice_preview_${crypto.randomBytes(6).toString('hex')}`
      );
      try {
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
          voice?: RecapVoiceId;
          speed?: number;
          deliveryStyle?: RecapDeliveryStyle;
          sampleText?: string;
        };

        const voice: RecapVoiceId =
          body.voice && SUPPORTED_RECAP_VOICES.includes(body.voice)
            ? body.voice
            : 'my-MM-ThihaNeural';
        const speed = Number.isFinite(Number(body.speed))
          ? Math.max(1.1, Math.min(1.5, Number(body.speed)))
          : 1.2;
        const deliveryStyle: RecapDeliveryStyle =
          body.deliveryStyle === 'natural' ? 'natural' : 'energetic';

        const defaultSample =
          voice === 'my-MM-NilarNeural'
            ? 'မင်္ဂလာပါရှင်၊ အခုတင်ဆက်ပေးမှာကတော့ စိတ်ဝင်စားစရာ မြန်မာ Movie Recap ဇာတ်လမ်းကောင်းလေးပဲ ဖြစ်ပါတယ်။'
            : 'မင်္ဂလာပါခင်ဗျာ၊ အခုတင်ဆက်ပေးမှာကတော့ စိတ်လှုပ်ရှားစရာ မြန်မာ Movie Recap ဇာတ်လမ်းကောင်းလေးပဲ ဖြစ်ပါတယ်။';

        const text = (body.sampleText || '').trim() || defaultSample;

        await fs.promises.mkdir(tempDir, { recursive: true });
        const result = await synthesizeAndPolishRecapSegment({
          text,
          voice,
          speed,
          deliveryStyle,
          outputDir: tempDir,
          filePrefix: 'preview_sample',
          isFinalSegment: true,
        });

        const audioBuffer = await fs.promises.readFile(result.audioFilePath);
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Cache-Control', 'no-store');
        res.send(audioBuffer);
      } catch (err: any) {
        appendRecapDebugLog(
          `POST /api/recap/preview-voice FAIL: ${String(err?.message || err)}`
        );
        res.status(500).json({
          error: err?.message || 'Failed to synthesize voice preview.',
        });
      } finally {
        try {
          await fs.promises.rm(tempDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  );

  /**
   * 2B. `POST /api/recap/pre-tts`
   * Launches background Edge-TTS synthesis (8x parallel, fast WAV mode) while the client
   * uploads the source video + optional BGM/Logo in parallel, overlapping upload & TTS time!
   */
  router.post(
    '/api/recap/pre-tts',
    express.json({ limit: '5mb' }),
    async (req, res) => {
      try {
        pruneStaleRecapTempFiles();

        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
          segments?: Array<{ text?: string }>;
          voice?: RecapVoiceId;
          speed?: number;
          deliveryStyle?: RecapDeliveryStyle;
        };

        const rawSegments = Array.isArray(body.segments) ? body.segments : [];
        const validTexts = rawSegments
          .map((s) => String(s?.text || '').trim().slice(0, 2000))
          .filter((t) => t.length > 0);

        if (validTexts.length === 0 || validTexts.length > 250) {
          res.status(400).json({
            error: 'Invalid segments list for Pre-TTS (must be 1..250 items).',
          });
          return;
        }

        const voice: RecapVoiceId =
          body.voice && SUPPORTED_RECAP_VOICES.includes(body.voice)
            ? body.voice
            : 'my-MM-ThihaNeural';
        const speed = Number.isFinite(Number(body.speed))
          ? Math.max(1.1, Math.min(1.5, Number(body.speed)))
          : 1.2;
        const deliveryStyle: RecapDeliveryStyle =
          body.deliveryStyle === 'natural' ? 'natural' : 'energetic';

        const preTtsJobId = `pretts_${Date.now()}_${crypto
          .randomBytes(5)
          .toString('hex')}`;
        const preTtsBaseDir = path.resolve(os.tmpdir(), 'recap_pre_tts');
        const preTtsDir = path.resolve(preTtsBaseDir, preTtsJobId);
        if (!preTtsDir.startsWith(preTtsBaseDir + path.sep)) {
          res.status(400).json({ error: 'Invalid pre-TTS directory path.' });
          return;
        }
        await fs.promises.mkdir(preTtsDir, { recursive: true });

        const totalSegs = validTexts.length;
        const entry: PreTtsJobEntry = {
          preTtsJobId,
          preTtsDir,
          voice,
          speed,
          deliveryStyle,
          segmentCount: totalSegs,
          completedCount: 0,
          status: 'running',
          cancelled: false,
          createdAt: Date.now(),
          promise: Promise.resolve([]),
        };

        const runPreTts = async (): Promise<
          Array<{ audioFilePath: string; durationSec: number }>
        > => {
          const results: Array<{ audioFilePath: string; durationSec: number }> =
            new Array(totalSegs);
          const concurrency = Math.min(8, totalSegs);
          let nextIdx = 0;

          const worker = async () => {
            while (nextIdx < totalSegs) {
              if (entry.cancelled) return;
              const currentIdx = nextIdx++;
              const isFinalSegment = currentIdx === totalSegs - 1;
              const synthRes = await synthesizeAndPolishRecapSegment({
                text: validTexts[currentIdx],
                voice,
                speed,
                deliveryStyle,
                outputDir: preTtsDir,
                filePrefix: `seg_${String(currentIdx).padStart(4, '0')}`,
                isFinalSegment,
                fastWavForMasterPass: true,
              });
              results[currentIdx] = synthRes;
              entry.completedCount++;
            }
          };

          try {
            await Promise.all(
              Array.from({ length: concurrency }, () => worker())
            );
            if (entry.cancelled) {
              throw new Error('Pre-TTS cancelled.');
            }
            entry.status = 'done';
            return results;
          } catch (err: any) {
            entry.status = 'error';
            entry.error = String(err?.message || err);
            throw err;
          }
        };

        entry.promise = runPreTts();
        // Prevent unhandled rejection if caller disconnects before /render consumes it
        entry.promise.catch(() => {});
        preTtsRegistry.set(preTtsJobId, entry);

        appendRecapDebugLog(
          `POST /api/recap/pre-tts started id=${preTtsJobId} segs=${totalSegs} voice=${voice} speed=${speed}x`
        );

        res.json({
          ok: true,
          preTtsJobId,
          segmentCount: totalSegs,
        });
      } catch (err: any) {
        appendRecapDebugLog(
          `POST /api/recap/pre-tts FAIL: ${String(err?.message || err)}`
        );
        res.status(500).json({
          error: err?.message || 'Failed to start Pre-TTS synthesis.',
        });
      }
    }
  );

  /**
   * 3. `POST /api/recap/render`
   * Streams NDJSON progress (with 2-second heartbeat keep-alive AND background job status tracking
   * via `GET /api/recap/render-status/:jobId` so proxy disconnects never stop the render!):
   * - Step A: Edge-TTS Dubbing (`my-MM-ThihaNeural` / `my-MM-NilarNeural`, `1.1x–1.5x`, `energetic`/`natural`, 8x parallel)
   *           with instant RIFF WAV $T_{\text{audio}}$ measurement & optional Pre-TTS overlap reuse.
   * - Step B: Ultra-Low-RAM 2-vCPU Max 8-Second Jump-Cut FFmpeg Video Render (`1.0x` normal playback speed,
   *           original audio strictly muted `-an`, single-pass master voice polish + optional Custom BGM).
   */
  router.post(
    '/api/recap/render',
    express.json({ limit: '10mb' }),
    async (req, res) => {
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      const jobId = `recap_${Date.now()}_${crypto.randomBytes(5).toString('hex')}`;
      const jobDir = path.join(os.tmpdir(), 'recap_jobs', jobId);

      let streamClosed = false;
      const markClientDisconnect = () => {
        streamClosed = true;
        if (!res.writableEnded && jobId) {
          cancelledRenderJobs.add(jobId);
        }
      };
      res.on('close', markClientDisconnect);
      req.on('aborted', markClientDisconnect);

      let latestProgressEvent: Extract<
        RecapRenderStreamEvent,
        { type: 'progress' }
      > = {
        type: 'progress',
        pct: 2,
        phase: 'tts',
        message: 'Initializing Edge-TTS & Max-8s Jump-Cut Render...',
        jobId,
      };

      const sendEvent = (event: RecapRenderStreamEvent) => {
        if (event.type === 'progress') {
          latestProgressEvent = { ...event, jobId };
          activeRenderJobStatusMap.set(jobId, {
            status: 'running',
            pct: event.pct,
            phase: event.phase || 'tts',
            message: event.message,
            updatedAt: Date.now(),
          });
        } else if (event.type === 'done') {
          activeRenderJobStatusMap.set(jobId, {
            status: 'done',
            pct: 100,
            phase: 'ffmpeg',
            message: 'Completed Recap MP4 Render!',
            downloadUrl: event.downloadUrl,
            syncedSegments: event.syncedSegments,
            remappedOriginalSegments: event.remappedOriginalSegments,
            subtitleModeUsed: event.subtitleModeUsed,
            burnedInSubtitles: event.burnedInSubtitles,
            totalDurationSec: event.totalDurationSec,
            updatedAt: Date.now(),
          });
        } else if (event.type === 'error') {
          activeRenderJobStatusMap.set(jobId, {
            status: 'error',
            pct: latestProgressEvent.pct,
            phase: latestProgressEvent.phase,
            message: event.message,
            error: event.message,
            updatedAt: Date.now(),
          });
        }

        if (streamClosed || res.writableEnded) return;
        try {
          res.write(`${JSON.stringify({ ...event, jobId })}\n`);
        } catch {
          streamClosed = true;
        }
      };

      // Emit initial event immediately with jobId so client has jobId at 0ms
      sendEvent(latestProgressEvent);

      // 2.0-second heartbeat so Cloud Run / Nginx proxy never closes the stream during TTS or FFmpeg steps
      const heartbeatTimer = setInterval(() => {
        if (streamClosed || res.writableEnded) {
          clearInterval(heartbeatTimer);
          return;
        }
        try {
          res.write(`${JSON.stringify(latestProgressEvent)}\n`);
        } catch {
          streamClosed = true;
          clearInterval(heartbeatTimer);
        }
      }, 2000);

      const isJobCancelled = () => cancelledRenderJobs.has(jobId);

      let consumedPreTtsDir: string | null = null;

      try {
        pruneStaleRecapTempFiles();

        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
          uploadId?: string;
          preTtsJobId?: string;
          bgmUploadId?: string;
          bgmVolume?: number;
          branding?: RecapBrandingPayload;
          segments?: RecapSegment[];
          voice?: RecapVoiceId;
          speed?: number;
          deliveryStyle?: RecapDeliveryStyle;
          subtitleMode?: RecapRenderSubtitleMode;
          applyPermanentBlur?: boolean;
          sourceSubtitles?: SubtitleSegment[];
          overlayStyle?: Partial<OverlayStyleConfig>;
          overlayMode?: OverlayDisplayMode;
          slangMode?: boolean;
        };

        const uploadId = String(body.uploadId || '').trim();
        const uploadedEntry = await resolveUploadedVideoEntry(uploadId);
        if (!uploadedEntry) {
          sendEvent({
            type: 'error',
            message:
              'Uploaded source video not found on server. Please retry rendering so the video is uploaded.',
          });
          clearInterval(heartbeatTimer);
          if (!res.writableEnded) res.end();
          return;
        }

        const rawSegments = Array.isArray(body.segments) ? body.segments : [];
        const validSegments = rawSegments
          .map((s, idx) => ({
            id: typeof s.id === 'number' ? s.id : idx + 1,
            sourceStart: Math.max(0, Number(s.sourceStart) || 0),
            sourceEnd: Math.max(
              (Number(s.sourceStart) || 0) + 0.5,
              Number(s.sourceEnd) || (Number(s.sourceStart) || 0) + 10
            ),
            text: String(s.text || '').trim(),
          }))
          .filter((s) => s.text.length > 0);

        if (validSegments.length === 0) {
          sendEvent({
            type: 'error',
            message: 'No valid Recap narration segments provided for rendering.',
          });
          clearInterval(heartbeatTimer);
          if (!res.writableEnded) res.end();
          return;
        }

        const voice: RecapVoiceId =
          body.voice && SUPPORTED_RECAP_VOICES.includes(body.voice)
            ? body.voice
            : 'my-MM-ThihaNeural';
        const speed = Number.isFinite(Number(body.speed))
          ? Math.max(1.1, Math.min(1.5, Number(body.speed)))
          : 1.2;
        const deliveryStyle: RecapDeliveryStyle =
          body.deliveryStyle === 'natural' ? 'natural' : 'energetic';

        await fs.promises.mkdir(jobDir, { recursive: true });

        const sourceVideoPath = uploadedEntry.filePath;
        const sourceVideoDurationSec = await probeMediaDurationSec(
          sourceVideoPath,
          Math.max(...validSegments.map((s) => s.sourceEnd), 60)
        );

        appendRecapDebugLog(
          `POST /api/recap/render start jobId=${jobId} segs=${validSegments.length} voice=${voice} speed=${speed}x style=${deliveryStyle} videoDur=${sourceVideoDurationSec}s`
        );

        // ====================================================================
        // STEP A: ENERGETIC EDGE-TTS SYNTHESIS (8x PARALLEL FAST-WAV + PRE-TTS REUSE)
        // ====================================================================
        let ttsResults: Array<{
          audioFilePath: string;
          durationSec: number;
        }> = new Array(validSegments.length);

        const totalSegs = validSegments.length;
        let usedPreTts = false;

        const preTtsJobId = String(body.preTtsJobId || '').trim();
        if (/^[a-zA-Z0-9_-]{6,64}$/.test(preTtsJobId)) {
          const preEntry = preTtsRegistry.get(preTtsJobId);
          if (
            preEntry &&
            preEntry.segmentCount === totalSegs &&
            preEntry.voice === voice &&
            Math.abs(preEntry.speed - speed) < 0.01 &&
            preEntry.deliveryStyle === deliveryStyle &&
            preEntry.status !== 'error'
          ) {
            preTtsRegistry.delete(preTtsJobId);
            consumedPreTtsDir = preEntry.preTtsDir;
            let lastReportedDone = -1;

            const emitPreTtsProgress = () => {
              if (isJobCancelled()) {
                preEntry.cancelled = true;
                return;
              }
              if (preEntry.completedCount !== lastReportedDone) {
                lastReportedDone = preEntry.completedCount;
                const ttsPct = Math.min(
                  48,
                  Math.round(5 + (preEntry.completedCount / totalSegs) * 43)
                );
                sendEvent({
                  type: 'progress',
                  pct: ttsPct,
                  phase: 'tts',
                  message: `Edge-TTS Voiceover (${preEntry.completedCount}/${totalSegs}) · ${
                    voice === 'my-MM-NilarNeural' ? 'Nilar' : 'Thiha'
                  } ${speed}x (Turbo Overlap)...`,
                });
              }
            };

            emitPreTtsProgress();
            const prePoll = setInterval(emitPreTtsProgress, 300);
            try {
              const preRes = await preEntry.promise;
              clearInterval(prePoll);
              if (
                !isJobCancelled() &&
                Array.isArray(preRes) &&
                preRes.length === totalSegs &&
                preRes.every((r) => r && fs.existsSync(r.audioFilePath))
              ) {
                ttsResults = preRes;
                usedPreTts = true;
                sendEvent({
                  type: 'progress',
                  pct: 48,
                  phase: 'tts',
                  message: `Edge-TTS Voiceover (${totalSegs}/${totalSegs}) Ready!`,
                });
                appendRecapDebugLog(
                  `POST /api/recap/render jobId=${jobId} reused Pre-TTS ${preTtsJobId}`
                );
              }
            } catch (preErr: any) {
              clearInterval(prePoll);
              appendRecapDebugLog(
                `POST /api/recap/render jobId=${jobId} Pre-TTS fallback: ${String(
                  preErr?.message || preErr
                )}`
              );
            }
          }
        }

        if (!usedPreTts) {
          let completedTtsCount = 0;
          // Synthesize with concurrency 8 + fast WAV mode (master EQ/loudnorm applied once in Step 1)
          const concurrency = Math.min(8, totalSegs);
          let nextIdx = 0;

          const runTtsWorker = async () => {
            while (nextIdx < totalSegs) {
              if (isJobCancelled()) return;
              const currentIdx = nextIdx++;
              const seg = validSegments[currentIdx];
              const isFinalSegment = currentIdx === totalSegs - 1;

              const synthRes = await synthesizeAndPolishRecapSegment({
                text: seg.text,
                voice,
                speed,
                deliveryStyle,
                outputDir: jobDir,
                filePrefix: `seg_${String(currentIdx).padStart(4, '0')}`,
                isFinalSegment,
                fastWavForMasterPass: true,
              });

              ttsResults[currentIdx] = synthRes;
              completedTtsCount++;

              const ttsPct = Math.min(
                48,
                Math.round(5 + (completedTtsCount / totalSegs) * 43)
              );
              sendEvent({
                type: 'progress',
                pct: ttsPct,
                phase: 'tts',
                message: `Edge-TTS Voiceover (${completedTtsCount}/${totalSegs}) · ${
                  voice === 'my-MM-NilarNeural' ? 'Nilar' : 'Thiha'
                } ${speed}x (${deliveryStyle})...`,
              });
            }
          };

          await Promise.all(
            Array.from({ length: concurrency }, () => runTtsWorker())
          );
        }

        if (isJobCancelled()) {
          throw new Error('Render cancelled by user.');
        }

        // Compute cumulative ttsStart & ttsEnd for every segment
        const syncedSegments: RecapSegment[] = [];
        const polishedAudioPaths: string[] = [];
        let cumulativeAudioSec = 0;

        for (let i = 0; i < totalSegs; i++) {
          const seg = validSegments[i];
          const synth = ttsResults[i];
          const durSec = Number(
            Math.max(0.4, synth?.durationSec || 2.5).toFixed(3)
          );
          const ttsStart = Number(cumulativeAudioSec.toFixed(3));
          const ttsEnd = Number((cumulativeAudioSec + durSec).toFixed(3));
          cumulativeAudioSec = ttsEnd;

          syncedSegments.push({
            id: seg.id,
            sourceStart: seg.sourceStart,
            sourceEnd: seg.sourceEnd,
            text: seg.text,
            ttsStart,
            ttsEnd,
            audioDurationSec: durSec,
          });
          polishedAudioPaths.push(synth.audioFilePath);
        }

        const totalRecapDurationSec = Number(cumulativeAudioSec.toFixed(3));

        // ====================================================================
        // STEP B: V2 DYNAMIC SHOT CUTTING & ANTI-LOOP SCENE SYNC
        // - If T_audio <= 5.5s -> 1 clean continuous shot from [sourceStart, sourceEnd]
        // - If T_audio > 5.5s  -> N = ceil(T_audio / 5.0) sub-clips (<= 5.0s each)
        // - Anti-Loop & Anti-Bleed Guard: Track monotonic lastUsedVideoCursor and
        //   clamp window expansion strictly within ±0.5s of the beat's scene bounds
        //   so adjacent beats NEVER loop/repeat the exact same visual clip back-to-back.
        // ====================================================================
        const videoSubClips: Array<{ clipStart: number; clipDur: number }> = [];
        let lastUsedVideoCursor = 0;

        for (let i = 0; i < syncedSegments.length; i++) {
          const seg = syncedSegments[i];
          const tAudio = Math.max(0.4, seg.audioDurationSec || 2.5);

          // V2 Dynamic Shot Cutting rule:
          // T_audio <= 5.5s -> 1 continuous shot; T_audio > 5.5s -> N = ceil(T_audio / 5.0)
          const subClipCount = tAudio <= 5.5 ? 1 : Math.max(2, Math.ceil(tAudio / 5.0));
          const subClipDur = tAudio / subClipCount;

          const rawSceneStart = Math.max(
            0,
            Math.min(Math.max(0, sourceVideoDurationSec - 0.4), seg.sourceStart)
          );
          const rawSceneEnd = Math.max(
            rawSceneStart + 0.4,
            Math.min(sourceVideoDurationSec, seg.sourceEnd)
          );

          // Clamp window expansion strictly within ±0.5s of the beat's scene bounds
          const minAllowedStart = Math.max(0, rawSceneStart - 0.5);
          const maxAllowedEnd = Math.min(sourceVideoDurationSec, rawSceneEnd + 0.5);

          // Anti-Loop Guard: advance past lastUsedVideoCursor whenever the beat moves forward chronologically
          let winStart = rawSceneStart;
          if (
            lastUsedVideoCursor > winStart &&
            lastUsedVideoCursor < maxAllowedEnd - 0.4
          ) {
            winStart = lastUsedVideoCursor;
          }
          let winEnd = Math.max(winStart + 0.4, rawSceneEnd);

          // Expand only within [minAllowedStart, maxAllowedEnd] (±0.5s guard)
          if (winEnd - winStart < tAudio) {
            winEnd = Math.min(maxAllowedEnd, winStart + tAudio);
            if (winEnd - winStart < tAudio) {
              winStart = Math.max(
                Math.max(minAllowedStart, lastUsedVideoCursor > rawSceneStart - 0.5 ? Math.min(rawSceneStart, lastUsedVideoCursor) : minAllowedStart),
                winEnd - tAudio
              );
            }
          }

          const availableSpan = Math.max(0.2, winEnd - winStart);
          const maxStartInWindow = Math.max(
            winStart,
            winEnd - Math.min(subClipDur, availableSpan)
          );

          for (let k = 0; k < subClipCount; k++) {
            let rawStart: number;
            if (subClipCount === 1) {
              rawStart = winStart;
            } else {
              rawStart =
                winStart +
                (k / (subClipCount - 1)) * (maxStartInWindow - winStart);
            }

            // Ensure sub-clips inside the same beat also progress monotonically when window permits
            if (
              k > 0 &&
              videoSubClips.length > 0 &&
              rawStart <= videoSubClips[videoSubClips.length - 1].clipStart + 0.15 &&
              videoSubClips[videoSubClips.length - 1].clipStart + 0.35 <= maxStartInWindow
            ) {
              rawStart = videoSubClips[videoSubClips.length - 1].clipStart + 0.35;
            }

            const hardMaxStart = Math.max(
              0,
              sourceVideoDurationSec - Math.min(sourceVideoDurationSec, subClipDur)
            );
            const clampedStart = Math.max(
              minAllowedStart,
              Math.min(Math.min(maxAllowedEnd, hardMaxStart), rawStart)
            );

            videoSubClips.push({
              clipStart: Number(clampedStart.toFixed(3)),
              clipDur: Number(subClipDur.toFixed(3)),
            });

            const clipEndCursor = clampedStart + Math.min(subClipDur, availableSpan / subClipCount);
            if (clipEndCursor > lastUsedVideoCursor) {
              lastUsedVideoCursor = Number(clipEndCursor.toFixed(3));
            }
          }
        }

        const requestedSubtitleMode: RecapRenderSubtitleMode =
          body.subtitleMode === 'original_translated' ||
          body.subtitleMode === 'recap_script' ||
          body.subtitleMode === 'none'
            ? body.subtitleMode
            : 'none';
        const rawSourceSubtitles: SubtitleSegment[] = Array.isArray(body.sourceSubtitles)
          ? body.sourceSubtitles
              .filter(
                (s) =>
                  s &&
                  typeof s === 'object' &&
                  Number.isFinite(Number(s.startTime)) &&
                  Number.isFinite(Number(s.endTime)) &&
                  Number(s.endTime) > Number(s.startTime)
              )
              .map((s, idx) => ({
                ...s,
                id: typeof s.id === 'number' ? s.id : idx + 1,
                startTime: Number(s.startTime),
                endTime: Number(s.endTime),
                originalText: String(s.originalText || ''),
                burmeseText: String(s.burmeseText || ''),
              }))
          : [];
        const overlayMode: OverlayDisplayMode =
          body.overlayMode === 'bilingual' || body.overlayMode === 'english'
            ? body.overlayMode
            : 'myanmar';
        const slangMode = Boolean(body.slangMode);
        const overlayStyle = body.overlayStyle || {};
        const applyPermanentBlur = Boolean(body.applyPermanentBlur);

        // Optional Custom BGM (0% original video audio; optional music track mixed softly under Edge-TTS)
        const bgmUploadId = String(body.bgmUploadId || '').trim();
        const bgmEntry = bgmUploadId
          ? await resolveUploadedAssetEntry(bgmUploadId, 'bgm')
          : null;
        if (bgmUploadId && !bgmEntry) {
          sendEvent({
            type: 'error',
            message:
              'Uploaded BGM audio file not found on server. Please retry rendering so assets are re-uploaded.',
          });
          clearInterval(heartbeatTimer);
          if (!res.writableEnded) res.end();
          return;
        }
        const rawBgmVol = Number(body.bgmVolume);
        const bgmVolume = Number.isFinite(rawBgmVol)
          ? Math.max(0.02, Math.min(0.45, rawBgmVol))
          : 0.12;

        // Optional 1-Pass Channel Branding (Logo Image, Channel Handle, 9:16 Title Template)
        const rawBranding =
          body.branding && typeof body.branding === 'object' ? body.branding : {};
        const logoUploadId = String(rawBranding.logoUploadId || '').trim();
        const logoEntry = logoUploadId
          ? await resolveUploadedAssetEntry(logoUploadId, 'logo')
          : null;
        if (logoUploadId && !logoEntry) {
          sendEvent({
            type: 'error',
            message:
              'Uploaded Channel Logo image not found on server. Please retry rendering so assets are re-uploaded.',
          });
          clearInterval(heartbeatTimer);
          if (!res.writableEnded) res.end();
          return;
        }
        const aspectTemplate: RecapAspectTemplate =
          rawBranding.aspectTemplate === 'tiktok_9_16' ? 'tiktok_9_16' : 'original';
        const validLogoPositions: RecapLogoPosition[] = [
          'top-right',
          'top-left',
          'bottom-right',
          'bottom-left',
        ];
        const logoPosition: RecapLogoPosition =
          rawBranding.logoPosition &&
          validLogoPositions.includes(rawBranding.logoPosition)
            ? rawBranding.logoPosition
            : 'top-right';
        const logoScalePct = Number.isFinite(Number(rawBranding.logoScalePct))
          ? Math.max(5, Math.min(25, Number(rawBranding.logoScalePct)))
          : 11;
        const logoOpacity = Number.isFinite(Number(rawBranding.logoOpacity))
          ? Math.max(0.15, Math.min(1, Number(rawBranding.logoOpacity)))
          : 0.78;
        const sanitizeBrandingText = (val: unknown) =>
          String(val || '')
            .replace(/[\r\n{}]/g, ' ')
            .replace(/\\/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 80);
        const channelHandle = sanitizeBrandingText(rawBranding.channelHandle);
        const topTitleText = sanitizeBrandingText(rawBranding.topTitleText);
        const bottomTagText = sanitizeBrandingText(rawBranding.bottomTagText);
        const hasBrandingText = Boolean(
          channelHandle ||
            (aspectTemplate === 'tiktok_9_16' && (topTitleText || bottomTagText)) ||
            topTitleText
        );

        // Compute exact Jump-Cut Remapped Original Subtitles (+ Vision OCR) whenever sourceSubtitles exist
        const remappedResult = remapSourceSubtitlesToRecapTimeline(
          rawSourceSubtitles,
          videoSubClips
        );
        const remappedOriginalSegments = remappedResult.globalSegments;

        // Effective burn-in subtitle mode (fallback cleanly to 'none' if original_translated requested with 0 remapped lines)
        const effectiveSubtitleMode: RecapRenderSubtitleMode =
          requestedSubtitleMode === 'original_translated' &&
          remappedOriginalSegments.length === 0
            ? 'none'
            : requestedSubtitleMode;

        const shouldBurnSubtitles = effectiveSubtitleMode !== 'none';

        // Probe exact output dimensions once so Permanent Blur, Template & ASS PlayResX/Y align 1:1
        const probedDims = await probeVideoDimensions(sourceVideoPath);
        const baseScaled = computeScaledRecapDimensions(
          probedDims.width,
          probedDims.height
        );

        let outWidth = baseScaled.outWidth;
        let outHeight = baseScaled.outHeight;
        let videoBox = { x: 0, y: 0, w: baseScaled.outWidth, h: baseScaled.outHeight };

        if (aspectTemplate === 'tiktok_9_16') {
          outWidth = 720;
          outHeight = 1280;
          const srcRatio = Math.max(
            0.3,
            Math.min(3.5, probedDims.width / Math.max(1, probedDims.height))
          );
          let innerW = 720;
          let innerH = Math.round(innerW / srcRatio);
          if (innerH > 880) {
            innerH = 880;
            innerW = Math.round(innerH * srcRatio);
          }
          innerW = Math.max(160, Math.min(720, Math.floor(innerW / 2) * 2));
          innerH = Math.max(160, Math.min(880, Math.floor(innerH / 2) * 2));
          const vx = Math.floor((outWidth - innerW) / 2);
          const vy = Math.floor((outHeight - innerH) / 2);
          videoBox = { x: vx, y: vy, w: innerW, h: innerH };
        }

        const rawBlurBand = applyPermanentBlur
          ? computeServerRecapBlurBand(videoBox.w, videoBox.h, overlayStyle)
          : null;
        const blurBand: ServerRecapBlurBand | null = rawBlurBand
          ? {
              ...rawBlurBand,
              x: rawBlurBand.x + videoBox.x,
              y: rawBlurBand.y + videoBox.y,
            }
          : null;

        let fontsDir: string | undefined;
        let clipAssContents: Array<string | null> | undefined;

        if (shouldBurnSubtitles || hasBrandingText) {
          fontsDir = await ensurePadaukFontDir(TEMP_MEDIA_ROOT);
          clipAssContents = buildPerClipAssScriptsForRecap({
            subtitleMode: effectiveSubtitleMode,
            videoSubClips,
            clipLocalOriginalSubtitles: remappedResult.perClipLocalSegments,
            syncedRecapSegments: syncedSegments,
            outWidth,
            outHeight,
            videoBox,
            overlayStyle,
            overlayMode,
            slangMode,
            brandingText: hasBrandingText
              ? {
                  aspectTemplate,
                  topTitleText,
                  bottomTagText,
                  channelHandle,
                  logoPosition,
                  hasLogoImage: Boolean(logoEntry),
                }
              : undefined,
          });
        }

        const featureTags: string[] = [];
        if (effectiveSubtitleMode === 'original_translated') {
          featureTags.push(`Original Sub (${remappedOriginalSegments.length})`);
        } else if (effectiveSubtitleMode === 'recap_script') {
          featureTags.push(`Recap Script (${syncedSegments.length})`);
        }
        if (blurBand) featureTags.push('Blur');
        if (aspectTemplate === 'tiktok_9_16') featureTags.push('9:16 Template');
        if (logoEntry || channelHandle) featureTags.push('Branding');
        if (bgmEntry) featureTags.push(`BGM ${Math.round(bgmVolume * 100)}%`);
        const burnModeLabel =
          featureTags.length > 0 ? `1-Pass ${featureTags.join(' + ')}` : 'Clean Cut';

        sendEvent({
          type: 'progress',
          pct: 50,
          phase: 'ffmpeg',
          message: `FFmpeg Dynamic Shot Render (${burnModeLabel} · 0/${videoSubClips.length} clips · ${totalRecapDurationSec.toFixed(1)}s)...`,
        });

        const renderedOutputPath = path.join(jobDir, 'recap_rendered.mp4');

        await executeMax8sJumpCutFfmpegRender({
          sourceVideoPath,
          videoSubClips,
          polishedAudioPaths,
          deliveryStyle,
          totalDurationSec: totalRecapDurationSec,
          jobDir,
          outputPath: renderedOutputPath,
          outWidth,
          outHeight,
          videoBox,
          aspectTemplate,
          blurBand,
          clipAssContents,
          fontsDir,
          bgmFilePath: bgmEntry?.filePath || null,
          bgmVolume,
          logoOverlay: logoEntry
            ? {
                filePath: logoEntry.filePath,
                position: logoPosition,
                scalePct: logoScalePct,
                opacity: logoOpacity,
              }
            : null,
          isAborted: isJobCancelled,
          onFfmpegProgress: (ffmpegPct, clipDetail) => {
            const overallPct = Math.min(
              98,
              Math.round(50 + (ffmpegPct / 100) * 48)
            );
            sendEvent({
              type: 'progress',
              pct: overallPct,
              phase: 'ffmpeg',
              message:
                clipDetail ||
                `FFmpeg Jump-Cut Render (${burnModeLabel} · ${ffmpegPct}%)...`,
            });
          },
        });

        if (isJobCancelled()) {
          throw new Error('Render cancelled by user.');
        }

        const baseOriginalName = (uploadedEntry.fileName || 'movie')
          .replace(/\.[^/.]+$/, '')
          .replace(/[^a-zA-Z0-9_-]+/g, '_');

        const downloadFileName =
          effectiveSubtitleMode === 'original_translated'
            ? `recap_subtitled_${baseOriginalName}.mp4`
            : `recap_${baseOriginalName}.mp4`;

        await fs.promises
          .writeFile(
            path.join(jobDir, 'job_meta.json'),
            JSON.stringify({ downloadFileName }),
            'utf8'
          )
          .catch(() => {});

        renderedJobRegistry.set(jobId, {
          filePath: renderedOutputPath,
          jobDir,
          downloadFileName,
          createdAt: Date.now(),
        });

        appendRecapDebugLog(
          `POST /api/recap/render DONE jobId=${jobId} totalDur=${totalRecapDurationSec}s clips=${videoSubClips.length} mode=${effectiveSubtitleMode} remappedOrig=${remappedOriginalSegments.length} blur=${Boolean(blurBand)}`
        );

        sendEvent({
          type: 'progress',
          pct: 100,
          phase: 'ffmpeg',
          message: `Completed Recap MP4 Render (${totalRecapDurationSec.toFixed(1)}s · ${burnModeLabel})!`,
        });

        sendEvent({
          type: 'done',
          jobId,
          downloadUrl: `/api/recap/download/${jobId}`,
          syncedSegments,
          remappedOriginalSegments,
          subtitleModeUsed: effectiveSubtitleMode,
          burnedInSubtitles: shouldBurnSubtitles,
          totalDurationSec: totalRecapDurationSec,
        });
        clearInterval(heartbeatTimer);
        if (!res.writableEnded) res.end();
      } catch (err: any) {
        clearInterval(heartbeatTimer);
        const errMsg =
          err?.message || 'Failed to render Burmese Movie Recap MP4 video.';
        appendRecapDebugLog(
          `POST /api/recap/render FAIL jobId=${jobId}: ${errMsg}`
        );
        sendEvent({
          type: 'error',
          message: errMsg,
        });
        if (!res.writableEnded) res.end();
        try {
          await fs.promises.rm(jobDir, { recursive: true, force: true });
        } catch {
          // Ignore
        }
      } finally {
        if (consumedPreTtsDir) {
          fs.promises
            .rm(consumedPreTtsDir, { recursive: true, force: true })
            .catch(() => {});
        }
      }
    }
  );

  /**
   * 3b. `GET /api/recap/upload-check/:uploadId`
   * Checks whether an uploaded video still exists on the server so retries or voice changes
   * don't have to re-upload the source video.
   */
  router.get('/api/recap/upload-check/:uploadId', async (req, res) => {
    const uploadId = String(req.params.uploadId || '').trim();
    const entry = await resolveUploadedVideoEntry(uploadId);
    res.json({ exists: Boolean(entry), uploadId });
  });

  /**
   * 4. `GET /api/recap/render-status/:jobId`
   * Allows the browser to seamlessly poll live render progress/completion if a reverse proxy
   * disconnects or buffers the long-lived NDJSON stream.
   */
  router.get('/api/recap/render-status/:jobId', (req, res) => {
    const jobId = String(req.params.jobId || '').trim();
    const statusEntry = activeRenderJobStatusMap.get(jobId);
    if (!statusEntry) {
      res.status(404).json({ error: 'Render job not found.' });
      return;
    }
    res.json({
      jobId,
      ...statusEntry,
    });
  });

  /**
   * 5. `POST /api/recap/render-cancel/:jobId`
   * Explicitly cancels an in-flight render job when the user clicks Stop.
   */
  router.post('/api/recap/render-cancel/:jobId', (req, res) => {
    const jobId = String(req.params.jobId || '').trim();
    if (jobId) {
      cancelledRenderJobs.add(jobId);
    }
    res.json({ ok: true, jobId });
  });

  /**
   * 6. `GET /api/recap/download/:jobId`
   * Streams the rendered Recap MP4 to the browser.
   * Supports:
   * - `?meta=1` -> returns `{ ok: true, size, fileName }`
   * - `?start=<byteStart>&end=<byteEnd>` -> streams an 8 MB binary slice (`200 OK`) to bypass Cloud Run's 32 MB single-response limit
   * - Standard `Range: bytes=start-end` header (`206 Partial Content`)
   */
  router.get('/api/recap/download/:jobId', async (req, res) => {
    try {
      const jobId = String(req.params.jobId || '').trim();
      if (!/^[a-zA-Z0-9_-]{6,80}$/.test(jobId)) {
        res.status(400).json({ error: 'Invalid jobId.' });
        return;
      }

      const job = await resolveRenderedJobEntry(jobId);
      if (!job || !fs.existsSync(job.filePath)) {
        res.status(404).json({ error: 'Rendered Recap MP4 not found or expired.' });
        return;
      }

      const stat = await fs.promises.stat(job.filePath);
      const totalSize = stat.size;

      // Mode A: Metadata inquiry for 8 MB chunked downloader (`?meta=1`)
      if (req.query.meta === '1') {
        res.setHeader('Cache-Control', 'no-store');
        res.json({
          ok: true,
          jobId,
          size: totalSize,
          fileName: job.downloadFileName,
        });
        return;
      }

      // Mode B: Explicit query byte-range chunk (`?start=0&end=8388607`) — bypasses Cloud Run 32 MB response cap
      if (req.query.start !== undefined && req.query.end !== undefined) {
        const rawStart = Number(req.query.start);
        const rawEnd = Number(req.query.end);
        if (
          !Number.isFinite(rawStart) ||
          !Number.isFinite(rawEnd) ||
          rawStart < 0 ||
          rawStart >= totalSize ||
          rawEnd < rawStart
        ) {
          res.status(416).json({ error: 'Invalid byte range requested.' });
          return;
        }
        const start = Math.floor(rawStart);
        // Clamp each chunk to max 16 MB (well under Cloud Run's 32 MB limit)
        const end = Math.min(
          totalSize - 1,
          Math.floor(rawEnd),
          start + 16 * 1024 * 1024 - 1
        );
        const chunkLen = end - start + 1;

        res.status(200);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', String(chunkLen));
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Total-Size', String(totalSize));

        const readStream = fs.createReadStream(job.filePath, { start, end });
        readStream.on('error', (streamErr) => {
          appendRecapDebugLog(
            `Download chunk stream error jobId=${jobId}: ${streamErr?.message}`
          );
          if (!res.headersSent) {
            res.status(500).end();
          } else {
            res.end();
          }
        });
        readStream.pipe(res);
        return;
      }

      // Mode C: Standard HTTP Range request (`Range: bytes=start-end`)
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const parts = rangeHeader.replace(/bytes=/, '').split('-');
        const start = parseInt(parts[0], 10);
        const requestedEnd = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;
        // Clamp single range response to 16 MB so Cloud Run never returns 500
        const end = Math.min(
          totalSize - 1,
          Number.isFinite(requestedEnd) ? requestedEnd : totalSize - 1,
          start + 16 * 1024 * 1024 - 1
        );

        if (!Number.isFinite(start) || start < 0 || start >= totalSize || start > end) {
          res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
          return;
        }

        const chunkLen = end - start + 1;
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Length', String(chunkLen));
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Cache-Control', 'no-store');

        const readStream = fs.createReadStream(job.filePath, { start, end });
        readStream.on('error', () => res.end());
        readStream.pipe(res);
        return;
      }

      // Mode D: Direct full download (for files under 30 MB)
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', String(totalSize));
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${job.downloadFileName}"`
      );

      const readStream = fs.createReadStream(job.filePath);
      readStream.on('error', () => res.end());
      readStream.pipe(res);
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to stream rendered Recap MP4.',
      });
    }
  });

  return router;
}

// ============================================================================
// SLICE 2 REGISTRY & ULTRA-LOW-RAM MAX 8-SECOND JUMP-CUT FFMPEG ENGINE
// ============================================================================

interface UploadedVideoEntry {
  filePath: string;
  uploadDir: string;
  fileName: string;
  createdAt: number;
}

interface RenderedJobEntry {
  filePath: string;
  jobDir: string;
  downloadFileName: string;
  createdAt: number;
}

interface ActiveRenderJobStatus {
  status: 'running' | 'done' | 'error';
  pct: number;
  phase?: 'upload' | 'tts' | 'ffmpeg';
  message: string;
  downloadUrl?: string;
  syncedSegments?: RecapSegment[];
  remappedOriginalSegments?: SubtitleSegment[];
  subtitleModeUsed?: RecapRenderSubtitleMode;
  burnedInSubtitles?: boolean;
  totalDurationSec?: number;
  error?: string;
  updatedAt: number;
}

interface UploadedAssetEntry {
  assetType: 'bgm' | 'logo';
  filePath: string;
  assetDir: string;
  fileName: string;
  createdAt: number;
}

interface PreTtsJobEntry {
  preTtsJobId: string;
  preTtsDir: string;
  voice: RecapVoiceId;
  speed: number;
  deliveryStyle: RecapDeliveryStyle;
  segmentCount: number;
  completedCount: number;
  status: 'running' | 'done' | 'error';
  error?: string;
  cancelled: boolean;
  createdAt: number;
  promise: Promise<Array<{ audioFilePath: string; durationSec: number }>>;
}

const uploadedVideoRegistry = new Map<string, UploadedVideoEntry>();
const uploadedAssetRegistry = new Map<string, UploadedAssetEntry>();
const preTtsRegistry = new Map<string, PreTtsJobEntry>();
const renderedJobRegistry = new Map<string, RenderedJobEntry>();
const activeRenderJobStatusMap = new Map<string, ActiveRenderJobStatus>();
const cancelledRenderJobs = new Set<string>();
const TEMP_RETENTION_MS = 25 * 60 * 1000; // 25 minutes auto-cleanup

async function resolveUploadedAssetEntry(
  assetId: string,
  expectedType: 'bgm' | 'logo'
): Promise<UploadedAssetEntry | null> {
  if (!/^[a-zA-Z0-9_-]{6,64}$/.test(assetId)) return null;
  const cached = uploadedAssetRegistry.get(assetId);
  if (
    cached &&
    cached.assetType === expectedType &&
    fs.existsSync(cached.filePath)
  ) {
    return cached;
  }

  const uploadsBaseDir = path.resolve(os.tmpdir(), 'recap_uploads');
  const assetDir = path.resolve(uploadsBaseDir, assetId);
  if (
    !assetDir.startsWith(uploadsBaseDir + path.sep) ||
    !fs.existsSync(assetDir)
  ) {
    return null;
  }

  try {
    const files = await fs.promises.readdir(assetDir);
    const prefix = `${expectedType}_asset.`;
    const matched = files.find((f) => f.startsWith(prefix));
    if (!matched) return null;

    const resolvedFilePath = path.resolve(assetDir, matched);
    if (!resolvedFilePath.startsWith(assetDir + path.sep)) return null;

    let fileName = matched;
    const metaPath = path.join(assetDir, 'asset_meta.json');
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
        if (meta?.fileName) fileName = String(meta.fileName);
      } catch {
        // Ignore
      }
    }

    const entry: UploadedAssetEntry = {
      assetType: expectedType,
      filePath: resolvedFilePath,
      assetDir,
      fileName,
      createdAt: Date.now(),
    };
    uploadedAssetRegistry.set(assetId, entry);
    return entry;
  } catch {
    return null;
  }
}

/**
 * Resolves a rendered job entry from memory or falls back to checking `/tmp/recap_jobs/<jobId>/recap_rendered.mp4` on disk.
 */
async function resolveRenderedJobEntry(
  jobId: string
): Promise<RenderedJobEntry | null> {
  if (!/^[a-zA-Z0-9_-]{6,80}$/.test(jobId)) return null;
  const cached = renderedJobRegistry.get(jobId);
  if (cached && fs.existsSync(cached.filePath)) {
    return cached;
  }

  const jobDir = path.join(os.tmpdir(), 'recap_jobs', jobId);
  const filePath = path.join(jobDir, 'recap_rendered.mp4');
  if (!fs.existsSync(filePath)) return null;

  let downloadFileName = `recap_${jobId}.mp4`;
  const metaPath = path.join(jobDir, 'job_meta.json');
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
      if (meta?.downloadFileName) {
        downloadFileName = String(meta.downloadFileName);
      }
    } catch {
      // Ignore
    }
  }

  const entry: RenderedJobEntry = {
    filePath,
    jobDir,
    downloadFileName,
    createdAt: Date.now(),
  };
  renderedJobRegistry.set(jobId, entry);
  return entry;
}

/**
 * Resolves an uploaded video entry from memory or falls back to checking `/tmp/recap_uploads/<uploadId>` on disk.
 */
async function resolveUploadedVideoEntry(
  uploadId: string
): Promise<UploadedVideoEntry | null> {
  if (!/^[a-zA-Z0-9_-]{6,64}$/.test(uploadId)) return null;
  const cached = uploadedVideoRegistry.get(uploadId);
  if (cached && fs.existsSync(cached.filePath)) {
    return cached;
  }

  const uploadDir = path.join(os.tmpdir(), 'recap_uploads', uploadId);
  if (!fs.existsSync(uploadDir)) return null;

  try {
    const files = await fs.promises.readdir(uploadDir);
    const videoFile = files.find((f) => f.startsWith('source_video.'));
    if (!videoFile) return null;

    let fileName = videoFile;
    const metaPath = path.join(uploadDir, 'meta.json');
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
        if (meta?.fileName) fileName = String(meta.fileName);
      } catch {
        // Ignore
      }
    }

    const entry: UploadedVideoEntry = {
      filePath: path.join(uploadDir, videoFile),
      uploadDir,
      fileName,
      createdAt: Date.now(),
    };
    uploadedVideoRegistry.set(uploadId, entry);
    return entry;
  } catch {
    return null;
  }
}

function pruneStaleRecapTempFiles(): void {
  const now = Date.now();
  for (const [id, entry] of uploadedVideoRegistry.entries()) {
    if (now - entry.createdAt > TEMP_RETENTION_MS) {
      uploadedVideoRegistry.delete(id);
      fs.promises
        .rm(entry.uploadDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }
  for (const [id, asset] of uploadedAssetRegistry.entries()) {
    if (now - asset.createdAt > TEMP_RETENTION_MS) {
      uploadedAssetRegistry.delete(id);
      fs.promises
        .rm(asset.assetDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }
  for (const [id, preEntry] of preTtsRegistry.entries()) {
    if (now - preEntry.createdAt > TEMP_RETENTION_MS) {
      preEntry.cancelled = true;
      preTtsRegistry.delete(id);
      fs.promises
        .rm(preEntry.preTtsDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }
  for (const [id, job] of renderedJobRegistry.entries()) {
    if (now - job.createdAt > TEMP_RETENTION_MS) {
      renderedJobRegistry.delete(id);
      fs.promises
        .rm(job.jobDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }
  for (const [id, status] of activeRenderJobStatusMap.entries()) {
    if (now - status.updatedAt > TEMP_RETENTION_MS) {
      activeRenderJobStatusMap.delete(id);
      cancelledRenderJobs.delete(id);
    }
  }
}

/**
 * Spawns a single FFmpeg command with a hard timeout and cancellation check.
 */
async function runSingleFfmpegCommand(params: {
  args: string[];
  timeoutMs?: number;
  isAborted: () => boolean;
}): Promise<void> {
  const { args, timeoutMs = DEFAULT_RECAP_FFMPEG_TIMEOUT_MS, isAborted } = params;

  await new Promise<void>((resolve, reject) => {
    const finalArgs = args[0] === '-hide_banner' ? args : ['-hide_banner', ...args];
    const child = spawn('ffmpeg', finalArgs, {
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    let stderrTail = '';

    const abortCheckTimer = setInterval(() => {
      if (isAborted()) {
        clearInterval(abortCheckTimer);
        clearTimeout(hardTimeoutTimer);
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
        reject(new Error('Render cancelled by user.'));
      }
    }, 350);

    const hardTimeoutTimer = setTimeout(() => {
      clearInterval(abortCheckTimer);
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      reject(
        new Error(
          `FFmpeg step timed out after ${Math.round(timeoutMs / 1000)}s: ${stderrTail.slice(-1500)}`
        )
      );
    }, timeoutMs);

    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-3000);
    });

    child.on('error', (err) => {
      clearInterval(abortCheckTimer);
      clearTimeout(hardTimeoutTimer);
      reject(err);
    });

    child.on('close', (code) => {
      clearInterval(abortCheckTimer);
      clearTimeout(hardTimeoutTimer);
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `FFmpeg exited with code ${code}: ${stderrTail.slice(-1500)}`
          )
        );
      }
    });
  });
}

interface ServerRecapBlurBand {
  x: number;
  y: number;
  w: number;
  h: number;
  lumaRadius: number;
  bgOpacity: number;
}

async function probeVideoDimensions(
  videoPath: string
): Promise<{ width: number; height: number }> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height',
        '-of',
        'csv=p=0:s=x',
        videoPath,
      ],
      { timeout: 15_000, maxBuffer: 1024 * 1024 }
    );
    const match = String(stdout || '')
      .trim()
      .match(/(\d+)\s*x\s*(\d+)/i);
    if (match) {
      const w = parseInt(match[1], 10);
      const h = parseInt(match[2], 10);
      if (w >= 64 && h >= 64) {
        return { width: w, height: h };
      }
    }
  } catch {
    // Fallback to standard 1280x720
  }
  return { width: 1280, height: 720 };
}

function computeScaledRecapDimensions(
  srcW: number,
  srcH: number
): { outWidth: number; outHeight: number } {
  const safeW = Math.max(160, srcW || 1280);
  const safeH = Math.max(160, srcH || 720);
  let targetW: number;
  let targetH: number;
  if (safeW > safeH) {
    targetW = Math.min(1280, safeW);
    targetH = Math.round((safeH * targetW) / safeW);
  } else {
    targetH = Math.min(1280, safeH);
    targetW = Math.round((safeW * targetH) / safeH);
  }
  const outWidth = Math.max(160, Math.floor(targetW / 2) * 2);
  const outHeight = Math.max(160, Math.floor(targetH / 2) * 2);
  return { outWidth, outHeight };
}

const SERVER_BURMESE_FONT_CQMIN = [3.0, 3.6, 4.4, 5.2, 6.0, 7.0, 8.2, 9.6];
const SERVER_BLUR_STRENGTH_CQMIN = [0, 0.5, 1.0, 1.8, 2.8, 4.0, 5.6, 8.0];
const SERVER_BG_OPACITY_VALUES = [0, 0.2, 0.35, 0.5, 0.65, 0.75, 0.85, 0.95];
const SERVER_BOX_WIDTH_RATIOS = [0.38, 0.52, 0.66, 0.78, 0.88, 0.96];
const SERVER_ASS_COLORS: Record<string, string> = {
  amber: '&H004DD3FC',
  white: '&H00FFFFFF',
  yellow: '&H008AF0FE',
  emerald: '&H00B7E76E',
  cyan: '&H00FCEE67',
  rose: '&H00AFA4FD',
};

function computeServerRecapBlurBand(
  width: number,
  height: number,
  style: Partial<OverlayStyleConfig>
): ServerRecapBlurBand | null {
  const blurStep = Math.max(0, Math.min(7, Number(style.blurStep ?? 4)));
  const bgOpacityStep = Math.max(
    0,
    Math.min(7, Number(style.bgOpacityStep ?? 5))
  );
  if (blurStep <= 0 && bgOpacityStep <= 0) return null;

  const cqmin = Math.min(width, height) / 100;
  const blurPx = (SERVER_BLUR_STRENGTH_CQMIN[blurStep] ?? 0) * cqmin;
  const bgOpacity = SERVER_BG_OPACITY_VALUES[bgOpacityStep] ?? 0;

  const isIndependent = style.blurBoxMode === 'independent';
  const boxWidthStep = Math.max(0, Math.min(5, Number(style.boxWidthStep ?? 3)));
  const xPct = isIndependent
    ? Math.max(2, Math.min(98, Math.round(Number(style.blurXPercent ?? 50))))
    : Math.max(2, Math.min(98, Math.round(Number(style.xPercent ?? 50))));
  const yPct = isIndependent
    ? Math.max(2, Math.min(98, Math.round(Number(style.blurYPercent ?? 86))))
    : Math.max(2, Math.min(98, Math.round(Number(style.yPercent ?? 84))));
  const wPct = isIndependent
    ? Math.max(15, Math.min(100, Math.round(Number(style.blurWidthPercent ?? 76))))
    : Math.round((SERVER_BOX_WIDTH_RATIOS[boxWidthStep] ?? 0.78) * 100);
  const hPct = isIndependent
    ? Math.max(4, Math.min(35, Math.round(Number(style.blurHeightPercent ?? 10))))
    : 13;

  const boxW = Math.max(24, Math.min(width, Math.round((wPct / 100) * width)));
  const boxH = Math.max(20, Math.min(height, Math.round((hPct / 100) * height)));
  const x = Math.max(0, Math.min(width - boxW, Math.round((xPct / 100) * width - boxW / 2)));
  const y = Math.max(0, Math.min(height - boxH, Math.round((yPct / 100) * height - boxH / 2)));

  return {
    x: Math.floor(x / 2) * 2,
    y: Math.floor(y / 2) * 2,
    w: Math.max(16, Math.floor(boxW / 2) * 2),
    h: Math.max(16, Math.floor(boxH / 2) * 2),
    lumaRadius: blurPx > 0 ? Math.max(3, Math.min(36, Math.round(blurPx * 0.75))) : 0,
    bgOpacity,
  };
}

function formatServerAssTime(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const cs = Math.min(99, Math.round((safe - Math.floor(safe)) * 100));
  return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(
    2,
    '0'
  )}.${String(cs).padStart(2, '0')}`;
}

function isServerVisualOcrSeg(seg: SubtitleSegment): boolean {
  return seg.source === 'visual_ocr' || Boolean(seg.isVisualOcr);
}

/**
 * Remaps original video translated subtitles (both Track 1 Audio & Track 2 Spatial Visual OCR)
 * onto the exact Jump-Cut Recap MP4 timeline using `videoSubClips`.
 * Filters tiny unreadable jump-cut boundary slivers (< 0.35s) and preserves exact OCR `(xPct, yPct)`.
 */
function remapSourceSubtitlesToRecapTimeline(
  sourceSubtitles: SubtitleSegment[],
  videoSubClips: Array<{ clipStart: number; clipDur: number }>
): {
  globalSegments: SubtitleSegment[];
  perClipLocalSegments: SubtitleSegment[][];
} {
  if (!sourceSubtitles.length || !videoSubClips.length) {
    return {
      globalSegments: [],
      perClipLocalSegments: videoSubClips.map(() => []),
    };
  }

  const perClipLocalSegments: SubtitleSegment[][] = videoSubClips.map(() => []);
  const rawGlobal: Array<SubtitleSegment & { _origId: number }> = [];
  let recapCursor = 0;

  for (let i = 0; i < videoSubClips.length; i++) {
    const clip = videoSubClips[i];
    const clipStart = clip.clipStart;
    const clipEnd = clip.clipStart + clip.clipDur;

    for (const seg of sourceSubtitles) {
      if (seg.endTime <= clipStart || seg.startTime >= clipEnd) continue;
      const overlapStart = Math.max(seg.startTime, clipStart);
      const overlapEnd = Math.min(seg.endTime, clipEnd);
      const overlapDur = overlapEnd - overlapStart;
      const origDur = Math.max(0.1, seg.endTime - seg.startTime);

      // Skip tiny unreadable flicker fragments created by a jump-cut slicing an edge
      if (overlapDur < 0.35 && origDur >= 0.6) continue;

      const localStart = Number((overlapStart - clipStart).toFixed(3));
      const localEnd = Number((overlapEnd - clipStart).toFixed(3));
      const globalStart = Number((recapCursor + localStart).toFixed(3));
      const globalEnd = Number((recapCursor + localEnd).toFixed(3));

      const localSeg: SubtitleSegment = {
        ...seg,
        startTime: localStart,
        endTime: localEnd,
        position: seg.position ? { ...seg.position } : undefined,
      };
      perClipLocalSegments[i].push(localSeg);

      rawGlobal.push({
        ...seg,
        startTime: globalStart,
        endTime: globalEnd,
        position: seg.position ? { ...seg.position } : undefined,
        _origId: seg.id,
      });
    }

    recapCursor = Number((recapCursor + clip.clipDur).toFixed(3));
  }

  // Merge immediately contiguous slices of the exact same original segment across back-to-back sub-clips
  const mergedGlobal: SubtitleSegment[] = [];
  for (const item of rawGlobal) {
    const prev = mergedGlobal.length > 0 ? mergedGlobal[mergedGlobal.length - 1] : null;
    const prevOrigId = prev ? (prev as SubtitleSegment & { _origId?: number })._origId : -1;
    if (
      prev &&
      prevOrigId === item._origId &&
      isServerVisualOcrSeg(prev) === isServerVisualOcrSeg(item) &&
      Math.abs(item.startTime - prev.endTime) <= 0.12
    ) {
      prev.endTime = Number(Math.max(prev.endTime, item.endTime).toFixed(3));
      continue;
    }
    mergedGlobal.push({ ...item });
  }

  const cleanGlobal: SubtitleSegment[] = mergedGlobal.map((seg, idx) => {
    const copy: SubtitleSegment & { _origId?: number } = {
      ...seg,
      id: idx + 1,
    };
    delete copy._origId;
    return copy;
  });

  return {
    globalSegments: cleanGlobal,
    perClipLocalSegments,
  };
}

function resolveServerClipSubtitleText(
  seg: SubtitleSegment,
  overlayMode: OverlayDisplayMode,
  slangMode: boolean
): string {
  const myanmar = (
    slangMode
      ? seg.slangBurmeseText || seg.burmeseText || seg.perfectBurmeseText
      : seg.perfectBurmeseText || seg.burmeseText || seg.slangBurmeseText
  )
    ?.replace(/\r?\n/g, ' ')
    .replace(/[{}]/g, '')
    .trim() ?? '';

  const secondary = (seg.englishText || seg.chineseText || seg.originalText || '')
    .replace(/\r?\n/g, ' ')
    .replace(/[{}]/g, '')
    .trim();

  const hasMy = hasMyanmarScript(myanmar);

  if (overlayMode === 'english') {
    return secondary || myanmar;
  }
  if (overlayMode === 'bilingual') {
    if (secondary && hasMy && secondary !== myanmar) {
      return `${secondary}\\N${myanmar}`;
    }
    if (secondary) return secondary;
    if (hasMy) return myanmar;
    return '';
  }
  return hasMy ? myanmar : '';
}

interface ServerBrandingAssOptions {
  aspectTemplate: RecapAspectTemplate;
  topTitleText: string;
  bottomTagText: string;
  channelHandle: string;
  logoPosition: RecapLogoPosition;
  hasLogoImage: boolean;
}

interface VideoBoxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function buildServerAssHeaderAndEvents(params: {
  clipSegments: SubtitleSegment[];
  clipDur: number;
  outWidth: number;
  outHeight: number;
  videoBox: VideoBoxRect;
  overlayStyle: Partial<OverlayStyleConfig>;
  overlayMode: OverlayDisplayMode;
  slangMode: boolean;
  brandingText?: ServerBrandingAssOptions;
}): string | null {
  const {
    clipSegments,
    clipDur,
    outWidth,
    outHeight,
    videoBox,
    overlayStyle,
    overlayMode,
    slangMode,
    brandingText,
  } = params;

  const hasAnyBranding = Boolean(
    brandingText &&
      (brandingText.channelHandle ||
        brandingText.topTitleText ||
        (brandingText.aspectTemplate === 'tiktok_9_16' &&
          brandingText.bottomTagText))
  );
  if (!clipSegments.length && !hasAnyBranding) return null;

  const cqmin = Math.min(videoBox.w, videoBox.h) / 100;
  const fontSizeStep = Math.max(0, Math.min(7, Number(overlayStyle.fontSizeStep ?? 2)));
  const visualFontStep = Math.max(
    0,
    Math.min(7, Number(overlayStyle.visualCaptionFontSizeStep ?? fontSizeStep))
  );
  const mainCqmin = SERVER_BURMESE_FONT_CQMIN[fontSizeStep] ?? 4.4;
  const visualCqmin = SERVER_BURMESE_FONT_CQMIN[visualFontStep] ?? mainCqmin;

  const fontSize = Math.max(16, Math.round(mainCqmin * cqmin * 1.18));
  const visualFontSize = Math.max(14, Math.round(visualCqmin * cqmin * 1.18 * 0.86));
  const isBoldAss = Number(overlayStyle.fontWeightStep ?? 2) >= 2 ? -1 : 0;
  const primaryAss = SERVER_ASS_COLORS[String(overlayStyle.textColor || 'amber')] || '&H004DD3FC';

  const textXPct = Math.max(2, Math.min(98, Math.round(Number(overlayStyle.xPercent ?? 50))));
  const textYPct = Math.max(2, Math.min(98, Math.round(Number(overlayStyle.yPercent ?? 84))));
  const posX = videoBox.x + Math.round((textXPct / 100) * videoBox.w);
  const posY = videoBox.y + Math.round((textYPct / 100) * videoBox.h);

  const boxWidthStep = Math.max(0, Math.min(5, Number(overlayStyle.boxWidthStep ?? 3)));
  const widthRatio = SERVER_BOX_WIDTH_RATIOS[boxWidthStep] ?? 0.78;
  const horizontalMarginPx = Math.max(
    16,
    videoBox.x + Math.round((videoBox.w * (1 - widthRatio)) / 2)
  );
  const visualHorizontalMarginPx = Math.max(
    16,
    videoBox.x + Math.round((videoBox.w * (1 - 0.68)) / 2)
  );
  const visualOutlinePx = Math.max(6, Math.round(1.4 * cqmin));

  const events: string[] = [];
  const showVisualCaptions = overlayStyle.showVisualCaptions !== false;

  // Deterministic vertical de-confliction for simultaneous visual OCR captions
  const visualSegs = clipSegments.filter(isServerVisualOcrSeg);

  for (const seg of clipSegments) {
    if (seg.endTime <= seg.startTime + 0.04) continue;
    const text = resolveServerClipSubtitleText(seg, overlayMode, slangMode);
    if (!text) continue;

    if (isServerVisualOcrSeg(seg)) {
      if (!showVisualCaptions) continue;
      const rawX = typeof seg.position?.xPct === 'number' ? seg.position.xPct : 50;
      const rawY = typeof seg.position?.yPct === 'number' ? seg.position.yPct : 22;
      const clampedX = Math.max(16, Math.min(84, Math.round(rawX)));
      let clampedY = Math.max(10, Math.min(72, Math.round(rawY)));

      const overlappingEarlier = visualSegs.filter(
        (other) =>
          other !== seg &&
          other.startTime <= seg.endTime &&
          other.endTime >= seg.startTime &&
          (other.startTime < seg.startTime || other.id < seg.id)
      );
      for (const other of overlappingEarlier) {
        const otherY = Math.max(
          10,
          Math.min(72, Math.round(typeof other.position?.yPct === 'number' ? other.position.yPct : 22))
        );
        if (Math.abs(clampedY - otherY) < 10) {
          clampedY = clampedY <= 54 ? Math.min(72, clampedY + 11) : Math.max(10, clampedY - 11);
        }
      }

      const vx = videoBox.x + Math.round((clampedX / 100) * videoBox.w);
      const vy = videoBox.y + Math.round((clampedY / 100) * videoBox.h);
      events.push(
        `Dialogue: 1,${formatServerAssTime(seg.startTime)},${formatServerAssTime(
          seg.endTime
        )},VisualCaption,,0,0,0,,{\\an5\\pos(${vx},${vy})}${text}`
      );
      continue;
    }

    events.push(
      `Dialogue: 0,${formatServerAssTime(seg.startTime)},${formatServerAssTime(
        seg.endTime
      )},Default,,0,0,0,,{\\an5\\pos(${posX},${posY})}${text}`
    );
  }

  // Persistent 1-Pass Channel Branding & 9:16 Top/Bottom Bar Texts (rendered via Padauk ASS for flawless Burmese shaping)
  const clipEndAss = formatServerAssTime(Math.max(0.2, clipDur + 0.6));
  if (brandingText) {
    if (brandingText.topTitleText) {
      const topX = Math.round(outWidth / 2);
      const topY =
        brandingText.aspectTemplate === 'tiktok_9_16'
          ? Math.max(90, Math.round(videoBox.y * 0.58))
          : Math.max(32, Math.round(outHeight * 0.08));
      events.push(
        `Dialogue: 2,0:00:00.00,${clipEndAss},TopBanner,,0,0,0,,{\\an5\\pos(${topX},${topY})}${brandingText.topTitleText}`
      );
    }
    if (
      brandingText.aspectTemplate === 'tiktok_9_16' &&
      brandingText.bottomTagText
    ) {
      const botX = Math.round(outWidth / 2);
      const bottomSpace = Math.max(80, outHeight - (videoBox.y + videoBox.h));
      const botY = Math.min(
        outHeight - 54,
        Math.round(videoBox.y + videoBox.h + bottomSpace * 0.45)
      );
      events.push(
        `Dialogue: 2,0:00:00.00,${clipEndAss},BottomTag,,0,0,0,,{\\an5\\pos(${botX},${botY})}${brandingText.bottomTagText}`
      );
    }
    if (brandingText.channelHandle) {
      const padX = Math.max(20, Math.round(outWidth * 0.035));
      const padY = Math.max(18, Math.round(outHeight * 0.03));
      // Place handle cleanly in chosen corner (slightly offset if logo image shares same corner)
      const extraY = brandingText.hasLogoImage
        ? Math.round(outWidth * 0.11)
        : 0;
      let an = 9;
      let hx = outWidth - padX;
      let hy = padY + extraY;
      if (brandingText.logoPosition === 'top-left') {
        an = 7;
        hx = padX;
        hy = padY + extraY;
      } else if (brandingText.logoPosition === 'bottom-left') {
        an = 1;
        hx = padX;
        hy = outHeight - padY - extraY;
      } else if (brandingText.logoPosition === 'bottom-right') {
        an = 3;
        hx = outWidth - padX;
        hy = outHeight - padY - extraY;
      }
      events.push(
        `Dialogue: 3,0:00:00.00,${clipEndAss},ChannelHandle,,0,0,0,,{\\an${an}\\pos(${hx},${hy})}${brandingText.channelHandle}`
      );
    }
  }

  if (events.length === 0) return null;

  const topBannerSize =
    brandingText?.aspectTemplate === 'tiktok_9_16'
      ? Math.max(30, Math.round(outWidth * 0.062))
      : Math.max(22, Math.round(outHeight * 0.052));
  const bottomTagSize = Math.max(22, Math.round(outWidth * 0.042));
  const handleSize = Math.max(16, Math.round(Math.min(outWidth, outHeight) * 0.03));

  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${outWidth}`,
    `PlayResY: ${outHeight}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,Padauk,${fontSize},${primaryAss},&H00FFFFFF,&H00000000,&H64000000,${isBoldAss},0,0,0,100,100,0,0,1,2.6,1.5,5,${horizontalMarginPx},${horizontalMarginPx},20,1`,
    `Style: VisualCaption,Padauk,${visualFontSize},&H00C3F9FE,&H00FFFFFF,&H291E120C,&H291E120C,${isBoldAss},0,0,0,100,100,0,0,3,${visualOutlinePx},0,5,${visualHorizontalMarginPx},${visualHorizontalMarginPx},20,1`,
    `Style: TopBanner,Padauk,${topBannerSize},&H0034D3FC,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,3.2,2,5,36,36,24,1`,
    `Style: BottomTag,Padauk,${bottomTagSize},&H00F8FAFC,&H00FFFFFF,&H00000000,&H70000000,-1,0,0,0,100,100,0,0,1,2.2,1.2,5,36,36,24,1`,
    `Style: ChannelHandle,Padauk,${handleSize},&H38FFFFFF,&H00FFFFFF,&H50000000,&H60000000,-1,0,0,0,100,100,0,0,1,1.6,1,9,18,18,16,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    '',
  ].join('\n');
}

function buildPerClipAssScriptsForRecap(params: {
  subtitleMode: RecapRenderSubtitleMode;
  videoSubClips: Array<{ clipStart: number; clipDur: number }>;
  clipLocalOriginalSubtitles: SubtitleSegment[][];
  syncedRecapSegments: RecapSegment[];
  outWidth: number;
  outHeight: number;
  videoBox: VideoBoxRect;
  overlayStyle: Partial<OverlayStyleConfig>;
  overlayMode: OverlayDisplayMode;
  slangMode: boolean;
  brandingText?: ServerBrandingAssOptions;
}): Array<string | null> {
  const {
    subtitleMode,
    videoSubClips,
    clipLocalOriginalSubtitles,
    syncedRecapSegments,
    outWidth,
    outHeight,
    videoBox,
    overlayStyle,
    overlayMode,
    slangMode,
    brandingText,
  } = params;

  if (subtitleMode === 'none' && !brandingText) {
    return videoSubClips.map(() => null);
  }

  const out: Array<string | null> = [];
  let recapCursor = 0;

  for (let i = 0; i < videoSubClips.length; i++) {
    const clipDur = videoSubClips[i].clipDur;
    const clipRecapStart = recapCursor;
    const clipRecapEnd = recapCursor + clipDur;

    let clipSegs: SubtitleSegment[] = [];
    if (subtitleMode === 'original_translated') {
      clipSegs = clipLocalOriginalSubtitles[i] || [];
    } else if (subtitleMode === 'recap_script') {
      clipSegs = syncedRecapSegments
        .filter((s) => {
          const sStart = typeof s.ttsStart === 'number' ? s.ttsStart : 0;
          const sEnd = typeof s.ttsEnd === 'number' ? s.ttsEnd : sStart + 1;
          return sEnd > clipRecapStart && sStart < clipRecapEnd;
        })
        .map((s, idx) => {
          const sStart = typeof s.ttsStart === 'number' ? s.ttsStart : 0;
          const sEnd = typeof s.ttsEnd === 'number' ? s.ttsEnd : sStart + 1;
          return {
            id: idx + 1,
            startTime: Number(Math.max(0, sStart - clipRecapStart).toFixed(3)),
            endTime: Number(Math.min(clipDur, sEnd - clipRecapStart).toFixed(3)),
            originalText: s.text,
            burmeseText: s.text,
            perfectBurmeseText: s.text,
            source: 'audio' as const,
          };
        });
    }

    out.push(
      buildServerAssHeaderAndEvents({
        clipSegments: clipSegs,
        clipDur,
        outWidth,
        outHeight,
        videoBox,
        overlayStyle,
        overlayMode: subtitleMode === 'recap_script' ? 'myanmar' : overlayMode,
        slangMode,
        brandingText,
      })
    );
    recapCursor = Number((recapCursor + clipDur).toFixed(3));
  }

  return out;
}

/**
 * ULTRA-LOW-RAM (< 160 MB) 1-PASS JUMP-CUT + OPTIONAL PERMANENT BLUR + ASS SUBTITLE FFMPEG RENDER ENGINE:
 *
 * - Encodes each jump-cut sub-clip ONCE (zero double-encoding!) with optional Permanent Always-On Blur
 *   and per-clip Padauk ASS subtitles (Original Translated Subtitles + Vision OCR OR Recap Script).
 * - Final assembly still uses `-c:v copy` (stream copy — < 1s mux) and cleans up temp clips immediately.
 */
async function executeMax8sJumpCutFfmpegRender(params: {
  sourceVideoPath: string;
  videoSubClips: Array<{ clipStart: number; clipDur: number }>;
  polishedAudioPaths: string[];
  deliveryStyle?: RecapDeliveryStyle;
  totalDurationSec: number;
  jobDir: string;
  outputPath: string;
  outWidth: number;
  outHeight: number;
  videoBox: VideoBoxRect;
  aspectTemplate?: RecapAspectTemplate;
  blurBand?: ServerRecapBlurBand | null;
  clipAssContents?: Array<string | null>;
  fontsDir?: string;
  bgmFilePath?: string | null;
  bgmVolume?: number;
  logoOverlay?: {
    filePath: string;
    position: RecapLogoPosition;
    scalePct: number;
    opacity: number;
  } | null;
  isAborted: () => boolean;
  onFfmpegProgress?: (pct: number, detail?: string) => void;
}): Promise<void> {
  const {
    sourceVideoPath,
    videoSubClips,
    polishedAudioPaths,
    deliveryStyle = 'energetic',
    totalDurationSec,
    jobDir,
    outputPath,
    outWidth,
    outHeight,
    videoBox,
    aspectTemplate = 'original',
    blurBand,
    clipAssContents,
    fontsDir,
    bgmFilePath,
    bgmVolume = 0.12,
    logoOverlay,
    isAborted,
    onFfmpegProgress,
  } = params;

  // Step 1: Concatenate all TTS WAV beats into `combined_voice.wav` and apply Master Polish ONCE
  // (Eliminates 35x redundant loudnorm/EQ runs AND eliminates double-AAC transcoding!)
  onFfmpegProgress?.(
    4,
    `Assembling & master-polishing ${polishedAudioPaths.length} Edge-TTS voiceover tracks...`
  );
  const audioListPath = path.join(jobDir, 'audio_concat_list.txt');
  const audioListContent = polishedAudioPaths
    .map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
    .join('\n');
  await fs.promises.writeFile(audioListPath, audioListContent, 'utf8');
  const combinedVoicePath = path.join(jobDir, 'combined_voice.wav');

  const step1AudioArgs: string[] = [
    '-y',
    '-threads',
    '2',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    audioListPath,
  ];
  if (deliveryStyle === 'energetic') {
    step1AudioArgs.push('-af', ENERGETIC_MASTER_AUDIO_FILTER);
  }
  step1AudioArgs.push(
    '-c:a',
    'pcm_s16le',
    '-ar',
    '24000',
    '-ac',
    '1',
    combinedVoicePath
  );

  await runSingleFfmpegCommand({
    args: step1AudioArgs,
    timeoutMs: 60_000,
    isAborted,
  });

  // Free individual segment WAVs from /tmp immediately
  for (const p of polishedAudioPaths) {
    await fs.promises.unlink(p).catch(() => {});
  }

  // Step 2 Pre-Pass: Pre-scale & apply RGBA opacity to Channel Logo ONCE instead of repeating per clip
  let preparedLogoPath: string | null = null;
  let logoPosExpr = '';
  if (logoOverlay) {
    const logoW = Math.max(
      32,
      Math.floor((outWidth * logoOverlay.scalePct) / 100 / 2) * 2
    );
    const padX = Math.max(16, Math.round(outWidth * 0.03));
    const padY = Math.max(16, Math.round(outHeight * 0.028));
    logoPosExpr = `W-w-${padX}:${padY}`;
    if (logoOverlay.position === 'top-left') {
      logoPosExpr = `${padX}:${padY}`;
    } else if (logoOverlay.position === 'bottom-left') {
      logoPosExpr = `${padX}:H-h-${padY}`;
    } else if (logoOverlay.position === 'bottom-right') {
      logoPosExpr = `W-w-${padX}:H-h-${padY}`;
    }
    preparedLogoPath = path.join(jobDir, 'prepared_logo.png');
    await runSingleFfmpegCommand({
      args: [
        '-y',
        '-threads',
        '1',
        '-i',
        logoOverlay.filePath,
        '-vf',
        `scale=${logoW}:-1:flags=lanczos,format=rgba,colorchannelmixer=aa=${logoOverlay.opacity.toFixed(
          2
        )}`,
        '-frames:v',
        '1',
        preparedLogoPath,
      ],
      timeoutMs: 15_000,
      isAborted,
    });
  }

  // Step 2: Extract Jump-Cut sub-clips with 2 parallel ultrafast workers (1-Pass Template + Blur + Logo + ASS Burn-in!)
  // NOTE: Original source video audio is ALWAYS stripped (`-an`) per user preference.
  const totalClips = videoSubClips.length;
  const tsClipPaths: string[] = new Array(totalClips);

  const escapeFilterPath = (p: string) =>
    p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
  const escapedFontsDir = fontsDir ? escapeFilterPath(fontsDir) : '';

  // Run `fps=24` BEFORE `scale` so 60fps sources drop excess frames before scaling (~2.5x less pixel work!)
  const baseScaleFilter = `fps=24,scale=${outWidth}:${outHeight}:flags=fast_bilinear,setsar=1,format=yuv420p`;

  const clipConcurrency = Math.min(2, totalClips);
  let nextClipIdx = 0;
  let completedClips = 0;

  const runClipWorker = async () => {
    while (nextClipIdx < totalClips) {
      if (isAborted()) {
        throw new Error('Render cancelled by user.');
      }

      const i = nextClipIdx++;
      const clip = videoSubClips[i];
      const isFinalClip = i === totalClips - 1;
      const tsPath = path.join(
        jobDir,
        `clip_${String(i).padStart(4, '0')}.ts`
      );

      const assContent = clipAssContents?.[i] || null;
      let clipAssPath: string | null = null;

      try {
        let assClause = '';
        if (assContent && escapedFontsDir) {
          clipAssPath = path.join(
            jobDir,
            `clip_${String(i).padStart(4, '0')}.ass`
          );
          await fs.promises.writeFile(clipAssPath, assContent, 'utf8');
          assClause = `ass=filename='${escapeFilterPath(
            clipAssPath
          )}':fontsdir='${escapedFontsDir}'`;
        }

        const tpadClause = isFinalClip
          ? 'tpad=stop_mode=clone:stop_duration=0.55'
          : '';

        const needsComplexFilter = Boolean(
          aspectTemplate === 'tiktok_9_16' ||
            blurBand ||
            logoOverlay ||
            assClause
        );

        if (!needsComplexFilter) {
          const simpleVf = tpadClause
            ? `${baseScaleFilter},${tpadClause}`
            : baseScaleFilter;
          await runSingleFfmpegCommand({
            args: [
              '-y',
              '-threads',
              '1',
              '-ss',
              String(clip.clipStart),
              '-t',
              String(clip.clipDur),
              '-i',
              sourceVideoPath,
              '-vf',
              simpleVf,
              '-an',
              '-c:v',
              'libx264',
              '-preset',
              'ultrafast',
              '-crf',
              '24',
              '-maxrate',
              '2400k',
              '-bufsize',
              '4800k',
              '-pix_fmt',
              'yuv420p',
              '-f',
              'mpegts',
              tsPath,
            ],
            timeoutMs: 55_000,
            isAborted,
          });
        } else {
          // Unified 1-Pass filtergraph:
          // Stage A: Canvas/Template -> [canvas_v]
          // Stage B: Permanent Always-On Blur -> [post_blur]
          // Stage C: Optional Channel Logo Overlay -> [post_logo]
          // Stage D: Optional ASS (Subtitles + OCR + Branding Text) + tpad -> [vout]
          const graphParts: string[] = [];

          if (aspectTemplate === 'tiktok_9_16') {
            // Downscale backdrop to 180x320 -> fast boxblur -> bilinear upscale (40-60% faster, smoother cinema blur!)
            graphParts.push(
              `[0:v]fps=24,format=yuv420p,split=2[bg_src][fg_src]`,
              `[bg_src]scale=180:320:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=180:320,boxblur=luma_radius=5:luma_power=1,scale=${outWidth}:${outHeight}:flags=bilinear,eq=brightness=-0.26:saturation=0.78[bg_canvas]`,
              `[fg_src]scale=${videoBox.w}:${videoBox.h}:flags=fast_bilinear,setsar=1[fg_scaled]`,
              `[bg_canvas][fg_scaled]overlay=${videoBox.x}:${videoBox.y}[canvas_v]`
            );
          } else {
            graphParts.push(`[0:v]${baseScaleFilter}[canvas_v]`);
          }

          let currentLabel = '[canvas_v]';

          if (blurBand) {
            const bx = Math.max(0, Math.min(outWidth - 16, blurBand.x));
            const by = Math.max(0, Math.min(outHeight - 16, blurBand.y));
            const bw = Math.max(16, Math.min(outWidth - bx, blurBand.w));
            const bh = Math.max(16, Math.min(outHeight - by, blurBand.h));
            const maxRadius = Math.max(2, Math.floor(Math.min(bw, bh) / 4) - 1);
            const lumaR =
              blurBand.lumaRadius > 0
                ? Math.max(2, Math.min(maxRadius, blurBand.lumaRadius))
                : 0;
            const drawboxClause =
              blurBand.bgOpacity > 0.02
                ? `drawbox=x=${bx}:y=${by}:w=${bw}:h=${bh}:color=black@${blurBand.bgOpacity.toFixed(
                    2
                  )}:t=fill`
                : '';

            if (lumaR > 0) {
              if (lumaR > 4 && bw >= 64 && bh >= 48) {
                // Half-resolution boxblur -> bilinear upscale (~3.5x faster, cleaner blur)
                const halfW = Math.max(16, Math.floor(bw / 4) * 2);
                const halfH = Math.max(16, Math.floor(bh / 4) * 2);
                const maxHalfR = Math.max(
                  2,
                  Math.floor(Math.min(halfW, halfH) / 4) - 1
                );
                const halfR = Math.max(2, Math.min(maxHalfR, Math.round(lumaR / 2)));
                graphParts.push(
                  `${currentLabel}split=2[b_base][b_tmp]`,
                  `[b_tmp]crop=${bw}:${bh}:${bx}:${by},scale=${halfW}:${halfH}:flags=fast_bilinear,boxblur=luma_radius=${halfR}:luma_power=1,scale=${bw}:${bh}:flags=bilinear[b_blur]`,
                  `[b_base][b_blur]overlay=${bx}:${by}${
                    drawboxClause ? `,${drawboxClause}` : ''
                  }[post_blur]`
                );
              } else {
                graphParts.push(
                  `${currentLabel}split=2[b_base][b_tmp]`,
                  `[b_tmp]crop=${bw}:${bh}:${bx}:${by},boxblur=luma_radius=${lumaR}:luma_power=1[b_blur]`,
                  `[b_base][b_blur]overlay=${bx}:${by}${
                    drawboxClause ? `,${drawboxClause}` : ''
                  }[post_blur]`
                );
              }
              currentLabel = '[post_blur]';
            } else if (drawboxClause) {
              graphParts.push(`${currentLabel}${drawboxClause}[post_blur]`);
              currentLabel = '[post_blur]';
            }
          }

          if (preparedLogoPath) {
            // Directly overlay pre-scaled RGBA logo PNG (zero repeated per-clip Lanczos scaling!)
            graphParts.push(
              `${currentLabel}[1:v]overlay=${logoPosExpr}[post_logo]`
            );
            currentLabel = '[post_logo]';
          }

          const postFilters = [assClause, tpadClause, 'format=yuv420p'].filter(
            Boolean
          );
          graphParts.push(`${currentLabel}${postFilters.join(',')}[vout]`);

          const filterComplex = graphParts.join(';\n');

          const ffArgs: string[] = [
            '-hide_banner',
            '-y',
            '-threads',
            '1',
            '-ss',
            String(clip.clipStart),
            '-t',
            String(clip.clipDur),
            '-i',
            sourceVideoPath,
          ];
          if (preparedLogoPath) {
            ffArgs.push('-i', preparedLogoPath);
          }
          ffArgs.push(
            '-filter_complex',
            filterComplex,
            '-map',
            '[vout]',
            '-an',
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-crf',
            '23',
            '-maxrate',
            '2600k',
            '-bufsize',
            '5200k',
            '-pix_fmt',
            'yuv420p',
            '-f',
            'mpegts',
            tsPath
          );

          await runSingleFfmpegCommand({
            args: ffArgs,
            timeoutMs: 65_000,
            isAborted,
          });
        }
      } finally {
        if (clipAssPath) await fs.promises.unlink(clipAssPath).catch(() => {});
      }

      tsClipPaths[i] = tsPath;
      completedClips++;

      const clipPct = Math.min(
        92,
        Math.round(8 + (completedClips / totalClips) * 84)
      );
      onFfmpegProgress?.(
        clipPct,
        `FFmpeg 1-Pass Shot Render (${completedClips}/${totalClips} clips @ 2x parallel)...`
      );
    }
  };

  await Promise.all(
    Array.from({ length: clipConcurrency }, () => runClipWorker())
  );

  // Step 3: Stream-copy mux (`-c:v copy`) all `.ts` clips + Edge-TTS (+ optional looped Custom BGM with smooth fades)
  onFfmpegProgress?.(
    95,
    bgmFilePath
      ? `Muxing ${totalClips} Jump-Cut clips + Edge-TTS + Custom BGM (${Math.round(
          bgmVolume * 100
        )}%)...`
      : `Muxing ${totalClips} Jump-Cut clips + Edge-TTS [a_voice] master MP4...`
  );

  const tsListPath = path.join(jobDir, 'ts_concat_list.txt');
  await fs.promises.writeFile(
    tsListPath,
    tsClipPaths.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'),
    'utf8'
  );

  const safeTotalDur = Math.max(1.0, Number(totalDurationSec) || 5.0);
  const voiceFadeOutDur = Math.min(0.25, safeTotalDur * 0.1);
  const voiceFadeOutStart = Math.max(0, safeTotalDur - voiceFadeOutDur);

  const step3Args: string[] = [
    '-y',
    '-threads',
    '2',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    tsListPath,
    '-i',
    combinedVoicePath,
  ];

  if (bgmFilePath) {
    const safeBgmVol = Math.max(0.02, Math.min(0.45, Number(bgmVolume) || 0.12));
    const bgmFadeIn = Math.min(0.8, safeTotalDur * 0.2);
    const bgmFadeOut = Math.min(1.8, safeTotalDur * 0.25);
    const bgmFadeOutStart = Math.max(0, safeTotalDur - bgmFadeOut);

    step3Args.push(
      '-stream_loop',
      '-1',
      '-i',
      bgmFilePath,
      '-filter_complex',
      `[1:a]aresample=44100,aformat=channel_layouts=stereo,afade=t=in:st=0:d=0.05,afade=t=out:st=${voiceFadeOutStart.toFixed(
        2
      )}:d=${voiceFadeOutDur.toFixed(2)},volume=1.0[v_tts];` +
        `[2:a]aresample=44100,aformat=channel_layouts=stereo,atrim=0:${safeTotalDur.toFixed(
          2
        )},asetpts=PTS-STARTPTS,volume=${safeBgmVol.toFixed(
          3
        )},afade=t=in:st=0:d=${bgmFadeIn.toFixed(
          2
        )},afade=t=out:st=${bgmFadeOutStart.toFixed(
          2
        )}:d=${bgmFadeOut.toFixed(2)}[v_bgm];` +
        `[v_tts][v_bgm]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[a_out]`,
      '-map',
      '0:v',
      '-map',
      '[a_out]'
    );
  } else {
    step3Args.push(
      '-filter_complex',
      `[1:a]aresample=24000,afade=t=in:st=0:d=0.04,afade=t=out:st=${voiceFadeOutStart.toFixed(
        2
      )}:d=${voiceFadeOutDur.toFixed(2)}[a_voice]`,
      '-map',
      '0:v',
      '-map',
      '[a_voice]'
    );
  }

  step3Args.push(
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-bsf:a',
    'aac_adtstoasc',
    '-movflags',
    '+faststart',
    outputPath
  );

  await runSingleFfmpegCommand({
    args: step3Args,
    timeoutMs: DEFAULT_RECAP_FFMPEG_TIMEOUT_MS,
    isAborted,
  });

  // Step 4: Clean up all intermediate `.ts` clips, `combined_voice.wav` & `prepared_logo.png` immediately to free `/tmp` RAM
  for (const tsPath of tsClipPaths) {
    await fs.promises.unlink(tsPath).catch(() => {});
  }
  await fs.promises.unlink(combinedVoicePath).catch(() => {});
  if (preparedLogoPath) {
    await fs.promises.unlink(preparedLogoPath).catch(() => {});
  }
  await fs.promises.unlink(tsListPath).catch(() => {});
  await fs.promises.unlink(audioListPath).catch(() => {});

  onFfmpegProgress?.(100, 'Completed Recap MP4 Render!');
}


