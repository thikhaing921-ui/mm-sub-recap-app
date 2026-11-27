import { SubtitleSegment } from '../types/subtitle';
import { computeNearOriginalCaptionPosition } from './visualCaptionLayout';

export interface VisualOcrCaption {
  start: number;
  end: number;
  text: string;
  /** Normalized 0-100 horizontal center of caption within the video frame */
  xPct?: number;
  /** Normalized 0-100 vertical center of caption within the video frame */
  yPct?: number;
  /** True once `computeNearOriginalCaptionPosition` has already positioned this caption near the original text */
  nearResolved?: boolean;
  speakerHint?: string;
  /** Optional visual speaker gender/type cue detected in the frame (e.g., "female speaker", "male speaker", "cat/animal") */
  sceneSpeakerHint?: string;
}

export interface DialogueMergeOptions {
  /** Time overlap tolerance in seconds on both sides of a visual caption (default: 0.8s) */
  overlapToleranceSec?: number;
  /** Normalized character-bigram similarity threshold above which visual text is treated as a duplicate of spoken audio (default: 0.55) */
  duplicateSimilarityThreshold?: number;
}

export interface DialogueMergeResult {
  mergedSegments: SubtitleSegment[];
  audioCount: number;
  keptVisualCount: number;
  discardedDuplicatesCount: number;
}

const DEFAULT_OVERLAP_TOLERANCE_SEC = 0.8;
const DEFAULT_DUPLICATE_THRESHOLD = 0.65;

/**
 * Strips speaker tags, Unicode punctuation, symbols, and whitespace, then lowercases.
 * Works identically for Chinese/CJK (no word spaces) and English/Latin text.
 */
export function normalizeForSimilarity(text: string): string {
  return (text || '')
    .normalize('NFKC')
    // Remove leading bracketed speaker hints such as "[Cat]", "【猫】", "(On-Screen)"
    .replace(/^(?:\[[^\]]{1,24}\]|【[^】]{1,24}】|\([^)]{1,24}\))\s*/g, '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, '');
}

/**
 * Language-agnostic Normalized Character Bigram Similarity (Dice coefficient over bigram multisets).
 * Accurately measures text similarity for both Chinese/CJK without spaces and English/Latin text.
 */
export function computeCharBigramSimilarity(textA: string, textB: string): number {
  const normA = normalizeForSimilarity(textA);
  const normB = normalizeForSimilarity(textB);

  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const charsA = Array.from(normA);
  const charsB = Array.from(normB);

  if (charsA.length === 1 || charsB.length === 1) {
    return normA.includes(normB) || normB.includes(normA) ? 1 : 0;
  }

  const bigramsA = new Map<string, number>();
  for (let i = 0; i < charsA.length - 1; i++) {
    const bg = charsA[i] + charsA[i + 1];
    bigramsA.set(bg, (bigramsA.get(bg) || 0) + 1);
  }

  let intersection = 0;
  for (let i = 0; i < charsB.length - 1; i++) {
    const bg = charsB[i] + charsB[i + 1];
    const count = bigramsA.get(bg) || 0;
    if (count > 0) {
      intersection++;
      bigramsA.set(bg, count - 1);
    }
  }

  const totalBigrams = (charsA.length - 1) + (charsB.length - 1);
  return totalBigrams > 0 ? (2 * intersection) / totalBigrams : 0;
}

/**
 * Computes exact Unicode code-point Levenshtein edit distance between two strings.
 */
export function computeLevenshteinDistance(textA: string, textB: string): number {
  const a = Array.from(textA || '');
  const b = Array.from(textB || '');
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

/**
 * Returns true ONLY if visual text is a genuine hardcoded mirror of an audio line:
 * - Exact normalized match, OR
 * - Normalized character-bigram similarity >= threshold (default 0.65), OR
 * - Substring containment where the shorter string covers >= 65% of the longer string
 *   (so a short 3–4 char pet/reaction bubble inside a longer human sentence is NEVER dropped!).
 */
function isVisualDuplicateOfAudioText(
  visualText: string,
  audioText: string,
  threshold: number
): boolean {
  const normV = normalizeForSimilarity(visualText);
  const normA = normalizeForSimilarity(audioText);
  if (!normV || !normA) return false;
  if (normV === normA) return true;

  const lenV = Array.from(normV).length;
  const lenA = Array.from(normA).length;
  const coverage = Math.min(lenV, lenA) / Math.max(lenV, lenA);

  if (coverage >= 0.65 && (normA.includes(normV) || normV.includes(normA))) {
    return true;
  }

  return computeCharBigramSimilarity(normV, normA) >= threshold;
}

function clampOptionalPct(value: unknown, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const num = Number(value);
  if (!Number.isFinite(num)) return undefined;
  return Number(Math.max(min, Math.min(max, num)).toFixed(1));
}

const VISUAL_MERGE_END_PAD_SEC = 0.5;
const VISUAL_MERGE_MIN_DUR_SEC = 0.5;
const MIN_VALID_OCR_DURATION_SEC = 1.3;
const OCR_MIN_GAP_SEC = 0.05;
const CJK_SCRIPT_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\u3040-\u30FF\uAC00-\uD7AF]/;

