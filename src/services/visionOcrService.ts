import { GeminiModelOption, LogLevel, SubtitleSegment } from '../types/subtitle';
import {
  ExtractedVideoFrame,
  ExtractKeyframesOptions,
  StreamContactSheetsMeta,
  VisionContactSheet,
  buildVisionContactSheets,
  streamExtractVisionContactSheets,
} from './videoFrameService';
import {
  VisualOcrCaption,
  computeCharBigramSimilarity,
  computeLevenshteinDistance,
  normalizeForSimilarity,
} from '../utils/dialogueMergeEngine';
import {
  AiProviderId,
  GEMINI_VISION_OCR_MODELS,
  GROQ_VISION_OCR_MODELS,
  applySmartInterBatchPacing,
  executeVisionOcrTask,
  getVisionConcurrencyCapacity,
  loadGeminiKeysOrdered,
  loadGroqKeysOrdered,
} from './aiTaskRouter';

export interface VisionOcrSheetPartialUpdate {
  captions: VisualOcrCaption[];
  visualOcrSegments: SubtitleSegment[];
  visualSceneLog: string;
  lastScannedSec: number;
  completedSheets: number;
  totalSheets: number;
}

export interface ExtractOnScreenDialogueOptions {
  /** Legacy/fallback batch size hint (contact sheet mode uses auto 4-panel 2x2 by default) */
  batchSize?: number;
  /** Automatically pick optimal 4-panel orientation grid (2x2 landscape/portrait; default: true) */
  auto6PanelGrid?: boolean;
  /** Explicit contact sheet grid columns (used when auto6PanelGrid === false; default: 2) */
  gridCols?: number;
  /** Explicit contact sheet grid rows (used when auto6PanelGrid === false; default: 2) */
  gridRows?: number;
  /** Sampling interval hint in seconds used to infer end time & stitch tolerance (default: 1.75s) */
  intervalSec?: number;
  /** Same-key cooldown pacing in seconds when wrapping back around to the same API key (default: 6s) */
  interBatchDelaySeconds?: number;
  /** Concurrent Vision sheet workers (default: 1 via Zero-RPM-Hit scheduler) */
  concurrency?: number;
  /** Optional Gemini Vision model hint (defaults to gemini-3.6-flash) */
  geminiModel?: GeminiModelOption;
  /** Optional key pools forwarded directly from React settings state */
  geminiApiKey?: string;
  geminiApiKeyPool?: string[];
  groqApiKey?: string;
  groqApiKeyPool?: string[];
  /** Existing captions from an earlier partial scan (merged cleanly on incremental Resume) */
  existingCaptions?: VisualOcrCaption[];
  /** Existing timestamped visual scene log from an earlier partial scan (prepended cleanly on Resume) */
  existingSceneLog?: string;
  /** Fired after EVERY succeeded contact sheet so callers can persist incremental checkpoints into MasterAnalysisCache */
  onSheetCompleted?: (partial: VisionOcrSheetPartialUpdate) => void;
  /** Abort callback for Pause/Stop */
  shouldAbort?: () => boolean;
  /** Optional external AbortSignal */
  signal?: AbortSignal;
  /** Log callback */
  onLog?: (message: string, level?: LogLevel) => void;
  /** Progress callback (0..100, subStatusText) */
  onProgress?: (pct: number, subText?: string) => void;
}

export interface VisionOcrExtractionResult {
  captions: VisualOcrCaption[];
  visualOcrSegments: SubtitleSegment[];
  visualSceneLog: string;
  scannedFrames: number;
  contactSheetsCount: number;
  succeededSheets: number;
  failedSheets: number;
  providerUsed: 'groq' | 'gemini' | 'mixed' | 'none';
  modelsUsed: string[];
}

export function visualOcrCaptionsToSegments(
  captions: VisualOcrCaption[]
): SubtitleSegment[] {
  return captions.map((cap, idx) => ({
    id: idx + 1,
    startTime: Number(cap.start.toFixed(3)),
    endTime: Number(cap.end.toFixed(3)),
    originalText: cap.text,
    burmeseText: '',
    source: 'visual_ocr',
    isVisualOcr: true,
    ...(typeof cap.xPct === 'number' && typeof cap.yPct === 'number'
      ? { position: { xPct: cap.xPct, yPct: cap.yPct } }
      : {}),
    ...(cap.speakerHint ? { speakerHint: cap.speakerHint } : {}),
    ...(cap.sceneSpeakerHint ? { sceneSpeakerHint: cap.sceneSpeakerHint } : {}),
  }));
}

export function segmentsToVisualOcrCaptions(
  segments: SubtitleSegment[]
): VisualOcrCaption[] {
  return segments
    .filter((s) => s.source === 'visual_ocr' || Boolean(s.isVisualOcr))
    .map((s) => ({
      start: s.startTime,
      end: s.endTime,
      text: s.originalText,
      ...(s.position &&
      typeof s.position.xPct === 'number' &&
      typeof s.position.yPct === 'number'
        ? {
            xPct: s.position.xPct,
            yPct: s.position.yPct,
            ...(s.position.nearResolved ? { nearResolved: true } : {}),
          }
        : {}),
      ...(s.speakerHint ? { speakerHint: s.speakerHint } : {}),
      ...(s.sceneSpeakerHint ? { sceneSpeakerHint: s.sceneSpeakerHint } : {}),
    }));
}

const DEFAULT_GRID_COLS = 2;
const DEFAULT_GRID_ROWS = 2;
const DEFAULT_INTERVAL_SEC = 1.75;
const DEFAULT_SHEET_QUALITY = 0.85;

