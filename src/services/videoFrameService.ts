import {
  checkNativeMediaCapabilities,
  extractVisionFramesViaNativeFfmpeg,
} from './nativeMediaService';

export interface ExtractedVideoFrame {
  index: number;
  timestampSec: number;
  /** Optional JPEG/PNG data URL (only populated when ImageBitmap is unavailable) */
  dataUrl?: string;
  /** Lossless decoded frame bitmap (avoids double JPEG compression before contact sheet encoding) */
  bitmap?: ImageBitmap;
  width: number;
  height: number;
}

export interface KeyframeSamplingStats {
  sampledCount: number;
  keptCount: number;
  skippedStaticCount: number;
}

export interface ExtractKeyframesOptions {
  /** Uniform fallback sampling interval in seconds (used when adaptive intervals are omitted) */
  intervalSec?: number;
  /** Audio-guided adaptive interval during silent action / speech-bubble windows (default: 1.5s) */
  silentIntervalSec?: number;
  /** Audio-guided adaptive interval during active spoken dialogue windows (default: 2.0s) */
  dialogueIntervalSec?: number;
  /** Stage 1 Audio STT segments used to guide adaptive sampling (1.5s silent / 2.0s dialogue) */
  audioSegments?: Array<{ startTime: number; endTime: number }>;
  /** Incremental checkpoint resume: skip timestamps <= startAfterSec */
  startAfterSec?: number;
  /** Maximum output frame dimension (width for landscape, height for portrait; default: 640) */
  maxWidth?: number;
  /** Fallback image quality when ImageBitmap is unavailable (default: 0.88) */
  quality?: number;
  /** Optional stats callback fired upon completion */
  onStats?: (stats: KeyframeSamplingStats) => void;
  /** Progress callback (0..100) */
  onProgress?: (pct: number) => void;
  /** Optional AbortSignal to stop sampling immediately without memory leaks */
  signal?: AbortSignal;
}

export interface VisionContactSheetCell {
  panelNumber: number;
  timestampSec: number;
  timestampLabel: string;
  row: number;
  col: number;
}

export interface VisionContactSheet {
  sheetIndex: number;
  /** Stitched grid JPEG data URL (`data:image/jpeg;base64,...`) */
  dataUrl: string;
  width: number;
  height: number;
  gridCols: number;
  gridRows: number;
  cellWidth: number;
  cellHeight: number;
  headerHeight: number;
  aspectMode: 'portrait' | 'landscape' | 'square';
  startSec: number;
  endSec: number;
  cells: VisionContactSheetCell[];
}

export interface BuildContactSheetsOptions {
  /** Automatically pick optimal 6-panel grid by video orientation (3x2 landscape/square, 2x3 portrait) */
  auto6PanelGrid?: boolean;
  /** Explicit cell width override (when omitted, auto-sized by true video aspect ratio) */
  cellWidth?: number;
  /** Explicit cell height override (when omitted, auto-sized by true video aspect ratio) */
  cellHeight?: number;
  /** Dedicated dark header strip height drawn ABOVE each video cell (default: 26px) */
  headerHeight?: number;
  /** Single-pass JPEG output quality 0..1 (default: 0.88) */
  quality?: number;
  /** Optional AbortSignal to stop stitching cleanly */
  signal?: AbortSignal;
}

export function resolveUnified4PanelGrid(
  _aspectMode: 'portrait' | 'landscape' | 'square'
): { gridCols: number; gridRows: number } {
  // 4-panel 2x2 grid:
  // - Portrait (9:16): 2 cols × 2 rows @ 540×960/cell -> sharp vertical text & bubbles
  // - Landscape (16:9): 2 cols × 2 rows @ 960×540/cell -> sharp small signs & speech bubbles
  // - Square (1:1): 2 cols × 2 rows @ 640×640/cell
  return { gridCols: 2, gridRows: 2 };
}

/** @deprecated Alias kept for backward compatibility; returns crisp 2x2 4-panel grid. */
export const resolveUnified6PanelGrid = resolveUnified4PanelGrid;

const DEFAULT_INTERVAL_SEC = 1.25;
const DEFAULT_MAX_WIDTH = 640;
const DEFAULT_SHEET_QUALITY = 0.85;
const DEFAULT_HEADER_HEIGHT = 26;
const MAX_CONTACT_SHEET_B64_CHARS = 2_600_000; // safely below server MAX_SINGLE_FRAME_B64_CHARS (2,800,000)
const METADATA_TIMEOUT_MS = 15000;
const SEEK_TIMEOUT_MS = 6000;

function encodeCanvasToJpegUnderLimit(
  canvas: HTMLCanvasElement,
  preferredQuality: number
): string {
  const candidates = Array.from(
    new Set([
      Math.max(0.6, Math.min(0.95, preferredQuality)),
      0.8,
      0.74,
      0.66,
    ])
  );
  let dataUrl = '';
  for (const q of candidates) {
    dataUrl = canvas.toDataURL('image/jpeg', q);
    const b64Part = dataUrl.includes(',') ? dataUrl.split(',')[1] || '' : dataUrl;
    if (b64Part.length <= MAX_CONTACT_SHEET_B64_CHARS) {
      return dataUrl;
    }
  }
  return dataUrl;
}

