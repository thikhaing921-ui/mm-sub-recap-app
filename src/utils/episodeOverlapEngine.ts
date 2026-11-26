import type {
  EpisodeContinuityMemory,
  EpisodePartItem,
} from '../types/episode';
import type { RecapSegment } from '../types/recap';
import type { SubtitleSegment } from '../types/subtitle';

export const AUTO_PART_MODE_THRESHOLD_SEC = 600; // Auto-enable for every video > 10 minutes
export const DEFAULT_EPISODE_PART_DURATION_SEC = 600; // 10 minutes per episode part
export const DEFAULT_EPISODE_OVERLAP_SEC = 30; // 30-second safety zone overlap

export function createEmptyContinuityMemory(): EpisodeContinuityMemory {
  return {
    characterNames: [],
    rollingStorySummary: '',
    lastEndingBeats: [],
    lastPartEndingSubtitles: [],
    lastCutSec: 0,
  };
}

/**
 * Generates deterministic 10-minute (or 5m/15m) Episode Part schedules with a 30-second
 * safety overlap on every non-final part so no sentence or scene is chopped in half.
 * Absorbs tiny trailing remainders (< 90s) into the preceding part.
 */
export function buildEpisodePartSchedule(
  totalDurationSec: number,
  partDurationSec = DEFAULT_EPISODE_PART_DURATION_SEC,
  overlapSec = DEFAULT_EPISODE_OVERLAP_SEC
): EpisodePartItem[] {
  const safeTotal = Math.max(60, Math.round(totalDurationSec));
  const safePartDur = Math.max(180, Math.min(1200, Math.round(partDurationSec)));
  const safeOverlap = Math.max(10, Math.min(60, Math.round(overlapSec)));

  const rawWindows: Array<{ nominalStart: number; nominalEnd: number }> = [];
  let cursor = 0;
  while (cursor < safeTotal) {
    const nextEnd = Math.min(safeTotal, cursor + safePartDur);
    rawWindows.push({ nominalStart: cursor, nominalEnd: nextEnd });
    cursor = nextEnd;
  }

  // Merge tiny trailing remainder (< 90s) into previous part so we never create a stub episode
  if (rawWindows.length > 1) {
    const last = rawWindows[rawWindows.length - 1];
    if (last.nominalEnd - last.nominalStart < 90) {
      rawWindows[rawWindows.length - 2].nominalEnd = last.nominalEnd;
      rawWindows.pop();
    }
  }

  return rawWindows.map((win, idx) => {
    const isFinal = idx === rawWindows.length - 1;
    const sliceStartSec = win.nominalStart;
    const sliceEndSec = isFinal
      ? safeTotal
      : Math.min(safeTotal, win.nominalEnd + safeOverlap);

    return {
      partNumber: idx + 1,
      nominalStartSec: win.nominalStart,
      nominalEndSec: win.nominalEnd,
      sliceStartSec,
      sliceEndSec,
      status: 'pending',
      stageProgressPct: 0,
      stageMessage: '',
      subtitleCount: 0,
      recapSegmentCount: 0,
    };
  });
}