function buildContactSheetVisionPrompt(sheet: VisionContactSheet, _intervalSec: number): string {
  const panelLegend = sheet.cells
    .map((c) => `#${c.panelNumber} = ${c.timestampLabel} (${c.timestampSec.toFixed(2)}s)`)
    .join(', ');
  const panelOrderList = sheet.cells.map((c) => `#${c.panelNumber}`).join(', ');

  return [
    'You are a precision Video Subtitle & Speech-Bubble Spatial Vision OCR + Cinematic Visual Scene Engine.',
    `The attached image is a high-resolution ${sheet.gridCols}x${sheet.gridRows} (${sheet.cells.length}-panel) ${sheet.aspectMode} CONTACT SHEET GRID (${sheet.width}x${sheet.height}) containing ${sheet.cells.length} sequential video frames.`,
    `Read the 4-panel (2x2) grid strictly LEFT-TO-RIGHT, TOP-TO-BOTTOM (${panelOrderList}).`,
    `Each panel has a dark header strip ABOVE the video image displaying its exact number & timestamp: ${panelLegend}.`,
    '',
    'PRIMARY TASK (1 — SPATIAL ON-SCREEN OCR FIRST):',
    'Inspect every panel and extract EVERY meaningful on-screen dialogue caption, speech bubble, thought bubble, narrative callout, or pet/animal/silent character text — including small bubbles near characters.',
    '',
    'STRICT EXCLUSION RULES (DO NOT EXTRACT INTO `captions`):',
    '- NEVER extract the "#1 00:00.2" header bar text above each video frame.',
    '- NEVER extract channel logos, TV bugs, TikTok / Douyin / Bilibili / YouTube watermarks, usernames, or "@handles".',
    '- NEVER extract video player UI buttons, like/comment counters, progress bars, or clocks.',
    '- NEVER extract incidental background signs, shop names, street signs, clothing logos, or posters that are NOT dialogue/story captions.',
    '',
    'SPATIAL COORDINATES (`xPct`, `yPct` — MANDATORY FOR EVERY CAPTION):',
    '- For EVERY detected caption or speech bubble, you MUST measure and return `xPct` (0-100) and `yPct` (0-100) for the EXACT pixel CENTER of that original on-screen text strictly inside its INDIVIDUAL panel VIDEO IMAGE area (EXCLUDING the dark header strip above it).',
    '- `xPct`: 0 = left edge of the panel video image, 50 = horizontal center, 100 = right edge. (e.g. left speech bubble ≈ 24, right sign ≈ 76).',
    '- `yPct`: 0 = top edge of the panel video image (just below the dark header bar), 50 = vertical middle, 100 = bottom edge.',
    '- NEVER copy a fixed example number — accurately estimate where that specific text actually sits on screen so the translated caption appears right near the original text.',
    '',
    'PRECISE TIMING RULES (SYNC APPEAR + 0.5s AFTER DISAPPEAR):',
    '- Use exact numeric seconds from the panel legend above for `"start"` and `"end"`.',
    '- `"start"` MUST match the FIRST panel timestamp where that original caption/bubble appears (so the translation appears together right when the original appears).',
    '- Keep text verbatim in its original language (Chinese, English, etc.). Do NOT translate yet.',
    '- If consecutive panels show the SAME caption or speech bubble, merge them into ONE continuous entry with `"start"` = first matching panel seconds, and `"end"` = last matching panel seconds + 0.5 (i.e. disappear 0.5s after the original text disappears; NEVER stretch past +0.5s).',
    '- If it appears in ONLY ONE panel, set `"start"` = that panel seconds and `"end"` = that panel seconds + 0.5.',
    '',
    'OPTIONAL VISUAL SPEAKER CUE (`sceneSpeakerHint`):',
    '- If the speaker or bubble subject is clearly visible in that frame, include a short `sceneSpeakerHint` such as `"female speaker"`, `"male speaker"`, `"cat/animal"`, `"child speaker"`, or `"elder speaker"`. Omit if unclear.',
    '',
    'SECONDARY TASK (2 — STORY-RICH ENGLISH `sceneBeat`):',
    `- After completing \`captions\`, provide \`"sceneBeat"\`: a vivid, concrete 25–32 word English visual story summary covering the Setup -> Action -> Reaction across all ${sheet.cells.length} panels (who is on screen, clothing/distinctive visual cues, key props, physical actions/turns, and facial expressions/emotions).`,
    '',
    'OUTPUT FORMAT (STRICT OCR-FIRST JSON OBJECT ONLY):',
    'Return ONLY a valid JSON object (no markdown fences, no commentary) with `"captions"` FIRST and `"sceneBeat"` SECOND:',
    '{',
    '  "captions": [',
    '    { "start": 10.0, "end": 11.75, "text": "...", "xPct": 28, "yPct": 34, "sceneSpeakerHint": "Male lead" }',
    '  ],',
    '  "sceneBeat": "Vivid 25-32 word English visual summary of characters, costumes, key props, physical action progression, and facial expressions across these panels."',
    '}',
    'If NO meaningful dialogue captions or speech bubbles appear in any panel, set `"captions": []` and still include `"sceneBeat"`.',
  ].join('\n');
}

function parseTimestampSec(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
  if (typeof val === 'string') {
    const trimmed = val.trim().replace(/s$/i, '');
    const num = Number(trimmed);
    if (Number.isFinite(num) && num >= 0) return num;
    const parts = trimmed.replace(',', '.').split(':').map((p) => parseFloat(p));
    if (parts.every((p) => Number.isFinite(p) && p >= 0)) {
      if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
      if (parts.length === 2) return parts[0] * 60 + parts[1];
    }
  }
  return null;
}

function parseOptionalSpatialCoord(val: unknown, min: number, max: number): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const num = Number(val);
  if (!Number.isFinite(num)) return undefined;
  // Normalize 0..1 fractional coordinates automatically if an LLM emits normalized ratios
  const scaled = num > 0 && num <= 1 ? num * 100 : num;
  return Number(Math.max(min, Math.min(max, scaled)).toFixed(1));
}