async function seekVideoWithRetry(
  video: HTMLVideoElement,
  ts: number,
  signal?: AbortSignal
): Promise<boolean> {
  const firstOk = await seekVideoToTimestamp(video, ts, signal);
  if (firstOk && video.readyState >= 2) {
    return true;
  }
  checkAborted(signal);
  const retryTs = ts > 0.05 ? Number((ts - 0.03).toFixed(3)) : Number((ts + 0.03).toFixed(3));
  const retryOk = await seekVideoToTimestamp(video, retryTs, signal);
  return retryOk && video.readyState >= 2;
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('PIPELINE_PAUSED_BY_USER');
  }
}

export function formatContactSheetTimestamp(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const secStr = secs.toFixed(1).padStart(4, '0');
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${secStr}`;
  }
  return `${String(mins).padStart(2, '0')}:${secStr}`;
}

function loadImageFromDataUrl(dataUrl?: string): Promise<HTMLImageElement | null> {
  if (!dataUrl) return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

export function releaseExtractedVideoFrames(frames: ExtractedVideoFrame[]): void {
  for (const f of frames) {
    if (f.bitmap) {
      try {
        f.bitmap.close();
      } catch {
        // ignore already closed bitmaps
      }
      f.bitmap = undefined;
    }
  }
}

function resolveAspectAwareCellSize(
  rawW: number,
  rawH: number,
  explicitCellW?: number,
  explicitCellH?: number
): { cellW: number; cellH: number; aspectMode: 'portrait' | 'landscape' | 'square' } {
  const safeW = Math.max(1, rawW);
  const safeH = Math.max(1, rawH);
  const ratio = safeW / safeH;

  let aspectMode: 'portrait' | 'landscape' | 'square';
  let defaultW: number;
  let defaultH: number;

  if (ratio < 0.85) {
    // Portrait video (e.g. 9:16 TikTok / Douyin / Shorts): 540x960 per cell (crisp 4-panel 2x2)
    aspectMode = 'portrait';
    defaultW = 540;
    defaultH = Math.max(640, Math.min(960, Math.round(540 / ratio)));
    // Snap standard 9:16 cleanly to 540x960
    if (Math.abs(ratio - 9 / 16) < 0.04) {
      defaultW = 540;
      defaultH = 960;
    }
  } else if (ratio <= 1.15) {
    // Square / near-square video: 640x640 per cell
    aspectMode = 'square';
    defaultW = 640;
    defaultH = 640;
  } else {
    // Landscape video (e.g. 16:9): 960x540 per cell (crisp 4-panel 2x2)
    aspectMode = 'landscape';
    defaultW = 960;
    defaultH = Math.max(360, Math.min(720, Math.round(960 / ratio)));
    if (Math.abs(ratio - 16 / 9) < 0.04) {
      defaultW = 960;
      defaultH = 540;
    }
  }

  const cellW =
    typeof explicitCellW === 'number' && Number.isFinite(explicitCellW)
      ? Math.max(240, Math.min(1280, Math.round(explicitCellW)))
      : defaultW;
  const cellH =
    typeof explicitCellH === 'number' && Number.isFinite(explicitCellH)
      ? Math.max(200, Math.min(1280, Math.round(explicitCellH)))
      : defaultH;

  return { cellW, cellH, aspectMode };
}

function waitForVideoMetadata(video: HTMLVideoElement, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('PIPELINE_PAUSED_BY_USER'));
      return;
    }
    if (video.readyState >= 1 && Number.isFinite(video.duration)) {
      resolve();
      return;
    }

    let settled = false;
    const cleanup = () => {
      video.removeEventListener('loadedmetadata', onLoaded);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
      window.clearTimeout(timer);
    };

    const onLoaded = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Failed to load video metadata for Vision OCR frame sampling.'));
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('PIPELINE_PAUSED_BY_USER'));
    };

    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Timed out while loading video metadata for Vision OCR.'));
    }, METADATA_TIMEOUT_MS);

    video.addEventListener('loadedmetadata', onLoaded);
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function seekVideoToTimestamp(
  video: HTMLVideoElement,
  targetSec: number,
  signal?: AbortSignal
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('PIPELINE_PAUSED_BY_USER'));
      return;
    }

    let settled = false;
    const cleanup = () => {
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
      window.clearTimeout(timer);
    };

    const onSeeked = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(true);
    };

    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(false);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('PIPELINE_PAUSED_BY_USER'));
    };

    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      // Skip stalled seek gracefully instead of hanging the entire pipeline
      resolve(false);
    }, SEEK_TIMEOUT_MS);

    video.addEventListener('seeked', onSeeked);
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      // If currentTime is already almost identical, still wait briefly for decoded frame data
      if (Math.abs(video.currentTime - targetSec) < 0.01 && video.readyState >= 2) {
        settled = true;
        cleanup();
        resolve(true);
        return;
      }
      video.currentTime = targetSec;
    } catch {
      settled = true;
      cleanup();
      resolve(false);
    }
  });
}

/**
 * High-recall browser-side keyframe sampler for Stage 2B Vision OCR.
 *
 * Uses an offscreen `<video>` + `<canvas>` to seek every `intervalSec` (default 1.25s)
 * WITHOUT skipping static frames, ensuring small speech bubbles popping up on static
 * scenes are never missed. Always revokes object URLs and honors `AbortSignal`.
 */
export async function extractVideoKeyframes(
  videoFile: File | Blob,
  options: ExtractKeyframesOptions = {}
): Promise<ExtractedVideoFrame[]> {
  const intervalSec = Math.max(0.5, Number(options.intervalSec) || DEFAULT_INTERVAL_SEC);
  const maxWidth = Math.max(160, Math.min(1280, Math.round(options.maxWidth || DEFAULT_MAX_WIDTH)));
  const { onProgress, onStats, signal } = options;

  checkAborted(signal);

  const objectUrl = URL.createObjectURL(videoFile);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.src = objectUrl;

  try {
    await waitForVideoMetadata(video, signal);
    checkAborted(signal);

    const duration = video.duration;
    const rawW = video.videoWidth;
    const rawH = video.videoHeight;

    // Audio-only files or undecodable video streams return empty frame list cleanly
    if (!Number.isFinite(duration) || duration <= 0 || rawW <= 0 || rawH <= 0) {
      onStats?.({ sampledCount: 0, keptCount: 0, skippedStaticCount: 0 });
      return [];
    }

    // Preserve full sharpness on both landscape (width <= maxDim) and portrait (height <= maxDim) videos
    const longestSide = Math.max(rawW, rawH);
    const scale = longestSide > maxWidth ? maxWidth / longestSide : 1;
    const targetW = Math.max(2, Math.round(rawW * scale));
    const targetH = Math.max(2, Math.round(rawH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      throw new Error('Could not initialize 2D canvas context for Vision OCR frame sampling.');
    }

    // Build deterministic sample timestamps covering the whole video.
    // Supports Audio-Guided Adaptive Sampling (1.5s silent/action/bubble windows, 2.0s spoken dialogue windows)
    // and incremental Resume via `startAfterSec`.
    const timestamps: number[] = [];
    const safeEnd = Math.max(0, duration - 0.15);
    const startTs = Math.min(0.25, safeEnd);
    const useAdaptiveSampling =
      Boolean(options.audioSegments && options.audioSegments.length > 0) ||
      typeof options.silentIntervalSec === 'number' ||
      typeof options.dialogueIntervalSec === 'number';
    const silentStep = Math.max(0.5, Number(options.silentIntervalSec) || 1.5);
    const dialogueStep = Math.max(0.5, Number(options.dialogueIntervalSec) || 2.0);
    const audioSpans = Array.isArray(options.audioSegments)
      ? options.audioSegments
          .filter((s) => Number.isFinite(s.startTime) && Number.isFinite(s.endTime))
          .map((s) => ({ start: s.startTime - 0.15, end: s.endTime + 0.15 }))
      : [];
    const isInsideSpokenDialogue = (sec: number): boolean => {
      for (let k = 0; k < audioSpans.length; k++) {
        if (sec >= audioSpans[k].start && sec <= audioSpans[k].end) {
          return true;
        }
      }
      return false;
    };

    const resumeAfter =
      typeof options.startAfterSec === 'number' &&
      Number.isFinite(options.startAfterSec) &&
      options.startAfterSec > 0
        ? options.startAfterSec
        : 0;

    if (useAdaptiveSampling) {
      let ts = startTs;
      while (ts <= safeEnd) {
        if (resumeAfter <= 0 || ts > resumeAfter + 0.1) {
          timestamps.push(Number(ts.toFixed(3)));
        }
        const step = audioSpans.length > 0 && isInsideSpokenDialogue(ts)
          ? dialogueStep
          : silentStep;
        ts += step;
      }
    } else {
      for (let ts = startTs; ts <= safeEnd; ts += intervalSec) {
        if (resumeAfter <= 0 || ts > resumeAfter + 0.1) {
          timestamps.push(Number(ts.toFixed(3)));
        }
      }
    }

    if (timestamps.length === 0 && resumeAfter <= 0) {
      timestamps.push(0);
    }

    if (timestamps.length === 0 && resumeAfter > 0) {
      onStats?.({ sampledCount: 0, keptCount: 0, skippedStaticCount: 0 });
      onProgress?.(100);
      return [];
    }

    const supportsImageBitmap = typeof createImageBitmap === 'function';
    const useParallelDecoders = timestamps.length >= 24;
    const frames: ExtractedVideoFrame[] = [];

    if (!useParallelDecoders) {
      try {
        for (let i = 0; i < timestamps.length; i++) {
          checkAborted(signal);

          const ts = timestamps[i];
          const seekOk = await seekVideoWithRetry(video, ts, signal);
          checkAborted(signal);

          if (seekOk && video.readyState >= 2) {
            ctx.drawImage(video, 0, 0, targetW, targetH);
            let bitmap: ImageBitmap | undefined;
            let dataUrl: string | undefined;

            if (supportsImageBitmap) {
              try {
                bitmap = await createImageBitmap(canvas);
              } catch {
                bitmap = undefined;
              }
            }
            if (!bitmap) {
              dataUrl = canvas.toDataURL('image/png');
            }

            if (bitmap || dataUrl) {
              frames.push({
                index: frames.length,
                timestampSec: ts,
                ...(bitmap ? { bitmap } : {}),
                ...(dataUrl ? { dataUrl } : {}),
                width: targetW,
                height: targetH,
              });
            }
          }

          onProgress?.(Math.round(((i + 1) / timestamps.length) * 100));

          if (i % 5 === 4) {
            await new Promise((r) => window.setTimeout(r, 0));
          }
        }
      } catch (loopErr) {
        releaseExtractedVideoFrames(frames);
        throw loopErr;
      }
    } else {
      // 2x Parallel Offscreen Video Decoder Pool:
      // Each decoder seeks forward monotonically through its contiguous half for H.264 keyframe cache efficiency.
      const mid = Math.ceil(timestamps.length / 2);
      const firstHalf = timestamps.slice(0, mid);
      const secondHalf = timestamps.slice(mid);

      const video2 = document.createElement('video');
      video2.muted = true;
      video2.playsInline = true;
      video2.preload = 'auto';
      video2.crossOrigin = 'anonymous';
      video2.src = objectUrl;

      const canvas2 = document.createElement('canvas');
      canvas2.width = targetW;
      canvas2.height = targetH;
      const ctx2 = canvas2.getContext('2d', { alpha: false });

      let completedCount = 0;
      const halfResults: [ExtractedVideoFrame[], ExtractedVideoFrame[]] = [[], []];

      const runDecoderWorker = async (
        workerIdx: 0 | 1,
        vidEl: HTMLVideoElement,
        cvsEl: HTMLCanvasElement,
        cvsCtx: CanvasRenderingContext2D,
        tsSlice: number[]
      ) => {
        for (let i = 0; i < tsSlice.length; i++) {
          checkAborted(signal);
          const ts = tsSlice[i];
          const seekOk = await seekVideoWithRetry(vidEl, ts, signal);
          checkAborted(signal);

          if (seekOk && vidEl.readyState >= 2) {
            cvsCtx.drawImage(vidEl, 0, 0, targetW, targetH);
            let bitmap: ImageBitmap | undefined;
            let dataUrl: string | undefined;

            if (supportsImageBitmap) {
              try {
                bitmap = await createImageBitmap(cvsEl);
              } catch {
                bitmap = undefined;
              }
            }
            if (!bitmap) {
              dataUrl = cvsEl.toDataURL('image/png');
            }

            if (bitmap || dataUrl) {
              halfResults[workerIdx].push({
                index: 0,
                timestampSec: ts,
                ...(bitmap ? { bitmap } : {}),
                ...(dataUrl ? { dataUrl } : {}),
                width: targetW,
                height: targetH,
              });
            }
          }

          completedCount++;
          onProgress?.(Math.round((completedCount / timestamps.length) * 100));

          if (i % 5 === 4) {
            await new Promise((r) => window.setTimeout(r, 0));
          }
        }
      };

      try {
        await waitForVideoMetadata(video2, signal);
        if (!ctx2) {
          await runDecoderWorker(0, video, canvas, ctx, timestamps);
        } else {
          await Promise.all([
            runDecoderWorker(0, video, canvas, ctx, firstHalf),
            runDecoderWorker(1, video2, canvas2, ctx2, secondHalf),
          ]);
        }
        const merged = [...halfResults[0], ...halfResults[1]].sort(
          (a, b) => a.timestampSec - b.timestampSec
        );
        for (let idx = 0; idx < merged.length; idx++) {
          merged[idx].index = idx;
          frames.push(merged[idx]);
        }
      } catch (loopErr) {
        releaseExtractedVideoFrames(halfResults[0]);
        releaseExtractedVideoFrames(halfResults[1]);
        releaseExtractedVideoFrames(frames);
        throw loopErr;
      } finally {
        try {
          video2.pause();
          video2.removeAttribute('src');
          video2.load();
        } catch {
          // ignore
        }
      }
    }

    onStats?.({
      sampledCount: timestamps.length,
      keptCount: frames.length,
      skippedStaticCount: 0,
    });

    return frames;
  } finally {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // ignore teardown errors
    }
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Stitches up to `gridCols * gridRows` (default 2x2 = 4) consecutive sampled keyframes into an
 * aspect-ratio-aware, single-pass JPEG Contact Sheet (quality 0.88):
 * - Portrait video (9:16): 360x640 video cell -> zero black pillarbox bars!
 * - Landscape video (16:9): 640x360 video cell -> zero letterbox bars!
 * - Square video (1:1): 512x512 video cell
 * - Dedicated 26px dark header strip drawn ABOVE every cell (`#1 00:12.5`) so timestamps NEVER cover top-left video text!
 * - Draws directly from lossless `ImageBitmap` and encodes to JPEG ONCE at 0.88 quality, then frees bitmaps cleanly.
 */
export async function buildVisionContactSheets(
  frames: ExtractedVideoFrame[],
  gridCols = 2,
  gridRows = 2,
  options: BuildContactSheetsOptions = {}
): Promise<VisionContactSheet[]> {
  if (!Array.isArray(frames) || frames.length === 0) return [];

  const refFrame = frames[0];
  const { cellW, cellH, aspectMode } = resolveAspectAwareCellSize(
    refFrame.width,
    refFrame.height,
    options.cellWidth,
    options.cellHeight
  );
  const autoGrid = options.auto6PanelGrid ? resolveUnified6PanelGrid(aspectMode) : null;
  const cols = Math.max(1, Math.min(4, Math.round(autoGrid ? autoGrid.gridCols : gridCols)));
  const rows = Math.max(1, Math.min(4, Math.round(autoGrid ? autoGrid.gridRows : gridRows)));
  const cellsPerSheet = cols * rows;
  const headerH = Math.max(20, Math.min(40, Math.round(options.headerHeight ?? DEFAULT_HEADER_HEIGHT)));
  const quality = Math.max(0.6, Math.min(0.95, Number(options.quality) || DEFAULT_SHEET_QUALITY));
  const { signal } = options;
  const tileH = headerH + cellH;

  const sheets: VisionContactSheet[] = [];
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) {
    releaseExtractedVideoFrames(frames);
    throw new Error('Could not initialize 2D canvas context for Vision contact sheet builder.');
  }

  try {
    for (let offset = 0; offset < frames.length; offset += cellsPerSheet) {
      checkAborted(signal);

      const slice = frames.slice(offset, offset + cellsPerSheet);
      if (slice.length === 0) continue;

      const usedRows = Math.max(1, Math.min(rows, Math.ceil(slice.length / cols)));
      const sheetW = cols * cellW;
      const sheetH = usedRows * tileH;
      canvas.width = sheetW;
      canvas.height = sheetH;

      // Dark neutral canvas background
      ctx.fillStyle = '#090d16';
      ctx.fillRect(0, 0, sheetW, sheetH);

      // Decode any fallback dataUrl frames that didn't have ImageBitmap
      const decodedFallbackImages = await Promise.all(
        slice.map((f) => (f.bitmap ? Promise.resolve(null) : loadImageFromDataUrl(f.dataUrl)))
      );
      checkAborted(signal);

      const cells: VisionContactSheetCell[] = [];

      for (let i = 0; i < slice.length; i++) {
        const frame = slice[i];
        const row = Math.floor(i / cols);
        const col = i % cols;
        const cellX = col * cellW;
        const tileY = row * tileH;
        const videoY = tileY + headerH;
        const panelNumber = i + 1;
        const timestampLabel = formatContactSheetTimestamp(frame.timestampSec);

        // 1. Dedicated 26px dark header strip ABOVE the video image (never overlaps video captions!)
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(cellX, tileY, cellW, headerH);

        const badgeText = `#${panelNumber}  ${timestampLabel}`;
        ctx.font = 'bold 14px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.fillStyle = '#f8fafc';
        ctx.textBaseline = 'middle';
        ctx.fillText(badgeText, cellX + 10, tileY + headerH / 2 + 0.5);

        // Subtle divider line between header bar and video image
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cellX, videoY - 0.5);
        ctx.lineTo(cellX + cellW, videoY - 0.5);
        ctx.stroke();

        // 2. Draw video frame strictly inside (cellX, videoY, cellW, cellH) aspect-matched
        const srcDrawable = frame.bitmap ?? decodedFallbackImages[i];
        const srcW = frame.bitmap
          ? frame.bitmap.width
          : decodedFallbackImages[i]?.naturalWidth ?? 0;
        const srcH = frame.bitmap
          ? frame.bitmap.height
          : decodedFallbackImages[i]?.naturalHeight ?? 0;

        if (srcDrawable && srcW > 0 && srcH > 0) {
          const scale = Math.min(cellW / srcW, cellH / srcH);
          const drawW = Math.round(srcW * scale);
          const drawH = Math.round(srcH * scale);
          const drawX = cellX + Math.floor((cellW - drawW) / 2);
          const drawY = videoY + Math.floor((cellH - drawH) / 2);
          ctx.drawImage(srcDrawable, drawX, drawY, drawW, drawH);
        }

        // Crisp 1px panel border separating adjacent tiles
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.48)';
        ctx.lineWidth = 1;
        ctx.strokeRect(cellX + 0.5, tileY + 0.5, cellW - 1, tileH - 1);

        cells.push({
          panelNumber,
          timestampSec: frame.timestampSec,
          timestampLabel,
          row,
          col,
        });
      }

      // Single-pass high-clarity JPEG encoding (capped under server MAX_SINGLE_FRAME_B64_CHARS)
      const dataUrl = encodeCanvasToJpegUnderLimit(canvas, quality);
      if (dataUrl.startsWith('data:image/jpeg;base64,')) {
        sheets.push({
          sheetIndex: sheets.length,
          dataUrl,
          width: sheetW,
          height: sheetH,
          gridCols: cols,
          gridRows: usedRows,
          cellWidth: cellW,
          cellHeight: cellH,
          headerHeight: headerH,
          aspectMode,
          startSec: slice[0].timestampSec,
          endSec: slice[slice.length - 1].timestampSec,
          cells,
        });
      }

      // Free processed slice bitmaps immediately to keep memory low on long videos
      releaseExtractedVideoFrames(slice);
    }
  } finally {
    releaseExtractedVideoFrames(frames);
  }

  return sheets;
}

