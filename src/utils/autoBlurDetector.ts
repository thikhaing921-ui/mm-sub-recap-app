import { OverlayStyleConfig } from '../types/subtitle';
import { VisualOcrCaption } from './dialogueMergeEngine';

export interface AutoBlurDetectionResult {
  detected: boolean;
  source: 'ocr_coordinates' | 'canvas_edge_scan' | 'aspect_default';
  xPercent: number;
  yPercent: number;
  blurXPercent: number;
  blurYPercent: number;
  blurWidthPercent: number;
  blurHeightPercent: number;
  confidence: number;
  sampleCount: number;
  summaryMy: string;
  summaryEn: string;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * 1. Infers the optimal Burned-In Subtitle Blur Bounding Box directly from Stage 2B Vision OCR
 * spatial coordinates (`xPct`, `yPct`) and caption character lengths.
 *
 * Focuses on lower-third captions (`yPct >= 58`) which represent hardcoded primary dialogue bars,
 * while ignoring top/middle floating speech bubbles (`yPct < 58`).
 */
export function inferAutoBlurFromOcrCaptions(
  captions: VisualOcrCaption[],
  currentStyle: OverlayStyleConfig
): AutoBlurDetectionResult | null {
  if (!Array.isArray(captions) || captions.length === 0) {
    return null;
  }

  // Filter captions that have valid spatial coordinates in the lower subtitle zone (yPct >= 58)
  const lowerBandCaptions = captions.filter(
    (c) =>
      typeof c.yPct === 'number' &&
      Number.isFinite(c.yPct) &&
      c.yPct >= 58 &&
      c.yPct <= 96
  );

  if (lowerBandCaptions.length === 0) {
    return null;
  }

  const yValues = lowerBandCaptions.map((c) => c.yPct as number);
  const xValues = lowerBandCaptions
    .map((c) => (typeof c.xPct === 'number' && Number.isFinite(c.xPct) ? c.xPct : 50));

  const medianY = Math.round(clamp(median(yValues), 64, 93));
  const rawMedianX = median(xValues);
  // Snap near-center horizontal positions (42%..58%) cleanly to 50%
  const resolvedX = Math.abs(rawMedianX - 50) <= 8 ? 50 : Math.round(clamp(rawMedianX, 20, 80));

  // Estimate width from the 85th-percentile character count of lower-band captions
  const charLengths = lowerBandCaptions
    .map((c) => Array.from((c.text || '').trim()).length)
    .sort((a, b) => a - b);
  const p85Len =
    charLengths[Math.min(charLengths.length - 1, Math.floor(charLengths.length * 0.85))] || 12;
  const hasMultiLine = lowerBandCaptions.some((c) => (c.text || '').includes('\n') || Array.from(c.text || '').length > 22);

  // Typical CJK hardcoded subtitle spans ~4.2% width per character + 18% safety margin
  const estimatedWidth = Math.round(clamp(p85Len * 4.2 + 22, 68, 92));

  // Compute vertical spread around medianY to decide blur height
  const inBandY = yValues.filter((y) => Math.abs(y - medianY) <= 10);
  const minY = inBandY.length > 0 ? Math.min(...inBandY) : medianY;
  const maxY = inBandY.length > 0 ? Math.max(...inBandY) : medianY;
  const ySpread = Math.max(0, maxY - minY);

  const estimatedHeight = Math.round(
    clamp(hasMultiLine || ySpread >= 5 ? 13 : 10, 9, 18)
  );

  const nextY = clamp(medianY, 65, 92);
  const nextW = clamp(estimatedWidth, 64, 94);
  const nextH = clamp(
    estimatedHeight,
    Math.max(9, currentStyle.blurHeightPercent ? Math.min(10, currentStyle.blurHeightPercent) : 9),
    18
  );

  return {
    detected: true,
    source: 'ocr_coordinates',
    xPercent: resolvedX,
    yPercent: nextY,
    blurXPercent: resolvedX,
    blurYPercent: nextY,
    blurWidthPercent: nextW,
    blurHeightPercent: nextH,
    confidence: Math.min(0.98, 0.7 + lowerBandCaptions.length * 0.04),
    sampleCount: lowerBandCaptions.length,
    summaryMy: `AI Auto-Blur (OCR အချက်အလက် ${lowerBandCaptions.length} ခုမှ) — Y: ${nextY}%, အကျယ်: ${nextW}%, အမြင့်: ${nextH}% အလိုအလျောက် ချိန်ညှိပြီး`,
    summaryEn: `AI Auto-Blur (${lowerBandCaptions.length} OCR samples) — auto-aligned to Y: ${nextY}%, Width: ${nextW}%, Height: ${nextH}%`,
  };
}

/**
 * 2. Zero-Token Computer Vision Burned-In Subtitle Band Detector:
 * Samples 6 frames across the video file and measures horizontal high-contrast edge density
 * (typical of white/bright subtitle strokes against dark outlines) in the bottom 40% of the frame.
 */
export async function detectAutoBlurFromVideoFrames(
  videoFile: File,
  currentStyle: OverlayStyleConfig
): Promise<AutoBlurDetectionResult | null> {
  if (typeof document === 'undefined' || !videoFile) return null;
  const isVideo =
    videoFile.type.startsWith('video/') ||
    /\.(mp4|mkv|mov|webm|avi)$/i.test(videoFile.name);
  if (!isVideo) return null;

  const objectUrl = URL.createObjectURL(videoFile);
  const video = document.createElement('video');
  video.preload = 'auto';
  video.muted = true;
  video.playsInline = true;
  video.src = objectUrl;

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => reject(new Error('VIDEO_META_TIMEOUT')), 4500);
      video.onloadedmetadata = () => {
        window.clearTimeout(timeout);
        resolve();
      };
      video.onerror = () => {
        window.clearTimeout(timeout);
        reject(new Error('VIDEO_LOAD_ERROR'));
      };
    });

    const duration = Number(video.duration);
    const vw = video.videoWidth || 1280;
    const vh = video.videoHeight || 720;
    if (!Number.isFinite(duration) || duration <= 0.5 || vw <= 0 || vh <= 0) {
      return null;
    }

    const isPortrait = vh > vw * 1.15;
    const canvasW = isPortrait ? 240 : 360;
    const canvasH = Math.max(160, Math.round((canvasW * vh) / vw));

    const canvas = document.createElement('canvas');
    canvas.width = canvasW;
    canvas.height = canvasH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    // Sample 6 timestamps between 12% and 86% of the video
    const ratios = [0.14, 0.28, 0.42, 0.56, 0.7, 0.84];
    const rowScores = new Float32Array(canvasH);
    const rowLeftX: number[] = [];
    const rowRightX: number[] = [];

    const yStartRow = Math.floor(canvasH * 0.56);
    const yEndRow = Math.floor(canvasH * 0.94);
    const xMargin = Math.floor(canvasW * 0.08);

    let validSamples = 0;

    for (const r of ratios) {
      const targetTime = Math.max(0.2, Math.min(duration - 0.2, duration * r));
      const seekOk = await new Promise<boolean>((resolve) => {
        const timer = window.setTimeout(() => resolve(false), 1200);
        video.onseeked = () => {
          window.clearTimeout(timer);
          resolve(true);
        };
        try {
          video.currentTime = targetTime;
        } catch {
          window.clearTimeout(timer);
          resolve(false);
        }
      });

      if (!seekOk) continue;

      ctx.drawImage(video, 0, 0, canvasW, canvasH);
      const imgData = ctx.getImageData(0, 0, canvasW, canvasH).data;
      validSamples++;

      for (let y = yStartRow; y <= yEndRow; y++) {
        let edgeHits = 0;
        let minHitX = canvasW;
        let maxHitX = 0;

        for (let x = xMargin; x < canvasW - xMargin - 1; x++) {
          const idx = (y * canvasW + x) * 4;
          const idxNext = idx + 4;

          const lum1 =
            imgData[idx] * 0.299 + imgData[idx + 1] * 0.587 + imgData[idx + 2] * 0.114;
          const lum2 =
            imgData[idxNext] * 0.299 +
            imgData[idxNext + 1] * 0.587 +
            imgData[idxNext + 2] * 0.114;

          const diff = Math.abs(lum1 - lum2);
          const maxLum = Math.max(lum1, lum2);
          const minLum = Math.min(lum1, lum2);

          // High-contrast bright stroke next to dark outline (characteristic of burned-in subtitles)
          if (diff >= 58 && maxLum >= 165 && minLum <= 115) {
            edgeHits++;
            if (x < minHitX) minHitX = x;
            if (x > maxHitX) maxHitX = x;
          }
        }

        // Subtitle lines have concentrated horizontal stroke transitions centered near the middle
        if (edgeHits >= Math.max(6, Math.floor(canvasW * 0.035))) {
          rowScores[y] += edgeHits;
          if (maxHitX > minHitX) {
            rowLeftX.push((minHitX / canvasW) * 100);
            rowRightX.push((maxHitX / canvasW) * 100);
          }
        }
      }
    }

    if (validSamples === 0) return null;

    // Smooth row scores with a 5-row sliding window to locate the dominant subtitle band peak
    const windowRadius = Math.max(2, Math.round(canvasH * 0.025));
    let bestBandCenterY = -1;
    let bestBandScore = 0;

    for (let y = yStartRow + windowRadius; y <= yEndRow - windowRadius; y++) {
      let sum = 0;
      for (let dy = -windowRadius; dy <= windowRadius; dy++) {
        sum += rowScores[y + dy];
      }
      if (sum > bestBandScore) {
        bestBandScore = sum;
        bestBandCenterY = y;
      }
    }

    const minRequiredScore = validSamples * Math.max(14, canvasW * 0.06);
    if (bestBandCenterY < 0 || bestBandScore < minRequiredScore) {
      // Fallback to aspect-ratio smart default if video has no burned-in subtitles
      const fallbackY = isPortrait ? 78 : 86;
      const fallbackW = isPortrait ? 86 : 78;
      const fallbackH = isPortrait ? 11 : 10;
      return {
        detected: false,
        source: 'aspect_default',
        xPercent: 50,
        yPercent: fallbackY,
        blurXPercent: 50,
        blurYPercent: fallbackY,
        blurWidthPercent: fallbackW,
        blurHeightPercent: fallbackH,
        confidence: 0.5,
        sampleCount: validSamples,
        summaryMy: `ဗီဒီယိုအချိုး (${isPortrait ? '9:16 ဒေါင်လိုက်' : '16:9 အလျားလိုက်'}) အလိုက် စံ Blur နေရာ (Y: ${fallbackY}%, အကျယ်: ${fallbackW}%) အလိုအလျောက် ချိန်ညှိပြီး`,
        summaryEn: `Auto-configured standard ${isPortrait ? '9:16 Portrait' : '16:9 Landscape'} Blur Bar (Y: ${fallbackY}%, Width: ${fallbackW}%)`,
      };
    }

    // Measure vertical thickness of rows around bestBandCenterY exceeding 30% of peak row score
    const peakSingleRow = Math.max(
      1,
      ...Array.from(rowScores.slice(yStartRow, yEndRow + 1))
    );
    const activeThreshold = peakSingleRow * 0.28;
    let topRow = bestBandCenterY;
    let bottomRow = bestBandCenterY;
    const maxSearchRadius = Math.round(canvasH * 0.1);

    for (let y = bestBandCenterY; y >= Math.max(yStartRow, bestBandCenterY - maxSearchRadius); y--) {
      if (rowScores[y] >= activeThreshold) topRow = y;
    }
    for (let y = bestBandCenterY; y <= Math.min(yEndRow, bestBandCenterY + maxSearchRadius); y++) {
      if (rowScores[y] >= activeThreshold) bottomRow = y;
    }

    const detectedCenterYPct = Math.round(
      clamp(((topRow + bottomRow) / 2 / canvasH) * 100, 62, 92)
    );
    const rawBandHeightPct = ((bottomRow - topRow + 1) / canvasH) * 100;
    const detectedHeightPct = Math.round(clamp(rawBandHeightPct + 4.5, 9, 17));

    let detectedWidthPct = isPortrait ? 86 : 78;
    if (rowLeftX.length >= 2 && rowRightX.length >= 2) {
      const sortedLeft = [...rowLeftX].sort((a, b) => a - b);
      const sortedRight = [...rowRightX].sort((a, b) => a - b);
      const p15Left = sortedLeft[Math.floor(sortedLeft.length * 0.15)];
      const p85Right = sortedRight[Math.floor(sortedRight.length * 0.85)];
      const span = Math.max(50, p85Right - p15Left);
      detectedWidthPct = Math.round(clamp(span + 14, 68, 92));
    }

    return {
      detected: true,
      source: 'canvas_edge_scan',
      xPercent: 50,
      yPercent: detectedCenterYPct,
      blurXPercent: 50,
      blurYPercent: detectedCenterYPct,
      blurWidthPercent: detectedWidthPct,
      blurHeightPercent: Math.max(
        detectedHeightPct,
        currentStyle.blurHeightPercent ? Math.min(10, currentStyle.blurHeightPercent) : 9
      ),
      confidence: 0.85,
      sampleCount: validSamples,
      summaryMy: `AI Auto-Blur (ဗီဒီယိုဖရိမ် ${validSamples} ခုမှ မူရင်းစာတန်းနေရာ တွေ့ရှိသည်) — Y: ${detectedCenterYPct}%, အကျယ်: ${detectedWidthPct}%, အမြင့်: ${detectedHeightPct}%`,
      summaryEn: `AI Auto-Blur (detected burned-in subtitle band across ${validSamples} frames) — Y: ${detectedCenterYPct}%, Width: ${detectedWidthPct}%, Height: ${detectedHeightPct}%`,
    };
  } catch {
    return null;
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Applies an AutoBlurDetectionResult cleanly onto an OverlayStyleConfig,
 * enabling Fixed Bar blur so the detected hardcoded subtitle region is 100% covered.
 */
export function applyAutoBlurToOverlayStyle(
  currentStyle: OverlayStyleConfig,
  result: AutoBlurDetectionResult
): OverlayStyleConfig {
  return {
    ...currentStyle,
    xPercent: result.xPercent,
    yPercent: result.yPercent,
    blurXPercent: result.blurXPercent,
    blurYPercent: result.blurYPercent,
    blurWidthPercent: result.blurWidthPercent,
    blurHeightPercent: result.blurHeightPercent,
    blurBoxMode:
      currentStyle.blurBoxMode === 'independent' ? 'independent' : 'fixed_bar',
  };
}