function endsWithSentencePunctuation(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return false;
  return /[။.?!。？！…"'”’\])]$/.test(trimmed);
}

/**
 * Finds the cleanest natural sentence boundary inside the 30-second safety zone
 * around `nominalEndSec` so Part N never cuts a character mid-sentence and Part N+1
 * starts seamlessly right after that exact boundary (`actualCutSec`).
 */
export function computeCleanPartBoundaryCutSec(params: {
  localSegments: SubtitleSegment[];
  actualSliceStartSec: number;
  nominalEndSec: number;
  overlapSec: number;
  isFinalPart: boolean;
  totalDurationSec: number;
}): number {
  const {
    localSegments,
    actualSliceStartSec,
    nominalEndSec,
    overlapSec,
    isFinalPart,
    totalDurationSec,
  } = params;

  if (isFinalPart) {
    return Number(totalDurationSec.toFixed(2));
  }

  const spoken = localSegments
    .filter((s) => s.source !== 'visual_ocr' && !s.isVisualOcr)
    .map((s) => ({
      globalStart: actualSliceStartSec + s.startTime,
      globalEnd: actualSliceStartSec + s.endTime,
      text: s.perfectBurmeseText || s.burmeseText || s.originalText || '',
    }))
    .sort((a, b) => a.globalStart - b.globalStart);

  if (spoken.length === 0) {
    return Number(Math.min(totalDurationSec, nominalEndSec).toFixed(2));
  }

  const maxAllowedCut = Math.min(totalDurationSec, nominalEndSec + Math.max(8, overlapSec - 2));
  const minAllowedCut = Math.max(actualSliceStartSec + 60, nominalEndSec - 6);

  // Never cut inside a segment straddling nominalEndSec: start search at or after its end
  let straddleFloor = minAllowedCut;
  for (const seg of spoken) {
    if (seg.globalStart < nominalEndSec && seg.globalEnd > nominalEndSec) {
      straddleFloor = Math.max(straddleFloor, seg.globalEnd);
      break;
    }
  }

  let bestCut = Math.min(maxAllowedCut, Math.max(nominalEndSec, straddleFloor));
  let bestScore = -Infinity;

  for (let i = 0; i < spoken.length; i++) {
    const seg = spoken[i];
    if (seg.globalEnd < straddleFloor - 0.05 || seg.globalEnd > maxAllowedCut) {
      continue;
    }
    const nextSeg = spoken[i + 1];
    const gapAfter = nextSeg ? Math.max(0, nextSeg.globalStart - seg.globalEnd) : 2.0;
    const distFromNominal = Math.abs(seg.globalEnd - nominalEndSec);
    const hasPunct = endsWithSentencePunctuation(seg.text);

    // Reward natural pause + sentence end; gently prefer proximity to nominal 10:00 mark
    const score =
      (gapAfter >= 0.45 ? 45 : gapAfter >= 0.2 ? 22 : 0) +
      Math.min(20, gapAfter * 12) +
      (hasPunct ? 18 : 0) -
      distFromNominal * 1.1;

    if (score > bestScore) {
      bestScore = score;
      bestCut = seg.globalEnd + Math.min(0.15, gapAfter * 0.35);
    }
  }

  return Number(Math.max(minAllowedCut, Math.min(maxAllowedCut, bestCut)).toFixed(2));
}

function normalizeForBoundaryDedup(text: string): string {
  return (text || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

function isNearDuplicateLine(a: string, b: string): boolean {
  const na = normalizeForBoundaryDedup(a);
  const nb = normalizeForBoundaryDedup(b);
  if (!na || !nb || na.length < 4 || nb.length < 4) return false;
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) {
    const ratio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
    return ratio >= 0.65;
  }
  return false;
}

/**
 * Applies 30-second Safety Zone Smart De-Duplication to Part N's subtitles:
 * - Removes leading lines already covered before `prevCutSec` (or fuzzy-matching Part N-1's tail).
 * - Removes trailing lines starting after `partCutSec` (for non-final parts).
 * Returns clean local-timeline subtitles ready for SRT export & Recap Script generation.
 */
export function filterAndDeduplicatePartSubtitles(params: {
  localSegments: SubtitleSegment[];
  actualSliceStartSec: number;
  prevCutSec: number;
  partCutSec: number;
  isFirstPart: boolean;
  isFinalPart: boolean;
  prevEndingTexts: string[];
}): SubtitleSegment[] {
  const {
    localSegments,
    actualSliceStartSec,
    prevCutSec,
    partCutSec,
    isFirstPart,
    isFinalPart,
    prevEndingTexts,
  } = params;

  const activeLocalStartSec = isFirstPart
    ? 0
    : Math.max(0, prevCutSec - actualSliceStartSec);
  const activeLocalEndSec = Math.max(
    activeLocalStartSec + 5,
    partCutSec - actualSliceStartSec
  );

  const kept: SubtitleSegment[] = [];

  for (const seg of localSegments) {
    const segMid = (seg.startTime + seg.endTime) / 2;

    // 1. Strip leading overlap belonging to previous part
    if (!isFirstPart) {
      if (seg.endTime <= activeLocalStartSec + 0.15) continue;
      if (segMid < activeLocalStartSec - 0.1) continue;

      // Fuzzy de-dup within 4.5s after boundary against Part N-1's last few lines
      if (seg.startTime <= activeLocalStartSec + 4.5 && prevEndingTexts.length > 0) {
        const segCombinedText = [
          seg.originalText,
          seg.burmeseText,
          seg.perfectBurmeseText,
        ]
          .filter(Boolean)
          .join(' ');
        if (
          prevEndingTexts.some(
            (prevText) =>
              isNearDuplicateLine(seg.originalText || '', prevText) ||
              isNearDuplicateLine(seg.perfectBurmeseText || seg.burmeseText || '', prevText) ||
              isNearDuplicateLine(segCombinedText, prevText)
          )
        ) {
          continue;
        }
      }
    }

    // 2. Strip trailing overlap reserved for Part N+1
    if (!isFinalPart) {
      if (seg.startTime >= activeLocalEndSec - 0.08) continue;
      if (segMid > activeLocalEndSec + 0.25) continue;
    }

    const clampedStart = Number(
      Math.max(0, !isFirstPart ? Math.max(seg.startTime, activeLocalStartSec) : seg.startTime).toFixed(3)
    );
    const clampedEnd = Number(
      Math.max(
        clampedStart + 0.25,
        !isFinalPart ? Math.min(seg.endTime, activeLocalEndSec) : seg.endTime
      ).toFixed(3)
    );

    kept.push({
      ...seg,
      startTime: clampedStart,
      endTime: clampedEnd,
    });
  }

  return kept.map((seg, idx) => ({
    ...seg,
    id: idx + 1,
  }));
}

/**
 * Strips any Recap narration beat whose source scene falls outside Part N's deduplicated
 * active window `[activeLocalStartSec, activeLocalEndSec]`, preventing repeated footage across parts.
 */
export function filterAndDeduplicatePartRecapBeats(params: {
  recapSegments: RecapSegment[];
  actualSliceStartSec: number;
  prevCutSec: number;
  partCutSec: number;
  isFirstPart: boolean;
  isFinalPart: boolean;
}): RecapSegment[] {
  const {
    recapSegments,
    actualSliceStartSec,
    prevCutSec,
    partCutSec,
    isFirstPart,
    isFinalPart,
  } = params;

  const activeLocalStartSec = isFirstPart
    ? 0
    : Math.max(0, prevCutSec - actualSliceStartSec);
  const activeLocalEndSec = Math.max(
    activeLocalStartSec + 5,
    partCutSec - actualSliceStartSec
  );

  const filtered = recapSegments.filter((seg) => {
    const mid = (seg.sourceStart + seg.sourceEnd) / 2;
    if (!isFirstPart && mid < activeLocalStartSec - 0.5) return false;
    if (!isFinalPart && mid > activeLocalEndSec + 0.5) return false;
    return true;
  });

  const safeList = filtered.length > 0 ? filtered : recapSegments;
  return safeList.map((seg, idx) => ({
    ...seg,
    id: idx + 1,
    sourceStart: Number(
      Math.max(
        0,
        !isFirstPart ? Math.max(seg.sourceStart, activeLocalStartSec) : seg.sourceStart
      ).toFixed(2)
    ),
    sourceEnd: Number(
      Math.max(
        (!isFirstPart ? Math.max(seg.sourceStart, activeLocalStartSec) : seg.sourceStart) + 0.5,
        !isFinalPart ? Math.min(seg.sourceEnd, activeLocalEndSec) : seg.sourceEnd
      ).toFixed(2)
    ),
  }));
}

/**
 * Updates rolling Part-to-Part Story Continuity Memory after Part N finishes:
 * - Accumulates unique character names (up to 35).
 * - Stores last 3 ending recap beats + last 4 ending subtitles for overlap de-dup & narrative handoff.
 * - Appends a concise Part N digest into `rollingStorySummary` (capped to ~950 chars).
 */
export function updateRollingContinuityMemory(
  prev: EpisodeContinuityMemory,
  params: {
    partNumber: number;
    newCharacterNames: string[];
    partRecapSegments: RecapSegment[];
    partSubtitles: SubtitleSegment[];
    actualCutSec: number;
  }
): EpisodeContinuityMemory {
  const {
    partNumber,
    newCharacterNames,
    partRecapSegments,
    partSubtitles,
    actualCutSec,
  } = params;

  const charSet = new Set<string>(prev.characterNames || []);
  for (const name of newCharacterNames) {
    const cleaned = String(name || '').trim();
    if (cleaned.length >= 2 && charSet.size < 35) {
      charSet.add(cleaned);
    }
  }

  const lastEndingBeats = partRecapSegments
    .slice(-3)
    .map((s) => s.text.trim())
    .filter(Boolean);

  const lastPartEndingSubtitles = partSubtitles
    .filter((s) => s.source !== 'visual_ocr' && !s.isVisualOcr)
    .slice(-4)
    .map((s) => (s.perfectBurmeseText || s.burmeseText || s.originalText || '').trim())
    .filter(Boolean);

  // Build compact 1-line Part digest from key beats (first, middle, last)
  const digestPieces: string[] = [];
  if (partRecapSegments.length > 0) {
    const picks = new Set<number>([
      0,
      Math.floor(partRecapSegments.length / 2),
      partRecapSegments.length - 1,
    ]);
    for (const i of picks) {
      const txt = partRecapSegments[i]?.text?.trim();
      if (txt) digestPieces.push(txt.slice(0, 90));
    }
  }
  const partDigest =
    digestPieces.length > 0
      ? `Part ${partNumber}: ${digestPieces.join(' ')}`
      : '';

  const prevLines = (prev.rollingStorySummary || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith(`Part ${partNumber}:`));
  if (partDigest) prevLines.push(partDigest);

  // Keep rolling summary compact (newest parts prioritized, capped at ~950 chars)
  let rollingStorySummary = prevLines.join('\n');
  while (rollingStorySummary.length > 950 && prevLines.length > 1) {
    prevLines.shift();
    rollingStorySummary = prevLines.join('\n');
  }

  return {
    characterNames: Array.from(charSet),
    rollingStorySummary,
    lastEndingBeats,
    lastPartEndingSubtitles,
    lastCutSec: actualCutSec,
  };
}

export function formatEpisodeTimecode(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
