import { SubtitleSegment } from '../types/subtitle';

export const VISUAL_CAPTION_DEFAULT_X_PCT = 50;
export const VISUAL_CAPTION_DEFAULT_Y_PCT = 22;

export const VISUAL_CAPTION_MIN_X_PCT = 8;
export const VISUAL_CAPTION_MAX_X_PCT = 92;

// Strictly above the bottom audio subtitle zone (typically 76%–92%) for zero collision
export const VISUAL_CAPTION_MIN_Y_PCT = 6;
export const VISUAL_CAPTION_MAX_Y_PCT = 75;

export const VISUAL_CAPTION_FONT_SCALE = 0.86;
export const VISUAL_CAPTION_MAX_WIDTH_RATIO = 0.68;

const VISUAL_CAPTION_STACK_THRESHOLD_Y = 10;
const VISUAL_CAPTION_STACK_OFFSET_Y = 11;

export interface ResolvedVisualCaptionPosition {
  xPct: number;
  yPct: number;
}

/**
 * Computes the translated floating caption placement right NEXT TO (below or above)
 * the detected original on-screen text center `(origX, origY)` so the translation
 * appears right beside the original text without obscuring it and without colliding
 * with bottom audio subtitles.
 */
export function computeNearOriginalCaptionPosition(
  origX: number,
  origY: number
): { xPct: number; yPct: number; nearResolved: true } {
  const safeX = Number(clamp(origX, VISUAL_CAPTION_MIN_X_PCT, VISUAL_CAPTION_MAX_X_PCT).toFixed(1));
  const preferredY = origY <= 60 ? origY + 7 : origY - 8;
  const safeY = Number(
    clamp(preferredY, VISUAL_CAPTION_MIN_Y_PCT, VISUAL_CAPTION_MAX_Y_PCT).toFixed(1)
  );
  return {
    xPct: safeX,
    yPct: safeY,
    nearResolved: true,
  };
}

/**
 * Returns true if the segment originated from on-screen Visual OCR rather than spoken audio.
 */