const CORNER_BADGE_ECHO_RE = /^#\d{1,2}\s+\d{1,2}:\d{2}(?:\.\d)?$/;
const VISUAL_DISAPPEAR_GRACE_SEC = 0.5;
const VISUAL_MIN_DURATION_SEC = 0.5;

function sanitizeSheetCaptions(
  rawItems: Array<Record<string, unknown>>,
  sheet: VisionContactSheet,
  intervalSec: number
): VisualOcrCaption[] {
  if (sheet.cells.length === 0) return [];
  const minTs = Math.max(0, sheet.startSec - Math.min(0.6, intervalSec * 0.5));
  const maxEndBound = sheet.endSec + VISUAL_DISAPPEAR_GRACE_SEC + Math.min(0.75, intervalSec * 0.5);
  const panelTimestamps = sheet.cells.map((c) => c.timestampSec);
  const isRawPanelTs = (sec: number): boolean =>
    panelTimestamps.some((pTs) => Math.abs(sec - pTs) <= 0.08);

  const out: VisualOcrCaption[] = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const text = String(item.text ?? item.caption ?? '').trim().replace(/\s+/g, ' ');
    if (!text) continue;
    // Filter out accidental echoes of the grid's top-left "#1 01:14.0" badge
    if (CORNER_BADGE_ECHO_RE.test(text)) continue;
    // Ignore tiny stray punctuation-only artifacts
    if (normalizeForSimilarity(text).length === 0) continue;

    const rawStart = parseTimestampSec(item.start ?? item.startTime);
    const rawEnd = parseTimestampSec(item.end ?? item.endTime);

    const start =
      rawStart !== null ? Math.max(minTs, Math.min(sheet.endSec, rawStart)) : sheet.startSec;

    // Appear with original (`start`); disappear 0.5s after original disappears:
    // - If LLM omitted `end` or returned `end <= start`: end = start + 0.5s
    // - If LLM returned the raw timestamp of the last panel where text appeared (without grace): end = rawEnd + 0.5s
    // - Otherwise preserve LLM's `disappear + 0.5s` end time within tight sheet bounds
    let end: number;
    if (rawEnd === null || rawEnd <= start + 0.05) {
      end = start + VISUAL_DISAPPEAR_GRACE_SEC;
    } else if (isRawPanelTs(rawEnd)) {
      end = rawEnd + VISUAL_DISAPPEAR_GRACE_SEC;
    } else {
      end = rawEnd;
    }
    end = Math.min(maxEndBound, Math.max(start + VISUAL_MIN_DURATION_SEC, end));

    const posObj =
      item.position && typeof item.position === 'object'
        ? (item.position as Record<string, unknown>)
        : undefined;
    const xPct = parseOptionalSpatialCoord(item.xPct ?? posObj?.xPct ?? item.x, 2, 98);
    const yPct = parseOptionalSpatialCoord(item.yPct ?? posObj?.yPct ?? item.y, 4, 96);
    const speakerHint = String(item.speakerHint ?? item.speaker ?? '').trim() || undefined;
    const sceneSpeakerHint =
      String(item.sceneSpeakerHint ?? item.speakerGender ?? '').trim() || undefined;

    out.push({
      start: Number(start.toFixed(3)),
      end: Number(Math.max(start + VISUAL_MIN_DURATION_SEC, end).toFixed(3)),
      text,
      ...(typeof xPct === 'number' && typeof yPct === 'number' ? { xPct, yPct } : {}),
      speakerHint,
      sceneSpeakerHint,
    });
  }

  return out;
}

/**
 * Stitches captions across contact sheet boundaries when the same on-screen caption
 * remains visible from Sheet N into Sheet N+1.
 * Scans ALL recent active bubbles (`cand.end >= curr.start - maxTouchGap`) so simultaneous
 * alternating bubbles `[Bubble A, Bubble B]` stitch cleanly without creating duplicates,
 * while preserving exact original on-screen durations (no artificial 1.8s stretch).
 */
function stitchCrossSheetCaptions(
  captions: VisualOcrCaption[],
  intervalSec: number
): VisualOcrCaption[] {
  const sorted = [...captions].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: VisualOcrCaption[] = [];
  const maxTouchGap = Math.max(1.2, intervalSec * 1.6);

  for (const curr of sorted) {
    const normCurr = normalizeForSimilarity(curr.text);
    const lenCurr = Array.from(normCurr).length;
    let bestMatch: VisualOcrCaption | null = null;
    let bestSim = 0;

    for (let j = merged.length - 1; j >= 0; j--) {
      const cand = merged[j];
      if (cand.end < curr.start - maxTouchGap) {
        continue;
      }
      const sim = computeCharBigramSimilarity(cand.text, curr.text);
      const normCand = normalizeForSimilarity(cand.text);
      const lenCand = Array.from(normCand).length;
      const isShortEditMatch =
        Math.min(lenCand, lenCurr) >= 2 &&
        Math.max(lenCand, lenCurr) <= 6 &&
        computeLevenshteinDistance(normCand, normCurr) <= 1;
      const effectiveSim = isShortEditMatch ? Math.max(sim, 0.85) : sim;
      if ((sim >= 0.82 || isShortEditMatch) && effectiveSim > bestSim) {
        bestSim = effectiveSim;
        bestMatch = cand;
      }
    }

    if (bestMatch) {
      bestMatch.end = Number(Math.max(bestMatch.end, curr.end).toFixed(3));
      if (curr.text.length > bestMatch.text.length) {
        bestMatch.text = curr.text;
        if (typeof curr.xPct === 'number' && typeof curr.yPct === 'number') {
          bestMatch.xPct = curr.xPct;
          bestMatch.yPct = curr.yPct;
        }
      } else if (
        (typeof bestMatch.xPct !== 'number' || typeof bestMatch.yPct !== 'number') &&
        typeof curr.xPct === 'number' &&
        typeof curr.yPct === 'number'
      ) {
        bestMatch.xPct = curr.xPct;
        bestMatch.yPct = curr.yPct;
      }
      if (!bestMatch.speakerHint && curr.speakerHint) {
        bestMatch.speakerHint = curr.speakerHint;
      }
      if (!bestMatch.sceneSpeakerHint && curr.sceneSpeakerHint) {
        bestMatch.sceneSpeakerHint = curr.sceneSpeakerHint;
      }
      continue;
    }

    merged.push({
      ...curr,
      end: Number(Math.max(curr.start + VISUAL_MIN_DURATION_SEC, curr.end).toFixed(3)),
    });
  }

  return merged;
}