export interface StreamContactSheetsMeta {
  totalFrames: number;
  totalSheets: number;
  gridCols: number;
  gridRows: number;
  cellWidth: number;
  cellHeight: number;
  headerHeight: number;
  aspectMode: 'portrait' | 'landscape' | 'square';
  quality: number;
}

/**
 * Streaming Zero-Copy 6-Panel Contact Sheet Producer:
 * Decodes frames in 6-frame batches directly onto the Contact Sheet canvas (no intermediate ImageBitmap)
 * and emits each finished `VisionContactSheet` immediately via `onSheetReady` so Vision OCR workers
 * begin scanning Sheet #1 within ~0.5s while the browser decodes subsequent sheets in the background.
 */
export async function streamExtractVisionContactSheets(
  videoFile: File | Blob,
  frameOptions: ExtractKeyframesOptions = {},
  sheetOptions: BuildContactSheetsOptions & {
    gridCols?: number;
    gridRows?: number;
  } = {},
  callbacks: {
    onMeta?: (meta: StreamContactSheetsMeta) => void;
    onSheetReady: (sheet: VisionContactSheet, meta: StreamContactSheetsMeta) => Promise<void> | void;
  }
): Promise<{
  scannedFrames: number;
  producedSheets: number;
  meta: StreamContactSheetsMeta | null;
}> {
  const intervalSec = Math.max(0.5, Number(frameOptions.intervalSec) || DEFAULT_INTERVAL_SEC);
  const signal = frameOptions.signal ?? sheetOptions.signal;
  checkAborted(signal);

  const tryNativeFfmpegFallback = async (): Promise<{
    scannedFrames: number;
    producedSheets: number;
    meta: StreamContactSheetsMeta | null;
  } | null> => {
    if (!(videoFile instanceof File)) return null;
    try {
      const caps = await checkNativeMediaCapabilities();
      if (!caps.available || !caps.hasNativeFfmpeg) return null;

      const nativeFrames = await extractVisionFramesViaNativeFfmpeg(videoFile, {
        intervalSec:
          frameOptions.silentIntervalSec ||
          frameOptions.dialogueIntervalSec ||
          intervalSec,
        startAfterSec: frameOptions.startAfterSec,
        maxWidth: 960,
        signal,
        onProgress: frameOptions.onProgress,
      });
      checkAborted(signal);
      if (nativeFrames.length === 0) return null;

      const extractedFrames: ExtractedVideoFrame[] = nativeFrames.map((f, idx) => ({
        index: idx,
        timestampSec: f.timestampSec,
        dataUrl: f.dataUrl,
        width: f.width,
        height: f.height,
      }));

      const autoGrid =
        (sheetOptions.auto6PanelGrid ?? true)
          ? resolveUnified4PanelGrid(
              extractedFrames[0].width / Math.max(1, extractedFrames[0].height) < 0.85
                ? 'portrait'
                : extractedFrames[0].width / Math.max(1, extractedFrames[0].height) <= 1.15
                ? 'square'
                : 'landscape'
            )
          : null;
      const gCols = Math.max(
        1,
        Math.min(4, Math.round(autoGrid ? autoGrid.gridCols : sheetOptions.gridCols ?? 2))
      );
      const gRows = Math.max(
        1,
        Math.min(4, Math.round(autoGrid ? autoGrid.gridRows : sheetOptions.gridRows ?? 2))
      );

      const sheets = await buildVisionContactSheets(extractedFrames, gCols, gRows, {
        auto6PanelGrid: sheetOptions.auto6PanelGrid ?? true,
        cellWidth: sheetOptions.cellWidth,
        cellHeight: sheetOptions.cellHeight,
        headerHeight: sheetOptions.headerHeight,
        quality: Number(sheetOptions.quality) || DEFAULT_SHEET_QUALITY,
        signal,
      });
      if (sheets.length === 0) return null;

      const first = sheets[0];
      const meta: StreamContactSheetsMeta = {
        totalFrames: extractedFrames.length,
        totalSheets: sheets.length,
        gridCols: first.gridCols,
        gridRows: first.gridRows,
        cellWidth: first.cellWidth,
        cellHeight: first.cellHeight,
        headerHeight: first.headerHeight,
        aspectMode: first.aspectMode,
        quality: Number(sheetOptions.quality) || DEFAULT_SHEET_QUALITY,
      };
      callbacks.onMeta?.(meta);
      for (const sheet of sheets) {
        checkAborted(signal);
        await callbacks.onSheetReady(sheet, meta);
      }
      frameOptions.onStats?.({
        sampledCount: extractedFrames.length,
        keptCount: extractedFrames.length,
        skippedStaticCount: 0,
      });
      return {
        scannedFrames: extractedFrames.length,
        producedSheets: sheets.length,
        meta,
      };
    } catch (ffErr) {
      if (ffErr instanceof Error && ffErr.message === 'PIPELINE_PAUSED_BY_USER') {
        throw ffErr;
      }
      return null;
    }
  };

  const objectUrl = URL.createObjectURL(videoFile);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.src = objectUrl;

  let browserScannedFrames = 0;
  let browserProducedSheets = 0;
  let browserMeta: StreamContactSheetsMeta | null = null;
  let browserError: unknown = null;

  try {
    await waitForVideoMetadata(video, signal);
    checkAborted(signal);

    const duration = video.duration;
    const rawW = video.videoWidth;
    const rawH = video.videoHeight;

    if (!Number.isFinite(duration) || duration <= 0 || rawW <= 0 || rawH <= 0) {
      frameOptions.onStats?.({ sampledCount: 0, keptCount: 0, skippedStaticCount: 0 });
      return { scannedFrames: 0, producedSheets: 0, meta: null };
    }

    const timestamps: number[] = [];
    const safeEnd = Math.max(0, duration - 0.15);
    const startTs = Math.min(0.25, safeEnd);
    const useAdaptiveSampling =
      Boolean(frameOptions.audioSegments && frameOptions.audioSegments.length > 0) ||
      typeof frameOptions.silentIntervalSec === 'number' ||
      typeof frameOptions.dialogueIntervalSec === 'number';
    const silentStep = Math.max(0.5, Number(frameOptions.silentIntervalSec) || 1.5);
    const dialogueStep = Math.max(0.5, Number(frameOptions.dialogueIntervalSec) || 2.0);
    const audioSpans = Array.isArray(frameOptions.audioSegments)
      ? frameOptions.audioSegments
          .filter((s) => Number.isFinite(s.startTime) && Number.isFinite(s.endTime))
          .map((s) => ({ start: s.startTime - 0.15, end: s.endTime + 0.15 }))
      : [];
    const isInsideSpokenDialogue = (sec: number): boolean => {
      for (let k = 0; k < audioSpans.length; k++) {
        if (sec >= audioSpans[k].start && sec <= audioSpans[k].end) return true;
      }
      return false;
    };

    const resumeAfter =
      typeof frameOptions.startAfterSec === 'number' &&
      Number.isFinite(frameOptions.startAfterSec) &&
      frameOptions.startAfterSec > 0
        ? frameOptions.startAfterSec
        : 0;

    if (useAdaptiveSampling) {
      let ts = startTs;
      while (ts <= safeEnd) {
        if (resumeAfter <= 0 || ts > resumeAfter + 0.1) {
          timestamps.push(Number(ts.toFixed(3)));
        }
        const step =
          audioSpans.length > 0 && isInsideSpokenDialogue(ts)
            ? dialogueStep
            : silentStep;
        ts += step;
      }
    } else {
      for (let ts = startTs; ts <= safeEnd; ts += intervalSec) {
        if (resumeAfter <= 0 || ts > resumeAfter + 0.1) {
          timestamps.push(Number(ts.toFixed(3)));
        }
      }
    }

    if (timestamps.length === 0 && resumeAfter <= 0) {
      timestamps.push(0);
    }

    if (timestamps.length === 0) {
      frameOptions.onStats?.({ sampledCount: 0, keptCount: 0, skippedStaticCount: 0 });
      frameOptions.onProgress?.(100);
      return { scannedFrames: 0, producedSheets: 0, meta: null };
    }

    const { cellW, cellH, aspectMode } = resolveAspectAwareCellSize(
      rawW,
      rawH,
      sheetOptions.cellWidth,
      sheetOptions.cellHeight
    );
    const autoGrid =
      (sheetOptions.auto6PanelGrid ?? true) ? resolveUnified6PanelGrid(aspectMode) : null;
    const cols = Math.max(
      1,
      Math.min(4, Math.round(autoGrid ? autoGrid.gridCols : sheetOptions.gridCols ?? 3))
    );
    const rows = Math.max(
      1,
      Math.min(4, Math.round(autoGrid ? autoGrid.gridRows : sheetOptions.gridRows ?? 2))
    );
    const cellsPerSheet = cols * rows;
    const headerH = Math.max(
      20,
      Math.min(40, Math.round(sheetOptions.headerHeight ?? DEFAULT_HEADER_HEIGHT))
    );
    const quality = Math.max(
      0.6,
      Math.min(0.95, Number(sheetOptions.quality) || DEFAULT_SHEET_QUALITY)
    );
    const tileH = headerH + cellH;
    const totalSheets = Math.ceil(timestamps.length / cellsPerSheet);

    const meta: StreamContactSheetsMeta = {
      totalFrames: timestamps.length,
      totalSheets,
      gridCols: cols,
      gridRows: rows,
      cellWidth: cellW,
      cellHeight: cellH,
      headerHeight: headerH,
      aspectMode,
      quality,
    };
    callbacks.onMeta?.(meta);

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      throw new Error('Could not initialize 2D canvas context for streaming Vision contact sheet builder.');
    }

    let scannedFrames = 0;
    let producedSheets = 0;

    for (let sheetIdx = 0; sheetIdx < totalSheets; sheetIdx++) {
      checkAborted(signal);
      const tsSlice = timestamps.slice(
        sheetIdx * cellsPerSheet,
        (sheetIdx + 1) * cellsPerSheet
      );
      if (tsSlice.length === 0) continue;

      const usedRows = Math.max(1, Math.min(rows, Math.ceil(tsSlice.length / cols)));
      const sheetW = cols * cellW;
      const sheetH = usedRows * tileH;
      if (canvas.width !== sheetW || canvas.height !== sheetH) {
        canvas.width = sheetW;
        canvas.height = sheetH;
      }

      ctx.fillStyle = '#090d16';
      ctx.fillRect(0, 0, sheetW, sheetH);

      const cells: VisionContactSheetCell[] = [];

      for (let i = 0; i < tsSlice.length; i++) {
        checkAborted(signal);
        const ts = tsSlice[i];
        const seekOk = await seekVideoWithRetry(video, ts, signal);
        checkAborted(signal);

        if (seekOk && video.readyState >= 2) {
          const panelIdx = cells.length;
          const row = Math.floor(panelIdx / cols);
          const col = panelIdx % cols;
          const cellX = col * cellW;
          const tileY = row * tileH;
          const videoY = tileY + headerH;
          const panelNumber = panelIdx + 1;
          const timestampLabel = formatContactSheetTimestamp(ts);

          ctx.fillStyle = '#0f172a';
          ctx.fillRect(cellX, tileY, cellW, headerH);

          const badgeText = `#${panelNumber}  ${timestampLabel}`;
          ctx.font = 'bold 14px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
          ctx.fillStyle = '#f8fafc';
          ctx.textBaseline = 'middle';
          ctx.fillText(badgeText, cellX + 10, tileY + headerH / 2 + 0.5);

          ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(cellX, videoY - 0.5);
          ctx.lineTo(cellX + cellW, videoY - 0.5);
          ctx.stroke();

          const scale = Math.min(cellW / rawW, cellH / rawH);
          const drawW = Math.round(rawW * scale);
          const drawH = Math.round(rawH * scale);
          const drawX = cellX + Math.floor((cellW - drawW) / 2);
          const drawY = videoY + Math.floor((cellH - drawH) / 2);
          ctx.drawImage(video, drawX, drawY, drawW, drawH);
          scannedFrames++;

          ctx.strokeStyle = 'rgba(148, 163, 184, 0.48)';
          ctx.lineWidth = 1;
          ctx.strokeRect(cellX + 0.5, tileY + 0.5, cellW - 1, tileH - 1);

          cells.push({
            panelNumber,
            timestampSec: ts,
            timestampLabel,
            row,
            col,
          });
        }

        frameOptions.onProgress?.(
          Math.round(((sheetIdx * cellsPerSheet + i + 1) / timestamps.length) * 100)
        );
      }

      if (cells.length === 0) {
        continue;
      }

      const actualUsedRows = Math.max(1, Math.min(rows, Math.ceil(cells.length / cols)));
      const dataUrl = encodeCanvasToJpegUnderLimit(canvas, quality);
      if (dataUrl.startsWith('data:image/jpeg;base64,')) {
        const sheet: VisionContactSheet = {
          sheetIndex: sheetIdx,
          dataUrl,
          width: sheetW,
          height: sheetH,
          gridCols: cols,
          gridRows: actualUsedRows,
          cellWidth: cellW,
          cellHeight: cellH,
          headerHeight: headerH,
          aspectMode,
          startSec: cells[0].timestampSec,
          endSec: cells[cells.length - 1].timestampSec,
          cells,
        };
        producedSheets++;
        await callbacks.onSheetReady(sheet, meta);
      }

      // Yield briefly to keep UI responsive between sheets
      await new Promise((r) => window.setTimeout(r, 0));
    }

    frameOptions.onStats?.({
      sampledCount: timestamps.length,
      keptCount: scannedFrames,
      skippedStaticCount: 0,
    });

    browserScannedFrames = scannedFrames;
    browserProducedSheets = producedSheets;
    browserMeta = meta;
  } catch (err) {
    if (err instanceof Error && err.message === 'PIPELINE_PAUSED_BY_USER') {
      throw err;
    }
    browserError = err;
  } finally {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // ignore teardown errors
    }
    URL.revokeObjectURL(objectUrl);
  }

  if (browserProducedSheets > 0) {
    return {
      scannedFrames: browserScannedFrames,
      producedSheets: browserProducedSheets,
      meta: browserMeta,
    };
  }

  const nativeResult = await tryNativeFfmpegFallback();
  if (nativeResult && nativeResult.producedSheets > 0) {
    return nativeResult;
  }

  if (browserError) {
    throw browserError;
  }

  return {
    scannedFrames: browserScannedFrames,
    producedSheets: browserProducedSheets,
    meta: browserMeta,
  };
}