export function isVisualOcrSegment(
  seg: Pick<SubtitleSegment, 'source' | 'isVisualOcr'> | null | undefined
): boolean {
  if (!seg) return false;
  return seg.source === 'visual_ocr' || Boolean(seg.isVisualOcr);
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function getBaseClampedPosition(seg: SubtitleSegment): ResolvedVisualCaptionPosition {
  const rawX =
    seg.position && typeof seg.position.xPct === 'number' && Number.isFinite(seg.position.xPct)
      ? seg.position.xPct
      : VISUAL_CAPTION_DEFAULT_X_PCT;
  const rawY =
    seg.position && typeof seg.position.yPct === 'number' && Number.isFinite(seg.position.yPct)
      ? seg.position.yPct
      : VISUAL_CAPTION_DEFAULT_Y_PCT;

  return {
    xPct: Math.round(clamp(rawX, VISUAL_CAPTION_MIN_X_PCT, VISUAL_CAPTION_MAX_X_PCT)),
    yPct: Math.round(clamp(rawY, VISUAL_CAPTION_MIN_Y_PCT, VISUAL_CAPTION_MAX_Y_PCT)),
  };
}

/**
 * Resolves the safe, clamped spatial coordinate (`xPct` in [16, 84], `yPct` in [10, 72])
 * for a `visual_ocr` caption segment, with deterministic vertical de-confliction
 * when multiple `visual_ocr` captions are active at the same timestamp.
 *
 * Shared 1:1 across Live Video Preview, True Fullscreen, Browser Canvas Render,
 * Custom `.ass` Export, and Native FFmpeg Hardsub Render.
 */
export function resolveVisualCaptionPosition(
  seg: SubtitleSegment,
  activeVisualSegments: SubtitleSegment[] = []
): ResolvedVisualCaptionPosition {
  const base = getBaseClampedPosition(seg);

  // Deduplicate and sort active visual captions deterministically so every frame / export matches
  const uniqueActive: SubtitleSegment[] = [];
  const seenIds = new Set<number>();
  for (const candidate of activeVisualSegments) {
    if (!candidate || seenIds.has(candidate.id)) continue;
    seenIds.add(candidate.id);
    uniqueActive.push(candidate);
  }
  if (!seenIds.has(seg.id)) {
    uniqueActive.push(seg);
  }

  if (uniqueActive.length <= 1) {
    return base;
  }

  uniqueActive.sort((a, b) => {
    if (a.startTime !== b.startTime) return a.startTime - b.startTime;
    return a.id - b.id;
  });

  const placedPositions: ResolvedVisualCaptionPosition[] = [];

  for (const current of uniqueActive) {
    const currentBase = getBaseClampedPosition(current);
    let chosenY = currentBase.yPct;

    const collides = (candidateY: number): boolean =>
      placedPositions.some(
        (placed) =>
          Math.abs(placed.xPct - currentBase.xPct) < 28 &&
          Math.abs(placed.yPct - candidateY) < VISUAL_CAPTION_STACK_THRESHOLD_Y
      );

    if (collides(chosenY)) {
      // Try gentle ±11% vertical offsets within [10, 72] and pick the closest free slot
      const preferDownFirst = currentBase.yPct <= 54;
      let resolvedFreeY: number | null = null;

      for (let step = 1; step <= 5; step++) {
        const delta = step * VISUAL_CAPTION_STACK_OFFSET_Y;
        const firstTry = preferDownFirst ? currentBase.yPct + delta : currentBase.yPct - delta;
        const secondTry = preferDownFirst ? currentBase.yPct - delta : currentBase.yPct + delta;

        const firstClamped = Math.round(
          clamp(firstTry, VISUAL_CAPTION_MIN_Y_PCT, VISUAL_CAPTION_MAX_Y_PCT)
        );
        if (!collides(firstClamped)) {
          resolvedFreeY = firstClamped;
          break;
        }

        const secondClamped = Math.round(
          clamp(secondTry, VISUAL_CAPTION_MIN_Y_PCT, VISUAL_CAPTION_MAX_Y_PCT)
        );
        if (!collides(secondClamped)) {
          resolvedFreeY = secondClamped;
          break;
        }
      }

      if (resolvedFreeY !== null) {
        chosenY = resolvedFreeY;
      } else {
        // Fallback: gently step by +11% or -11% inside safe range
        const fallbackY = preferDownFirst
          ? currentBase.yPct + VISUAL_CAPTION_STACK_OFFSET_Y
          : currentBase.yPct - VISUAL_CAPTION_STACK_OFFSET_Y;
        chosenY = Math.round(clamp(fallbackY, VISUAL_CAPTION_MIN_Y_PCT, VISUAL_CAPTION_MAX_Y_PCT));
      }
    }

    const resolved: ResolvedVisualCaptionPosition = {
      xPct: currentBase.xPct,
      yPct: chosenY,
    };

    if (current.id === seg.id) {
      return resolved;
    }

    placedPositions.push(resolved);
  }

  return base;
}

/**
 * Returns all `visual_ocr` segments that overlap `targetSeg` in time (used by static `.ass`
 * script generators so overlapping floating captions de-conflict identically to live playback).
 */
export function findOverlappingVisualSegments(
  allVisualSegments: SubtitleSegment[],
  targetSeg: SubtitleSegment
): SubtitleSegment[] {
  const minOverlapSec = 0.05;
  return allVisualSegments.filter((candidate) => {
    if (candidate.id === targetSeg.id) return true;
    const overlapStart = Math.max(candidate.startTime, targetSeg.startTime);
    const overlapEnd = Math.min(candidate.endTime, targetSeg.endTime);
    return overlapEnd - overlapStart >= minOverlapSec;
  });
}