/**
 * High-Recall Spatial Vision OCR + Story Scene Log Engine for Stage 2B.
 *
 * - Sharp 4-Panel (2x2) Contact Sheets with normalized `(xPct, yPct)` + English `sceneBeat`
 * - Zero-Clash Key-First, Model-Second routing via `aiTaskRouter.ts`:
 *   1) Gemini Vision (`gemini-3.6-flash` -> `gemini-3.5-flash-lite`)
 *   2) Groq Qwen Vision Fallback (`qwen/qwen3.8-27b` with JSON mode)
 */
export async function extractOnScreenDialogue(
  frames: ExtractedVideoFrame[],
  options: ExtractOnScreenDialogueOptions = {}
): Promise<VisionOcrExtractionResult> {
  const existingCaptions = Array.isArray(options.existingCaptions) ? options.existingCaptions : [];
  const existingSceneLogLines = (options.existingSceneLog || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const intervalSec = Math.max(0.5, Number(options.intervalSec) || DEFAULT_INTERVAL_SEC);

  if (!Array.isArray(frames) || frames.length === 0) {
    const preservedStitched = stitchCrossSheetCaptions(existingCaptions, intervalSec);
    return {
      captions: preservedStitched,
      visualOcrSegments: visualOcrCaptionsToSegments(preservedStitched),
      visualSceneLog: existingSceneLogLines.join('\n'),
      scannedFrames: 0,
      contactSheetsCount: 0,
      succeededSheets: 0,
      failedSheets: 0,
      providerUsed: existingCaptions.length > 0 || existingSceneLogLines.length > 0 ? 'gemini' : 'none',
      modelsUsed: [],
    };
  }

  const auto6PanelGrid = options.auto6PanelGrid ?? true;
  const gridCols = Math.max(1, Math.min(4, Math.round(options.gridCols ?? DEFAULT_GRID_COLS)));
  const gridRows = Math.max(1, Math.min(4, Math.round(options.gridRows ?? DEFAULT_GRID_ROWS)));
  const sameKeyCooldownSec = Math.max(0, Math.min(30, Math.round(options.interBatchDelaySeconds ?? 6)));
  const geminiModel: GeminiModelOption = options.geminiModel ?? GEMINI_VISION_OCR_MODELS[0];

  const geminiKeyCount = Array.from(
    new Set([
      ...(options.geminiApiKey?.trim() ? [options.geminiApiKey.trim()] : []),
      ...(options.geminiApiKeyPool || []).map((k) => k.trim()).filter(Boolean),
      ...loadGeminiKeysOrdered(),
    ])
  ).length;
  const groqKeyCount = Array.from(
    new Set([
      ...(options.groqApiKey?.trim() ? [options.groqApiKey.trim()] : []),
      ...(options.groqApiKeyPool || []).map((k) => k.trim()).filter(Boolean),
      ...loadGroqKeysOrdered(),
    ])
  ).length;

  if (geminiKeyCount === 0 && groqKeyCount === 0) {
    throw new Error(
      `STAGE_POOL_EXHAUSTED [Vision OCR (${GEMINI_VISION_OCR_MODELS.join(' -> ')} | Groq ${GROQ_VISION_OCR_MODELS[0]})]: Stage 2B Vision OCR အတွက် Gemini API Key (သို့မဟုတ် Groq API Key) ထည့်သွင်းထားခြင်း မရှိပါ။ API Keys ထဲတွင် Key ထည့်သွင်းပြီး Resume နှိပ်ပါ။`
    );
  }

  options.onProgress?.(
    3,
    auto6PanelGrid
      ? `Stitching ${frames.length} adaptive keyframes into crisp 4-panel (2x2) Contact Sheets...`
      : `Stitching ${frames.length} keyframes into aspect-matched ${gridCols}x${gridRows} Contact Sheets...`
  );
  const contactSheets = await buildVisionContactSheets(frames, gridCols, gridRows, {
    auto6PanelGrid,
    quality: DEFAULT_SHEET_QUALITY,
    signal: options.signal,
  });

  if (contactSheets.length === 0) {
    const preservedStitched = stitchCrossSheetCaptions(existingCaptions, intervalSec);
    return {
      captions: preservedStitched,
      visualOcrSegments: visualOcrCaptionsToSegments(preservedStitched),
      visualSceneLog: existingSceneLogLines.join('\n'),
      scannedFrames: frames.length,
      contactSheetsCount: 0,
      succeededSheets: 0,
      failedSheets: 0,
      providerUsed: 'none',
      modelsUsed: [],
    };
  }

  const resolvedConcurrency = Math.max(
    1,
    Math.min(
      3,
      contactSheets.length,
      Math.round(options.concurrency ?? getVisionConcurrencyCapacity())
    )
  );

  const firstSheet = contactSheets[0];
  options.onLog?.(
    `[1-Pass Unified Master Vision] Packed ${frames.length} keyframes into ${contactSheets.length} crisp ${firstSheet.gridCols}×${firstSheet.gridRows} ${firstSheet.aspectMode} 4-Panel Contact Sheet(s) (${firstSheet.width}×${firstSheet.height}, ${firstSheet.cellWidth}×${firstSheet.cellHeight}/cell + ${firstSheet.headerHeight}px header, JPEG 0.85 · Gemini Keys=${geminiKeyCount} [${GEMINI_VISION_OCR_MODELS.join(' -> ')}] · Groq Fallback Keys=${groqKeyCount} [${GROQ_VISION_OCR_MODELS[0]}] · concurrency=${resolvedConcurrency}${
      existingSceneLogLines.length > 0 || existingCaptions.length > 0
        ? ` · Resuming from ${existingSceneLogLines.length} cached beat(s)`
        : ''
    }).`,
    'info'
  );

  const sheetResults: VisualOcrCaption[][] = new Array(contactSheets.length).fill(null).map(() => []);
  const sheetSceneBeats: Array<string | null> = new Array(contactSheets.length).fill(null);
  const sheetSucceededFlags: boolean[] = new Array(contactSheets.length).fill(false);
  const usedProviders = new Set<AiProviderId>();
  const usedModels = new Set<string>();

  let nextSheetIndex = 0;
  let completedSheets = 0;
  let succeededSheets = 0;
  let failedSheets = 0;
  let lastExhaustedError: string | null = null;

  const buildCumulativeSnapshot = () => {
    const mergedCaptions = stitchCrossSheetCaptions(
      [...existingCaptions, ...sheetResults.flat()],
      intervalSec
    );
    const mergedVisualOcrSegments = visualOcrCaptionsToSegments(mergedCaptions);
    const mergedSceneLog = [
      ...existingSceneLogLines,
      ...sheetSceneBeats.filter((line): line is string => Boolean(line && line.trim())),
    ].join('\n');
    let contiguousEndSec = 0;
    for (let idx = 0; idx < contactSheets.length; idx++) {
      if (sheetSucceededFlags[idx]) {
        contiguousEndSec = contactSheets[idx].endSec;
      } else {
        break;
      }
    }
    return {
      captions: mergedCaptions,
      visualOcrSegments: mergedVisualOcrSegments,
      visualSceneLog: mergedSceneLog,
      lastScannedSec: contiguousEndSec,
    };
  };

  const runWorker = async () => {
    while (true) {
      if (options.shouldAbort?.() || options.signal?.aborted) {
        throw new Error('PIPELINE_PAUSED_BY_USER');
      }

      const sheetIdx = nextSheetIndex++;
      if (sheetIdx >= contactSheets.length) break;

      const sheet = contactSheets[sheetIdx];
      const sheetLabel = `Contact Sheet ${sheetIdx + 1}/${contactSheets.length} (${sheet.cells.length} frames · ${sheet.startSec.toFixed(
        1
      )}s–${sheet.endSec.toFixed(1)}s)`;
      const pct = Math.min(
        96,
        Math.max(5, Math.round((completedSheets / contactSheets.length) * 90) + 5)
      );

      options.onProgress?.(pct, `Scanning ${sheetLabel}...`);

      const promptText = buildContactSheetVisionPrompt(sheet, intervalSec);

      try {
        const res = await executeVisionOcrTask({
          imageDataUrl: sheet.dataUrl,
          promptText,
          intervalSec,
          minTimestampSec: sheet.startSec,
          maxTimestampSec: sheet.endSec,
          frameCount: sheet.cells.length,
          geminiModel,
          geminiApiKey: options.geminiApiKey,
          geminiApiKeyPool: options.geminiApiKeyPool,
          groqApiKey: options.groqApiKey,
          groqApiKeyPool: options.groqApiKeyPool,
          label: sheetLabel,
          progressPercent: pct,
          onLog: options.onLog,
          onProgress: options.onProgress,
          shouldAbort: options.shouldAbort,
          signal: options.signal,
        });

        succeededSheets++;
        sheetSucceededFlags[sheetIdx] = true;
        usedProviders.add(res.providerUsed);
        usedModels.add(res.modelUsed);

        const cleaned = sanitizeSheetCaptions(res.rawItems, sheet, intervalSec);
        sheetResults[sheetIdx] = cleaned;

        if (res.sceneBeat && res.sceneBeat.trim()) {
          const sheetEndSec = Number((sheet.endSec + intervalSec).toFixed(1));
          sheetSceneBeats[sheetIdx] = `[${sheet.startSec.toFixed(1)}s–${sheetEndSec}s] ${res.sceneBeat.trim()}`;
        }

        options.onLog?.(
          `[Unified Vision · ${res.providerUsed.toUpperCase()} · ${res.modelUsed}] ${sheetLabel} -> ${cleaned.length} spatial caption(s)${
            res.sceneBeat ? ' + 1 sceneBeat' : ''
          }.`,
          cleaned.length > 0 ? 'success' : 'info'
        );

        // Incremental checkpoint save immediately after each succeeded sheet!
        if (options.onSheetCompleted) {
          const snap = buildCumulativeSnapshot();
          if (succeededSheets > 0) {
            options.onSheetCompleted({
              captions: snap.captions,
              visualOcrSegments: snap.visualOcrSegments,
              visualSceneLog: snap.visualSceneLog,
              lastScannedSec: snap.lastScannedSec,
              completedSheets: succeededSheets,
              totalSheets: contactSheets.length,
            });
          }
        }
      } catch (sheetErr) {
        const msg = sheetErr instanceof Error ? sheetErr.message : String(sheetErr);
        if (msg === 'PIPELINE_PAUSED_BY_USER') {
          throw sheetErr;
        }
        if (msg.includes('STAGE_POOL_EXHAUSTED') || msg.includes('GATEWAY_HTML_ERROR')) {
          lastExhaustedError = msg;
          // Stop immediately so completed sheets remain saved in MasterAnalysisCache for exact sheet-by-sheet Resume!
          throw sheetErr;
        }
        if (!lastExhaustedError) {
          lastExhaustedError = msg;
        }
        failedSheets++;
        options.onLog?.(
          `[Unified Vision] Skipped ${sheetLabel} after Vision OCR error (${msg.slice(0, 180)}).`,
          'warn'
        );
      }

      completedSheets++;
      const pctAfter = Math.min(
        98,
        Math.round((completedSheets / contactSheets.length) * 90) + 5
      );
      options.onProgress?.(
        pctAfter,
        `Unified Vision progress: ${completedSheets}/${contactSheets.length} sheets done`
      );

      // Apply smart cross-key pacing before pulling another sheet in this worker
      if (nextSheetIndex < contactSheets.length) {
        await applySmartInterBatchPacing({
          profile: 'vision_ocr',
          sameKeyCooldownSeconds: sameKeyCooldownSec,
          nextLabel: `Sheet ${Math.min(contactSheets.length, nextSheetIndex + 1)}/${contactSheets.length}`,
          progressPercent: pctAfter,
          onLog: options.onLog,
          onProgress: options.onProgress,
          shouldAbort: options.shouldAbort,
          signal: options.signal,
        });
      }
    }
  };

  await Promise.all(Array.from({ length: resolvedConcurrency }, () => runWorker()));

  if (succeededSheets === 0 && failedSheets > 0 && lastExhaustedError) {
    throw new Error(lastExhaustedError);
  }

  const finalSnap = buildCumulativeSnapshot();
  const stitched = finalSnap.captions;
  const visualOcrSegments = finalSnap.visualOcrSegments;
  const visualSceneLog = finalSnap.visualSceneLog;

  const providerList = Array.from(usedProviders);
  const providerUsed: VisionOcrExtractionResult['providerUsed'] =
    providerList.length === 0
      ? 'none'
      : providerList.length === 1
      ? providerList[0]
      : 'mixed';

  options.onProgress?.(
    100,
    succeededSheets === 0 && failedSheets > 0
      ? `Unified Vision failed on all ${failedSheets} sheet(s) — check API keys/quota.`
      : `Unified Vision complete: ${stitched.length} spatial caption(s) + scene log from ${succeededSheets}/${contactSheets.length} sheet(s).`
  );

  return {
    captions: stitched,
    visualOcrSegments,
    visualSceneLog,
    scannedFrames: frames.length,
    contactSheetsCount: contactSheets.length,
    succeededSheets,
    failedSheets,
    providerUsed,
    modelsUsed: Array.from(usedModels),
  };
}

/**
 * Streaming Producer-Consumer Unified 1-Pass Master Vision OCR:
 * Overlaps browser frame seeking + contact sheet stitching with Key-Aware Parallel Vision OCR
 * (1..2 workers bounded by distinct healthy Gemini Vision or Groq Vision keys). Sheet #1 starts scanning within ~0.5s
 * while subsequent frames decode in the background!
 */
export async function streamExtractOnScreenDialogueFromVideo(
  videoFile: File | Blob,
  frameOptions: ExtractKeyframesOptions = {},
  options: ExtractOnScreenDialogueOptions = {}
): Promise<VisionOcrExtractionResult> {
  const intervalSec = Math.max(0.5, Number(options.intervalSec) || DEFAULT_INTERVAL_SEC);
  const existingCaptions = Array.isArray(options.existingCaptions) ? options.existingCaptions : [];
  const existingSceneLogLines = (options.existingSceneLog || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const auto6PanelGrid = options.auto6PanelGrid ?? true;
  const gridCols = Math.max(1, Math.min(4, Math.round(options.gridCols ?? DEFAULT_GRID_COLS)));
  const gridRows = Math.max(1, Math.min(4, Math.round(options.gridRows ?? DEFAULT_GRID_ROWS)));
  const sameKeyCooldownSec = Math.max(0, Math.min(30, Math.round(options.interBatchDelaySeconds ?? 6)));
  const geminiModel: GeminiModelOption = options.geminiModel ?? GEMINI_VISION_OCR_MODELS[0];

  const geminiKeyCount = Array.from(
    new Set([
      ...(options.geminiApiKey?.trim() ? [options.geminiApiKey.trim()] : []),
      ...(options.geminiApiKeyPool || []).map((k) => k.trim()).filter(Boolean),
      ...loadGeminiKeysOrdered(),
    ])
  ).length;
  const groqKeyCount = Array.from(
    new Set([
      ...(options.groqApiKey?.trim() ? [options.groqApiKey.trim()] : []),
      ...(options.groqApiKeyPool || []).map((k) => k.trim()).filter(Boolean),
      ...loadGroqKeysOrdered(),
    ])
  ).length;
  if (geminiKeyCount === 0 && groqKeyCount === 0) {
    throw new Error(
      `STAGE_POOL_EXHAUSTED [Vision OCR (${GEMINI_VISION_OCR_MODELS.join(' -> ')} | Groq ${GROQ_VISION_OCR_MODELS[0]})]: Stage 2B Vision OCR အတွက် Gemini API Key (သို့မဟုတ် Groq API Key) ထည့်သွင်းထားခြင်း မရှိပါ။ API Keys ထဲတွင် Key ထည့်သွင်းပြီး Resume နှိပ်ပါ။`
    );
  }

  const targetConcurrency = Math.max(
    1,
    Math.min(3, Math.round(options.concurrency ?? getVisionConcurrencyCapacity()))
  );

  // Internal abort controller so if a worker hits fatal exhaustion/pause, the background frame producer stops immediately
  const internalAbortController = new AbortController();
  const externalSignal = options.signal ?? frameOptions.signal;
  const onExternalAbort = () => internalAbortController.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      internalAbortController.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const combinedSignal = internalAbortController.signal;

  const streamMetaRef: { current: StreamContactSheetsMeta | null } = { current: null };
  const sheetQueue: VisionContactSheet[] = [];
  const maxQueueSize = targetConcurrency + 2;
  let producerDone = false;
  let fatalError: unknown = null;
  let scannedFrames = 0;

  const sheetResults: VisualOcrCaption[][] = [];
  const sheetSceneBeats: Array<string | null> = [];
  const sheetSucceededFlags: boolean[] = [];
  const sheetEndSecs: number[] = [];

  const usedProviders = new Set<AiProviderId>();
  const usedModels = new Set<string>();
  let completedSheets = 0;
  let succeededSheets = 0;
  let failedSheets = 0;
  let lastExhaustedError: string | null = null;

  const notifyQueueWaiters: Array<() => void> = [];
  const notifySpaceWaiters: Array<() => void> = [];

  const wakeConsumers = () => {
    while (notifyQueueWaiters.length > 0) {
      const fn = notifyQueueWaiters.shift();
      fn?.();
    }
  };
  const wakeProducer = () => {
    while (notifySpaceWaiters.length > 0) {
      const fn = notifySpaceWaiters.shift();
      fn?.();
    }
  };

  const buildCumulativeSnapshot = () => {
    const mergedCaptions = stitchCrossSheetCaptions(
      [...existingCaptions, ...sheetResults.flat()],
      intervalSec
    );
    const mergedVisualOcrSegments = visualOcrCaptionsToSegments(mergedCaptions);
    const mergedSceneLog = [
      ...existingSceneLogLines,
      ...sheetSceneBeats.filter((line): line is string => Boolean(line && line.trim())),
    ].join('\n');
    let contiguousEndSec = 0;
    for (let idx = 0; idx < sheetSucceededFlags.length; idx++) {
      if (sheetSucceededFlags[idx]) {
        contiguousEndSec = sheetEndSecs[idx] ?? contiguousEndSec;
      } else {
        break;
      }
    }
    return {
      captions: mergedCaptions,
      visualOcrSegments: mergedVisualOcrSegments,
      visualSceneLog: mergedSceneLog,
      lastScannedSec: contiguousEndSec,
    };
  };

  const producerPromise = (async () => {
    try {
      const prodRes = await streamExtractVisionContactSheets(
        videoFile,
        {
          ...frameOptions,
          signal: combinedSignal,
        },
        {
          auto6PanelGrid,
          gridCols,
          gridRows,
          quality: DEFAULT_SHEET_QUALITY,
          signal: combinedSignal,
        },
        {
          onMeta: (meta) => {
            streamMetaRef.current = meta;
            for (let i = 0; i < meta.totalSheets; i++) {
              sheetResults[i] = [];
              sheetSceneBeats[i] = null;
              sheetSucceededFlags[i] = false;
              sheetEndSecs[i] = 0;
            }
            options.onLog?.(
              `[1-Pass Streaming Vision Turbo] Streaming ${meta.totalFrames} adaptive keyframes into ${meta.totalSheets} crisp ${meta.gridCols}×${meta.gridRows} ${meta.aspectMode} 4-Panel Contact Sheet(s) (${meta.cellWidth}×${meta.cellHeight}/cell, JPEG 0.85 · Gemini Keys=${geminiKeyCount} · Groq Fallback Keys=${groqKeyCount} · parallel=${Math.min(
                targetConcurrency,
                meta.totalSheets
              )}x${
                existingSceneLogLines.length > 0 || existingCaptions.length > 0
                  ? ` · Resuming from ${existingSceneLogLines.length} cached beat(s)`
                  : ''
              }).`,
              'info'
            );
          },
          onSheetReady: async (sheet) => {
            while (
              sheetQueue.length >= maxQueueSize &&
              !fatalError &&
              !combinedSignal.aborted &&
              !options.shouldAbort?.()
            ) {
              await new Promise<void>((resolve) => notifySpaceWaiters.push(resolve));
            }
            if (fatalError || combinedSignal.aborted || options.shouldAbort?.()) {
              return;
            }
            sheetEndSecs[sheet.sheetIndex] = sheet.endSec;
            sheetQueue.push(sheet);
            wakeConsumers();
          },
        }
      );
      scannedFrames = prodRes.scannedFrames;
    } catch (prodErr) {
      const msg = prodErr instanceof Error ? prodErr.message : String(prodErr);
      // Ignore abort caused by a consumer fatal error
      if (!fatalError && msg !== 'PIPELINE_PAUSED_BY_USER') {
        fatalError = prodErr;
      } else if (!fatalError && msg === 'PIPELINE_PAUSED_BY_USER') {
        fatalError = prodErr;
      }
    } finally {
      producerDone = true;
      wakeConsumers();
    }
  })();

  const runConsumerWorker = async () => {
    while (true) {
      if (fatalError) return;
      if (options.shouldAbort?.() || combinedSignal.aborted) {
        fatalError = new Error('PIPELINE_PAUSED_BY_USER');
        internalAbortController.abort();
        wakeProducer();
        wakeConsumers();
        return;
      }

      if (sheetQueue.length === 0) {
        if (producerDone) break;
        await new Promise<void>((resolve) => notifyQueueWaiters.push(resolve));
        continue;
      }

      const sheet = sheetQueue.shift();
      wakeProducer();
      if (!sheet) continue;

      const totalExpectedSheets = Math.max(
        sheet.sheetIndex + 1,
        streamMetaRef.current?.totalSheets ?? sheet.sheetIndex + 1
      );
      const sheetLabel = `Contact Sheet ${sheet.sheetIndex + 1}/${totalExpectedSheets} (${sheet.cells.length} frames · ${sheet.startSec.toFixed(
        1
      )}s–${sheet.endSec.toFixed(1)}s)`;
      const pct = Math.min(
        96,
        Math.max(5, Math.round((completedSheets / totalExpectedSheets) * 90) + 5)
      );

      options.onProgress?.(pct, `Scanning ${sheetLabel}...`);
      const promptText = buildContactSheetVisionPrompt(sheet, intervalSec);

      try {
        const res = await executeVisionOcrTask({
          imageDataUrl: sheet.dataUrl,
          promptText,
          intervalSec,
          minTimestampSec: sheet.startSec,
          maxTimestampSec: sheet.endSec,
          frameCount: sheet.cells.length,
          geminiModel,
          geminiApiKey: options.geminiApiKey,
          geminiApiKeyPool: options.geminiApiKeyPool,
          groqApiKey: options.groqApiKey,
          groqApiKeyPool: options.groqApiKeyPool,
          label: sheetLabel,
          progressPercent: pct,
          onLog: options.onLog,
          onProgress: options.onProgress,
          shouldAbort: () => Boolean(fatalError) || Boolean(options.shouldAbort?.()),
          signal: combinedSignal,
        });

        succeededSheets++;
        sheetSucceededFlags[sheet.sheetIndex] = true;
        sheetEndSecs[sheet.sheetIndex] = sheet.endSec;
        usedProviders.add(res.providerUsed);
        usedModels.add(res.modelUsed);

        const cleaned = sanitizeSheetCaptions(res.rawItems, sheet, intervalSec);
        sheetResults[sheet.sheetIndex] = cleaned;

        if (res.sceneBeat && res.sceneBeat.trim()) {
          const sheetEndSec = Number((sheet.endSec + intervalSec).toFixed(1));
          sheetSceneBeats[sheet.sheetIndex] = `[${sheet.startSec.toFixed(
            1
          )}s–${sheetEndSec}s] ${res.sceneBeat.trim()}`;
        }

        options.onLog?.(
          `[Unified Vision · ${res.providerUsed.toUpperCase()} · ${res.modelUsed}] ${sheetLabel} -> ${cleaned.length} spatial caption(s)${
            res.sceneBeat ? ' + 1 sceneBeat' : ''
          }.`,
          cleaned.length > 0 ? 'success' : 'info'
        );

        if (options.onSheetCompleted) {
          const snap = buildCumulativeSnapshot();
          if (succeededSheets > 0) {
            options.onSheetCompleted({
              captions: snap.captions,
              visualOcrSegments: snap.visualOcrSegments,
              visualSceneLog: snap.visualSceneLog,
              lastScannedSec: snap.lastScannedSec,
              completedSheets: succeededSheets,
              totalSheets: totalExpectedSheets,
            });
          }
        }
      } catch (sheetErr) {
        const msg = sheetErr instanceof Error ? sheetErr.message : String(sheetErr);
        if (
          msg === 'PIPELINE_PAUSED_BY_USER' ||
          msg.includes('STAGE_POOL_EXHAUSTED') ||
          msg.includes('GATEWAY_HTML_ERROR')
        ) {
          if (msg.includes('STAGE_POOL_EXHAUSTED') || msg.includes('GATEWAY_HTML_ERROR')) {
            lastExhaustedError = msg;
          }
          if (!fatalError) {
            fatalError = sheetErr;
          }
          internalAbortController.abort();
          wakeProducer();
          wakeConsumers();
          return;
        }
        if (!lastExhaustedError) {
          lastExhaustedError = msg;
        }
        failedSheets++;
        options.onLog?.(
          `[Unified Vision] Skipped ${sheetLabel} after Vision OCR error (${msg.slice(0, 180)}).`,
          'warn'
        );
      }

      completedSheets++;
      const pctAfter = Math.min(
        98,
        Math.round((completedSheets / totalExpectedSheets) * 90) + 5
      );
      options.onProgress?.(
        pctAfter,
        `Unified Vision progress: ${completedSheets}/${totalExpectedSheets} sheets done`
      );

      // Apply smart cross-key pacing only when 1 worker is active (parallel workers rely on per-token RPM guard & in-flight lock!)
      if (targetConcurrency === 1 && (!producerDone || sheetQueue.length > 0) && !fatalError) {
        await applySmartInterBatchPacing({
          profile: 'vision_ocr',
          sameKeyCooldownSeconds: sameKeyCooldownSec,
          nextLabel: `Sheet ${Math.min(totalExpectedSheets, completedSheets + 1)}/${totalExpectedSheets}`,
          progressPercent: pctAfter,
          onLog: options.onLog,
          onProgress: options.onProgress,
          shouldAbort: () => Boolean(fatalError) || Boolean(options.shouldAbort?.()),
          signal: combinedSignal,
        });
      }
    }
  };

  let onProducerAbortCleanup: (() => void) | undefined;
  const abortableProducerPromise = new Promise<void>((resolve, reject) => {
    if (combinedSignal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => resolve();
    combinedSignal.addEventListener('abort', onAbort, { once: true });
    onProducerAbortCleanup = () => combinedSignal.removeEventListener('abort', onAbort);
    producerPromise.then(resolve, reject);
  });

  try {
    await Promise.all([
      abortableProducerPromise,
      ...Array.from({ length: targetConcurrency }, () => runConsumerWorker()),
    ]);
  } finally {
    onProducerAbortCleanup?.();
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  if (fatalError) {
    throw fatalError;
  }

  const totalSheetsCount = streamMetaRef.current?.totalSheets ?? completedSheets;
  if (succeededSheets === 0 && failedSheets > 0 && lastExhaustedError) {
    throw new Error(lastExhaustedError);
  }

  const finalSnap = buildCumulativeSnapshot();
  const providerList = Array.from(usedProviders);
  const providerUsed: VisionOcrExtractionResult['providerUsed'] =
    providerList.length === 0
      ? existingCaptions.length > 0 || existingSceneLogLines.length > 0
        ? 'gemini'
        : 'none'
      : providerList.length === 1
      ? providerList[0]
      : 'mixed';

  return {
    captions: finalSnap.captions,
    visualOcrSegments: finalSnap.visualOcrSegments,
    visualSceneLog: finalSnap.visualSceneLog,
    scannedFrames,
    contactSheetsCount: totalSheetsCount,
    succeededSheets,
    failedSheets,
    providerUsed,
    modelsUsed: Array.from(usedModels),
  };
}