function isMeaningfulAudioSubstring(normVisual: string, normAudio: string): boolean {
  if (!normVisual || !normAudio) return false;
  const lenV = Array.from(normVisual).length;
  const lenA = Array.from(normAudio).length;
  if (lenV >= lenA) return false;
  const minFragmentLen = CJK_SCRIPT_RE.test(normVisual) ? 2 : 4;
  return lenV >= minFragmentLen && normAudio.includes(normVisual);
}

/**
 * Deduplicates / stitches adjacent or overlapping visual OCR captions that carry the same text,
 * scanning ALL recent entries (`cand.end >= curr.start - 0.6s`) so simultaneous alternating bubbles
 * stitch cleanly without creating duplicates, keeping exact appear time and 0.5s post-fade timing.
 */
function consolidateVisualCaptions(captions: VisualOcrCaption[]): VisualOcrCaption[] {
  const cleaned = captions
    .filter((c) => c && typeof c.text === 'string' && c.text.trim().length > 0)
    .map((c) => {
      const start = Number(Math.max(0, Number(c.start) || 0).toFixed(3));
      const rawEnd = Number(c.end);
      const end = Number(
        Math.max(
          start + VISUAL_MERGE_MIN_DUR_SEC,
          Number.isFinite(rawEnd) && rawEnd > start ? rawEnd : start + VISUAL_MERGE_END_PAD_SEC
        ).toFixed(3)
      );
      const xPct = clampOptionalPct(c.xPct, 2, 98);
      const yPct = clampOptionalPct(c.yPct, 4, 96);
      return {
        start,
        end,
        text: c.text.trim().replace(/\s+/g, ' '),
        ...(typeof xPct === 'number' && typeof yPct === 'number'
          ? { xPct, yPct, ...(c.nearResolved ? { nearResolved: true } : {}) }
          : {}),
        speakerHint: c.speakerHint?.trim() || undefined,
        sceneSpeakerHint: c.sceneSpeakerHint?.trim() || undefined,
      };
    })
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const stitched: VisualOcrCaption[] = [];
  for (const curr of cleaned) {
    const normCurr = normalizeForSimilarity(curr.text);
    let bestMatch: VisualOcrCaption | null = null;
    let bestScore = 0;

    for (let j = stitched.length - 1; j >= 0; j--) {
      const cand = stitched[j];
      if (cand.end < curr.start - 0.6) {
        continue;
      }
      const sim = computeCharBigramSimilarity(cand.text, curr.text);
      const normCand = normalizeForSimilarity(cand.text);
      const lenCand = Array.from(normCand).length;
      const lenCurr = Array.from(normCurr).length;
      const isSubstringMatch =
        Math.min(lenCand, lenCurr) >= 4 &&
        Math.min(lenCand, lenCurr) / Math.max(lenCand, lenCurr) >= 0.65 &&
        (normCand.includes(normCurr) || normCurr.includes(normCand));
      const isShortEditMatch =
        Math.min(lenCand, lenCurr) >= 2 &&
        Math.max(lenCand, lenCurr) <= 6 &&
        computeLevenshteinDistance(normCand, normCurr) <= 1;
      const effectiveScore = isSubstringMatch
        ? Math.max(sim, 0.85)
        : isShortEditMatch
        ? Math.max(sim, 0.84)
        : sim;

      if ((sim >= 0.8 || isSubstringMatch || isShortEditMatch) && effectiveScore > bestScore) {
        bestScore = effectiveScore;
        bestMatch = cand;
      }
    }

    if (bestMatch) {
      bestMatch.end = Number(Math.max(bestMatch.end, curr.end).toFixed(3));
      // Keep the richer / longer OCR reading if one frame was slightly clearer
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

    stitched.push({ ...curr });
  }

  return stitched;
}

/**
 * Content-Aware Overlapping Merge Engine for Simultaneous Human Speech + On-Screen Captions.
 *
 * - Compares every visual OCR caption against all spoken audio segments overlapping its
 *   `[start - 0.8s, end + 0.8s]` window using language-agnostic Normalized Character Bigram Similarity.
 * - If similarity >= 0.55 (or direct substring), discards the visual caption as a hardcoded
 *   mirror of the spoken human audio.
 * - If similarity < 0.55 — EVEN IF it 100% overlaps in time with a human speaking — KEEPS it
 *   as a distinct `source: 'visual_ocr'` segment (e.g., an animal/cat speech bubble or silent reaction).
 */
export function mergeAudioAndVisualDialogue(
  audioSegments: SubtitleSegment[],
  visualCaptions: VisualOcrCaption[],
  options: DialogueMergeOptions = {}
): DialogueMergeResult {
  const tolerance = options.overlapToleranceSec ?? DEFAULT_OVERLAP_TOLERANCE_SEC;
  const threshold = options.duplicateSimilarityThreshold ?? DEFAULT_DUPLICATE_THRESHOLD;

  const taggedAudio: SubtitleSegment[] = audioSegments.map((seg) => ({
    ...seg,
    source: seg.source ?? 'audio',
  }));

  const consolidatedVisuals = consolidateVisualCaptions(visualCaptions);

  const keptVisualSegments: SubtitleSegment[] = [];
  let discardedDuplicatesCount = 0;

  for (const vis of consolidatedVisuals) {
    const isBottomSubtitleZone = typeof vis.yPct === 'number' && vis.yPct >= 76;
    const zoneTolerance = isBottomSubtitleZone ? 1.2 : tolerance;
    const windowStart = Math.max(0, vis.start - zoneTolerance);
    const windowEnd = vis.end + zoneTolerance;

    const overlappingAudio = taggedAudio.filter(
      (a) => a.endTime >= windowStart && a.startTime <= windowEnd
    );

    let isDuplicate = false;
    const visDuration = vis.end - vis.start;
    const isCornerPosition =
      typeof vis.xPct === 'number' &&
      typeof vis.yPct === 'number' &&
      (vis.yPct <= 22 || ((vis.xPct <= 30 || vis.xPct >= 70) && vis.yPct < 76));
    const isPersistentCornerTitle =
      (visDuration >= 3.0 && isCornerPosition) || visDuration >= 4.5;

    if (isBottomSubtitleZone) {
      // Bottom Subtitle Zone (yPct >= 76): treat as burned-in subtitle mirror ONLY when an
      // overlapping audio segment within ±1.2s actually has matching/similar words (>= 0.30).
      // Never blindly delete distinct on-screen narration, signs, or Whisper-missed lines!
      if (overlappingAudio.length > 0) {
        const hasLooseTextMatch =
          overlappingAudio.some((audioSeg) =>
            isVisualDuplicateOfAudioText(vis.text, audioSeg.originalText, 0.30)
          ) ||
          (overlappingAudio.length > 1 &&
            isVisualDuplicateOfAudioText(
              vis.text,
              overlappingAudio.map((a) => a.originalText).join(' '),
              0.30
            ));

        if (hasLooseTextMatch) {
          isDuplicate = true;
        }
      }
    } else {
      // Floating On-Screen Zone (yPct === undefined || yPct < 76): strict dedup ONLY —
      // require tight timing overlap AND very high similarity (>= 0.88) before discarding.
      const tightStart = Math.max(0, vis.start - 0.15);
      const tightEnd = vis.end + 0.15;
      const tightOverlappingAudio = overlappingAudio.filter(
        (a) => a.endTime >= tightStart && a.startTime <= tightEnd
      );
      const strictThreshold = Math.max(0.88, threshold);

      for (const audioSeg of tightOverlappingAudio) {
        const normV = normalizeForSimilarity(vis.text);
        const normA = normalizeForSimilarity(audioSeg.originalText);
        if (
          normV &&
          normA &&
          (normV === normA || computeCharBigramSimilarity(normV, normA) >= strictThreshold)
        ) {
          isDuplicate = true;
          break;
        }
      }

      if (!isDuplicate && tightOverlappingAudio.length > 1) {
        const normV = normalizeForSimilarity(vis.text);
        const normCombined = normalizeForSimilarity(
          tightOverlappingAudio.map((a) => a.originalText).join(' ')
        );
        if (
          normV &&
          normCombined &&
          (normV === normCombined ||
            computeCharBigramSimilarity(normV, normCombined) >= strictThreshold)
        ) {
          isDuplicate = true;
        }
      }
    }

    // Substring Micro-Fragment Removal: discard brief OCR fragments (within ±1.0s) that are a direct
    // substring of an overlapping longer audio sentence, while preserving persistent corner titles.
    if (!isDuplicate && !isPersistentCornerTitle) {
      const normVis = normalizeForSimilarity(vis.text);
      const fragmentStart = Math.max(0, vis.start - 1.0);
      const fragmentEnd = vis.end + 1.0;
      const fragmentAudio = taggedAudio.filter(
        (a) => a.endTime >= fragmentStart && a.startTime <= fragmentEnd
      );
      if (
        normVis &&
        fragmentAudio.length > 0 &&
        (fragmentAudio.some((audioSeg) =>
          isMeaningfulAudioSubstring(normVis, normalizeForSimilarity(audioSeg.originalText))
        ) ||
          (fragmentAudio.length > 1 &&
            isMeaningfulAudioSubstring(
              normVis,
              normalizeForSimilarity(fragmentAudio.map((a) => a.originalText).join(' '))
            )))
      ) {
        isDuplicate = true;
      }
    }

    // Propagate clear visual speaker gender cues (e.g. "female speaker", "male speaker")
    // onto overlapping audio segments even if this visual caption is a hardcoded subtitle mirror
    const cleanSceneHint = vis.sceneSpeakerHint?.trim() || undefined;
    if (cleanSceneHint && /(female|woman|girl|male|man|boy|lady|mother|father|elder)/i.test(cleanSceneHint)) {
      const hintStart = Math.max(0, vis.start - 1.5);
      const hintEnd = vis.end + 1.5;
      for (const audioSeg of taggedAudio) {
        if (audioSeg.endTime >= hintStart && audioSeg.startTime <= hintEnd && !audioSeg.sceneSpeakerHint) {
          audioSeg.sceneSpeakerHint = cleanSceneHint;
        }
      }
    }

    if (isDuplicate) {
      discardedDuplicatesCount++;
      continue;
    }

    const cleanHint = vis.speakerHint?.trim();

    const validX = clampOptionalPct(vis.xPct, 2, 98);
    const validY = clampOptionalPct(vis.yPct, 4, 96);
    const placedPos =
      typeof validX === 'number' && typeof validY === 'number'
        ? vis.nearResolved
          ? { xPct: validX, yPct: validY, nearResolved: true as const }
          : computeNearOriginalCaptionPosition(validX, validY)
        : undefined;

    keptVisualSegments.push({
      id: 0, // assigned after chronological merge
      startTime: vis.start,
      endTime: vis.end,
      originalText: vis.text,
      burmeseText: '',
      source: 'visual_ocr',
      isVisualOcr: true,
      ...(placedPos ? { position: placedPos } : {}),
      speakerHint: cleanHint || undefined,
      sceneSpeakerHint: cleanSceneHint,
    });
  }

  // Ensure surviving valid floating OCR captions stay visible for at least 1.3s without overlapping
  // the subsequent visual caption, while leaving long persistent corner titles unchanged.
  for (let i = 0; i < keptVisualSegments.length; i++) {
    const curr = keptVisualSegments[i];
    if (curr.endTime - curr.startTime < MIN_VALID_OCR_DURATION_SEC) {
      const targetEnd = Number((curr.startTime + MIN_VALID_OCR_DURATION_SEC).toFixed(3));
      const nextVisual = keptVisualSegments.find(
        (cand, idx) => idx > i && cand.startTime > curr.startTime + OCR_MIN_GAP_SEC
      );
      const maxAllowedEnd = nextVisual
        ? Math.max(curr.endTime, Number((nextVisual.startTime - OCR_MIN_GAP_SEC).toFixed(3)))
        : targetEnd;
      curr.endTime = Number(Math.min(targetEnd, maxAllowedEnd).toFixed(3));
    }
  }

  const combined = [...taggedAudio, ...keptVisualSegments].sort((a, b) => {
    if (a.startTime !== b.startTime) return a.startTime - b.startTime;
    // Place spoken audio line first when starting at identical timestamp
    const rankA = a.source === 'visual_ocr' ? 1 : 0;
    const rankB = b.source === 'visual_ocr' ? 1 : 0;
    if (rankA !== rankB) return rankA - rankB;
    return a.endTime - b.endTime;
  });

  const mergedSegments: SubtitleSegment[] = combined.map((seg, idx) => ({
    ...seg,
    id: idx + 1,
  }));

  return {
    mergedSegments,
    audioCount: taggedAudio.length,
    keptVisualCount: keptVisualSegments.length,
    discardedDuplicatesCount,
  };
}
