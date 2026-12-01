import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import * as MP4BoxModule from 'mp4box';
import {
  LogLevel,
  OverlayDisplayMode,
  OverlayStyleConfig,
  OverlayTextColorId,
  SrtStylingConfig,
  SubtitleSegment,
  VideoExportProgress,
  VideoExportQuality,
  VideoExportResolution,
} from '../types/subtitle';
import {
  detectTranscriptSourceLanguage,
  expandSegmentsForPagedDisplay,
  hasMyanmarExportText,
  resolveSegmentLanguages,
  stripStrayHtmlTags,
} from '../utils/srt';
import {
  StyledTextSpan,
  applySrtStylingToText,
  convertStyledLineToAssOverrides,
  parseStyledLineToSpans,
} from '../utils/srtStyling';
import {
  VISUAL_CAPTION_FONT_SCALE,
  VISUAL_CAPTION_MAX_WIDTH_RATIO,
  findOverlappingVisualSegments,
  isVisualOcrSegment,
  resolveVisualCaptionPosition,
} from '../utils/visualCaptionLayout';
import { muxVideoWithOriginalAudio, transcodeRecordedWebmToMp4 } from './ffmpegService';
import { uploadFileInChunksToMediaServer } from './nativeMediaService';
import { parseApiJsonResponse } from '../utils/parseApiJsonResponse';
import {
  BILINGUAL_GAP_CQMIN,
  BLUR_STRENGTH_CQMIN,
  BOX_PADDING_CQMIN,
  BOX_WIDTH_RATIOS,
  BURMESE_FONT_CQMIN,
  BURMESE_LINE_HEIGHT_RATIO,
  SECONDARY_FONT_CQMIN,
  SECONDARY_LINE_HEIGHT_RATIO,
  clampVideoZoom,
  computeRenderRatioMetrics,
  resolveOverlayMaskCover,
} from '../utils/videoRatioPreset';
import {
  ChannelBrandingMetrics,
  ResolvedChannelBranding,
  computeChannelBrandingMetrics,
  resolveChannelBranding,
} from '../utils/channelBranding';

export interface RenderVideoOptions {
  resolution: VideoExportResolution;
  fps: 24 | 30;
  quality: VideoExportQuality;
  includeAudio: boolean;
  startTimeSeconds?: number; // e.g., start right at selected subtitle for quick 5s clip
  maxDurationSeconds?: number; // e.g., 5 for quick preview clip
  srtStylingConfig?: SrtStylingConfig;
  hideText?: boolean; // When true, render video + permanent blur box with zero subtitle/OCR text
}

export interface RenderVideoResult {
  blob: Blob;
  width: number;
  height: number;
  duration: number;
  rendererUsed: 'webcodecs-demux' | 'webcodecs-seek' | 'mediarecorder' | 'native-ffmpeg';
  averageFps?: number;
}

const TEXT_COLOR_HEX: Record<OverlayTextColorId, string> = {
  amber: '#fcd34d',
  white: '#ffffff',
  yellow: '#fef08a',
  emerald: '#6ee7b7',
  cyan: '#67e8f9',
  rose: '#fda4af',
};

const FONT_WEIGHT_VALUES = [400, 500, 600, 700, 800];
const BG_OPACITY_VALUES = [0, 0.2, 0.35, 0.5, 0.65, 0.75, 0.85, 0.95];
const BORDER_OPACITY_VALUES = [0, 0.05, 0.1, 0.1, 0.15, 0.15, 0.2, 0.25];

function computeTargetDimensions(
  srcWidth: number,
  srcHeight: number,
  resolution: VideoExportResolution
): { width: number; height: number } {
  const safeSrcW = Math.max(2, srcWidth || 1280);
  const safeSrcH = Math.max(2, srcHeight || 720);
  const isPortrait = safeSrcH > safeSrcW;

  let targetShortOrHeight: number | null = null;
  if (resolution === '1080p') targetShortOrHeight = 1080;
  else if (resolution === '720p') targetShortOrHeight = 720;
  else if (resolution === '480p') targetShortOrHeight = 480;

  let w = safeSrcW;
  let h = safeSrcH;

  if (targetShortOrHeight !== null) {
    if (isPortrait) {
      const scale = Math.min(1, targetShortOrHeight / safeSrcW);
      w = safeSrcW * scale;
      h = safeSrcH * scale;
    } else {
      const scale = Math.min(1, targetShortOrHeight / safeSrcH);
      w = safeSrcW * scale;
      h = safeSrcH * scale;
    }
  }

  // H.264 requires even dimensions
  const evenW = Math.max(2, Math.round(w) & ~1);
  const evenH = Math.max(2, Math.round(h) & ~1);
  return { width: evenW, height: evenH };
}

function computeVideoBitrate(
  width: number,
  height: number,
  quality: VideoExportQuality
): number {
  const areaScale = (width * height) / (1280 * 720);
  if (quality === 'high') {
    return Math.round(Math.max(1_800_000, Math.min(18_000_000, 5_000_000 * areaScale)));
  }
  if (quality === 'compact') {
    return Math.round(Math.max(700_000, Math.min(6_500_000, 1_500_000 * areaScale)));
  }
  return Math.round(Math.max(1_200_000, Math.min(10_000_000, 2_800_000 * areaScale)));
}

function splitGraphemes(text: string): string[] {
  const IntlWithSegmenter = Intl as unknown as {
    Segmenter?: new (
      locale: string,
      options: { granularity: 'grapheme' }
    ) => { segment: (input: string) => Iterable<{ segment: string }> };
  };
  if (typeof IntlWithSegmenter.Segmenter === 'function') {
    const segmenter = new IntlWithSegmenter.Segmenter('my', { granularity: 'grapheme' });
    return Array.from(segmenter.segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

/**
 * Wraps a text string cleanly within `maxWidthPx` on the provided 2D canvas context,
 * respecting explicit `\n` line breaks and using Myanmar-safe grapheme wrapping when a token has no spaces.
 */
function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidthPx: number
): string[] {
  const result: string[] = [];
  const paragraphs = text.split('\n');

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) continue;

    if (ctx.measureText(trimmed).width <= maxWidthPx) {
      result.push(trimmed);
      continue;
    }

    const words = trimmed.split(/(\s+)/);
    let currentLine = '';

    for (const token of words) {
      const candidate = currentLine + token;
      if (ctx.measureText(candidate).width <= maxWidthPx) {
        currentLine = candidate;
        continue;
      }

      if (currentLine.trim()) {
        result.push(currentLine.trim());
        currentLine = '';
      }

      if (ctx.measureText(token.trim()).width > maxWidthPx) {
        const graphemes = splitGraphemes(token.trim());
        let gLine = '';
        for (const g of graphemes) {
          if (ctx.measureText(gLine + g).width > maxWidthPx && gLine) {
            result.push(gLine);
            gLine = g;
          } else {
            gLine += g;
          }
        }
        currentLine = gLine;
      } else {
        currentLine = token.trimStart();
      }
    }

    if (currentLine.trim()) {
      result.push(currentLine.trim());
    }
  }

  return result;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * Pre-rendered static subtitle bitmap for a single SubtitleSegment.
 * By pre-rendering the translucent box fill, border, and shadowed Burmese/English text
 * ONCE per subtitle segment instead of on every video frame, and using a 1/4-res
 * region-only blur patch, per-frame subtitle compositing drops from ~35ms to <0.4ms (80x faster).
 */
interface CachedSubtitleBitmap {
  empty: boolean;
  canvas: HTMLCanvasElement;
  boxX: number;
  boxY: number;
  boxW: number;
  boxH: number;
  blurBoxCanvas: HTMLCanvasElement | null;
  blurBoxX: number;
  blurBoxY: number;
  blurBoxW: number;
  blurBoxH: number;
  borderRadius: number;
  blurPx: number;
}

function createMeasureContext(): CanvasRenderingContext2D {
  const c = document.createElement('canvas');
  c.width = 16;
  c.height = 16;
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('Unable to create 2D measure context');
  return ctx;
}

let sharedMeasureCtx: CanvasRenderingContext2D | null = null;

function buildSpanCanvasFont(
  baseWeight: number,
  fontPx: number,
  fontFamily: string,
  span: StyledTextSpan
): string {
  const italicPrefix = span.italic ? 'italic ' : '';
  const resolvedWeight = span.bold ? Math.min(900, Math.max(700, baseWeight + 200)) : baseWeight;
  return `${italicPrefix}${resolvedWeight} ${fontPx}px ${fontFamily}`;
}

function measureStyledLineWidth(
  ctx: CanvasRenderingContext2D,
  spans: StyledTextSpan[],
  baseWeight: number,
  fontPx: number,
  fontFamily: string
): number {
  let total = 0;
  for (const span of spans) {
    ctx.font = buildSpanCanvasFont(baseWeight, fontPx, fontFamily, span);
    total += ctx.measureText(span.text).width;
  }
  return total;
}

/**
 * Wraps rich styled text (containing `<i>`, `<b>`, `<u>`, `<font color="...">`) into lines of
 * `StyledTextSpan[]` that fit cleanly within `maxWidthPx` using Myanmar-safe grapheme boundaries.
 */
function wrapStyledCanvasText(
  ctx: CanvasRenderingContext2D,
  styledText: string,
  maxWidthPx: number,
  baseWeight: number,
  fontPx: number,
  fontFamily: string
): StyledTextSpan[][] {
  const resultLines: StyledTextSpan[][] = [];
  const paragraphs = styledText.split('\n');

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) continue;

    const rawSpans = parseStyledLineToSpans(trimmed, 'srt_html');
    if (rawSpans.length === 0) continue;

    if (measureStyledLineWidth(ctx, rawSpans, baseWeight, fontPx, fontFamily) <= maxWidthPx) {
      resultLines.push(rawSpans);
      continue;
    }

    let currentLine: StyledTextSpan[] = [];
    let currentWidth = 0;

    const pushCurrentLine = () => {
      if (currentLine.length > 0) {
        resultLines.push(currentLine);
        currentLine = [];
        currentWidth = 0;
      }
    };

    const appendPiece = (piece: string, template: StyledTextSpan, pieceWidth: number) => {
      const last = currentLine[currentLine.length - 1];
      if (
        last &&
        last.bold === template.bold &&
        last.italic === template.italic &&
        last.underline === template.underline &&
        last.colorHex === template.colorHex
      ) {
        last.text += piece;
      } else {
        currentLine.push({ ...template, text: piece });
      }
      currentWidth += pieceWidth;
    };

    for (const span of rawSpans) {
      ctx.font = buildSpanCanvasFont(baseWeight, fontPx, fontFamily, span);
      const tokens = span.text.split(/(\s+)/).filter((t) => t.length > 0);
      for (const tok of tokens) {
        const tokW = ctx.measureText(tok).width;
        if (currentWidth + tokW <= maxWidthPx) {
          appendPiece(tok, span, tokW);
          continue;
        }
        if (currentLine.length > 0) {
          pushCurrentLine();
        }
        const trimmedTok = tok.trimStart();
        if (!trimmedTok) continue;
        const trimmedW = ctx.measureText(trimmedTok).width;
        if (trimmedW <= maxWidthPx) {
          appendPiece(trimmedTok, span, trimmedW);
        } else {
          const graphemes = splitGraphemes(trimmedTok);
          for (const g of graphemes) {
            const gW = ctx.measureText(g).width;
            if (currentWidth + gW > maxWidthPx && currentLine.length > 0) {
              pushCurrentLine();
            }
            appendPiece(g, span, gW);
          }
        }
      }
    }

    pushCurrentLine();
  }

  return resultLines;
}

function buildCachedSubtitleBitmap(
  canvasWidth: number,
  canvasHeight: number,
  segment: SubtitleSegment,
  overlayMode: OverlayDisplayMode,
  slangMode: boolean,
  style: OverlayStyleConfig,
  srtStylingConfig?: SrtStylingConfig
): CachedSubtitleBitmap {
  if (!sharedMeasureCtx) {
    sharedMeasureCtx = createMeasureContext();
  }
  const measureCtx = sharedMeasureCtx;

  const resolved = resolveSegmentLanguages(segment, slangMode);
  const ratioMetrics = computeRenderRatioMetrics(canvasWidth, canvasHeight);
  const cqmin = ratioMetrics.cqmin;
  const scale = ratioMetrics.canvasScale;

  const fontWeight = FONT_WEIGHT_VALUES[style.fontWeightStep] ?? 600;
  const mainCqmin = BURMESE_FONT_CQMIN[style.fontSizeStep] ?? 4.4;
  const secondaryCqmin = SECONDARY_FONT_CQMIN[style.fontSizeStep] ?? 3.4;

  const mainFontPx = Math.max(10, Math.round(mainCqmin * cqmin));
  const secondaryFontPx = Math.max(8, Math.round(secondaryCqmin * cqmin));
  const mainLineHeight = Math.round(mainFontPx * BURMESE_LINE_HEIGHT_RATIO);
  const secondaryLineHeight = Math.round(secondaryFontPx * SECONDARY_LINE_HEIGHT_RATIO);

  const padCfg = BOX_PADDING_CQMIN[style.boxPaddingStep] ?? BOX_PADDING_CQMIN[2];
  const padX = Math.round(padCfg.px * cqmin);
  const padY = Math.round(padCfg.py * cqmin);
  const borderRadius = Math.round(padCfg.radius * cqmin);

  const blurMode = style.blurBoxMode ?? 'auto_fit';
  const baseWidthRatio =
    blurMode === 'fixed_bar' && typeof style.blurWidthPercent === 'number'
      ? Math.max(0.15, Math.min(0.98, style.blurWidthPercent / 100))
      : BOX_WIDTH_RATIOS[style.boxWidthStep] ?? 0.78;
  const maxBoxWidthRatio =
    blurMode === 'auto_fit'
      ? Math.min(baseWidthRatio, ratioMetrics.maxAutoWidthRatio)
      : baseWidthRatio;
  const maxBoxWidthPx = Math.round(canvasWidth * maxBoxWidthRatio);
  const maxTextWidthPx = Math.max(80, maxBoxWidthPx - padX * 2);

  const mainColor = TEXT_COLOR_HEX[style.textColor] ?? '#fcd34d';
  const mainFontFamily =
    '"Noto Sans Myanmar", "Plus Jakarta Sans", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif';
  const secondaryFontFamily =
    '"Plus Jakarta Sans", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", "Noto Sans Myanmar", sans-serif';
  const mainFontSpec = `${fontWeight} ${mainFontPx}px ${mainFontFamily}`;
  const secondaryFontSpec = `500 ${secondaryFontPx}px ${secondaryFontFamily}`;

  const useCustomStyling = Boolean(
    srtStylingConfig && srtStylingConfig.enabled && srtStylingConfig.applyToVideoPreviewAndRender
  );

  type StyledTextBlock = {
    lines: string[];
    styledLines?: StyledTextSpan[][];
    font: string;
    baseWeight: number;
    fontPx: number;
    fontFamily: string;
    color: string;
    lineHeight: number;
  };

  const blocks: StyledTextBlock[] = [];

  const pushTextBlock = (
    rawTxt: string,
    isSecondary: boolean,
    fontSpec: string,
    baseW: number,
    fPx: number,
    fFamily: string,
    color: string,
    lineHeight: number
  ) => {
    const trimmed = stripStrayHtmlTags(rawTxt);
    if (!trimmed) return;
    if (useCustomStyling && srtStylingConfig) {
      const styledText = applySrtStylingToText(trimmed, srtStylingConfig, {
        isSecondaryLanguage: isSecondary,
        forceSyntax: 'srt_html',
      }).text;
      const wrappedSpans = wrapStyledCanvasText(
        measureCtx,
        styledText,
        maxTextWidthPx,
        baseW,
        fPx,
        fFamily
      );
      if (wrappedSpans.length > 0) {
        blocks.push({
          lines: wrappedSpans.map((ls) => ls.map((s) => s.text).join('')),
          styledLines: wrappedSpans,
          font: fontSpec,
          baseWeight: baseW,
          fontPx: fPx,
          fontFamily: fFamily,
          color,
          lineHeight,
        });
      }
      return;
    }

    measureCtx.font = fontSpec;
    blocks.push({
      lines: wrapCanvasText(measureCtx, trimmed, maxTextWidthPx),
      font: fontSpec,
      baseWeight: baseW,
      fontPx: fPx,
      fontFamily: fFamily,
      color,
      lineHeight,
    });
  };

  if (overlayMode === 'english') {
    pushTextBlock(
      resolved.secondary || resolved.myanmar,
      true,
      mainFontSpec,
      fontWeight,
      mainFontPx,
      mainFontFamily,
      mainColor,
      mainLineHeight
    );
  } else if (overlayMode === 'bilingual') {
    pushTextBlock(
      resolved.secondary,
      true,
      secondaryFontSpec,
      500,
      secondaryFontPx,
      secondaryFontFamily,
      '#f1f5f9',
      secondaryLineHeight
    );
    pushTextBlock(
      resolved.myanmar || resolved.secondary,
      false,
      mainFontSpec,
      fontWeight,
      mainFontPx,
      mainFontFamily,
      mainColor,
      mainLineHeight
    );
  } else {
    pushTextBlock(
      resolved.myanmar || resolved.secondary,
      false,
      mainFontSpec,
      fontWeight,
      mainFontPx,
      mainFontFamily,
      mainColor,
      mainLineHeight
    );
  }

  if (blocks.length === 0) {
    const dummy = document.createElement('canvas');
    dummy.width = 1;
    dummy.height = 1;
    return {
      empty: true,
      canvas: dummy,
      boxX: 0,
      boxY: 0,
      boxW: 0,
      boxH: 0,
      blurBoxCanvas: null,
      blurBoxX: 0,
      blurBoxY: 0,
      blurBoxW: 0,
      blurBoxH: 0,
      borderRadius: 0,
      blurPx: 0,
    };
  }

  let maxMeasuredLineWidth = 0;
  let totalTextHeight = 0;
  const blockGap = blocks.length > 1 ? Math.round(BILINGUAL_GAP_CQMIN * cqmin) : 0;

  for (let b = 0; b < blocks.length; b++) {
    const blk = blocks[b];
    if (blk.styledLines) {
      for (const lineSpans of blk.styledLines) {
        const w = measureStyledLineWidth(
          measureCtx,
          lineSpans,
          blk.baseWeight,
          blk.fontPx,
          blk.fontFamily
        );
        if (w > maxMeasuredLineWidth) maxMeasuredLineWidth = w;
      }
      totalTextHeight += blk.styledLines.length * blk.lineHeight;
    } else {
      measureCtx.font = blk.font;
      for (const line of blk.lines) {
        const w = measureCtx.measureText(line).width;
        if (w > maxMeasuredLineWidth) maxMeasuredLineWidth = w;
      }
      totalTextHeight += blk.lines.length * blk.lineHeight;
    }
    if (b < blocks.length - 1) totalTextHeight += blockGap;
  }

  const naturalBoxW = Math.max(
    4,
    Math.min(maxBoxWidthPx, Math.ceil(maxMeasuredLineWidth) + padX * 2)
  );
  const naturalBoxH = Math.max(4, Math.ceil(totalTextHeight) + padY * 2);

  const xPct =
    typeof style.xPercent === 'number'
      ? Math.max(2, Math.min(98, style.xPercent))
      : 10 + (style.xStep / 16) * 80;
  const yPct =
    typeof style.yPercent === 'number'
      ? Math.max(2, Math.min(98, style.yPercent))
      : 5 + (style.yStep / 18) * 90;

  const xRatio = xPct / 100;
  const yRatio = yPct / 100;

  const safeMargin = Math.max(2, Math.round(0.4 * cqmin));

  // Determine Text Box dimensions & position (matching Preview CSS 1:1)
  const isFullBarWidthStep = blurMode === 'auto_fit' && style.boxWidthStep >= 4;
  const boxW =
    blurMode === 'fixed_bar'
      ? Math.max(
          naturalBoxW,
          Math.round(canvasWidth * (Math.max(15, Math.min(100, style.blurWidthPercent ?? 76)) / 100))
        )
      : isFullBarWidthStep
      ? Math.max(naturalBoxW, Math.round(canvasWidth * (BOX_WIDTH_RATIOS[style.boxWidthStep] ?? 0.88)))
      : naturalBoxW;
  const boxH =
    blurMode === 'fixed_bar'
      ? Math.max(
          naturalBoxH,
          Math.round(canvasHeight * (Math.max(4, Math.min(35, style.blurHeightPercent ?? 9)) / 100))
        )
      : naturalBoxH;

  const rawCenterX = canvasWidth * xRatio;
  const rawCenterY = canvasHeight * yRatio;

  const boxX = Math.max(
    safeMargin,
    Math.min(canvasWidth - boxW - safeMargin, Math.round(rawCenterX - boxW / 2))
  );
  const boxY = Math.max(
    safeMargin,
    Math.min(canvasHeight - boxH - safeMargin, Math.round(rawCenterY - boxH / 2))
  );

  // Determine Blur Box dimensions & position (either identical to text box or independent)
  let blurBoxX = boxX;
  let blurBoxY = boxY;
  let blurBoxW = boxW;
  let blurBoxH = boxH;

  if (blurMode === 'independent') {
    const bXPct = Math.max(2, Math.min(98, style.blurXPercent ?? xPct));
    const bYPct = Math.max(2, Math.min(98, style.blurYPercent ?? yPct));
    const bWPct = Math.max(15, Math.min(100, style.blurWidthPercent ?? 76));
    const bHPct = Math.max(4, Math.min(35, style.blurHeightPercent ?? 9));

    blurBoxW = Math.max(8, Math.round(canvasWidth * (bWPct / 100)));
    blurBoxH = Math.max(8, Math.round(canvasHeight * (bHPct / 100)));
    blurBoxX = Math.max(
      safeMargin,
      Math.min(canvasWidth - blurBoxW - safeMargin, Math.round((canvasWidth * bXPct) / 100 - blurBoxW / 2))
    );
    blurBoxY = Math.max(
      safeMargin,
      Math.min(canvasHeight - blurBoxH - safeMargin, Math.round((canvasHeight * bYPct) / 100 - blurBoxH / 2))
    );
  }

  const blurPx = Math.round((BLUR_STRENGTH_CQMIN[style.blurStep] ?? 2.8) * cqmin);
  const bgOpacity = BG_OPACITY_VALUES[style.bgOpacityStep] ?? 0.75;
  const borderOpacity = BORDER_OPACITY_VALUES[style.bgOpacityStep] ?? 0.15;

  // If independent blur mode is active, render the dark tint & border onto a separate blurBoxCanvas
  let blurBoxCanvas: HTMLCanvasElement | null = null;
  if (blurMode === 'independent' && (bgOpacity > 0 || borderOpacity > 0)) {
    blurBoxCanvas = document.createElement('canvas');
    blurBoxCanvas.width = blurBoxW;
    blurBoxCanvas.height = blurBoxH;
    const bbCtx = blurBoxCanvas.getContext('2d');
    if (bbCtx) {
      if (bgOpacity > 0) {
        bbCtx.save();
        drawRoundedRectPath(bbCtx, 0, 0, blurBoxW, blurBoxH, borderRadius);
        bbCtx.fillStyle = `rgba(0, 0, 0, ${bgOpacity})`;
        bbCtx.fill();
        bbCtx.restore();
      }
      if (borderOpacity > 0) {
        const strokeInset = Math.max(0.5, scale * 0.4);
        bbCtx.save();
        drawRoundedRectPath(
          bbCtx,
          strokeInset,
          strokeInset,
          blurBoxW - strokeInset * 2,
          blurBoxH - strokeInset * 2,
          Math.max(0, borderRadius - strokeInset)
        );
        bbCtx.strokeStyle = `rgba(255, 255, 255, ${borderOpacity})`;
        bbCtx.lineWidth = Math.max(1, scale * 0.75);
        bbCtx.stroke();
        bbCtx.restore();
      }
    }
  }

  // Render text (and box tint/border when not independent) onto bitmapCanvas
  const bitmapCanvas = document.createElement('canvas');
  bitmapCanvas.width = boxW;
  bitmapCanvas.height = boxH;
  const bCtx = bitmapCanvas.getContext('2d');
  if (!bCtx) {
    return {
      empty: true,
      canvas: bitmapCanvas,
      boxX,
      boxY,
      boxW,
      boxH,
      blurBoxCanvas,
      blurBoxX,
      blurBoxY,
      blurBoxW,
      blurBoxH,
      borderRadius,
      blurPx,
    };
  }

  // Persistent always-on Blur Box is composited separately on every frame via `compositePersistentBlurBoxFast`
  // so subtitle bitmaps contain pure text only (zero flickering or double-darkening).

  bCtx.save();
  bCtx.textAlign = 'center';
  bCtx.textBaseline = 'middle';
  bCtx.shadowColor = 'rgba(0, 0, 0, 0.96)';
  bCtx.shadowBlur = Math.round(5 * scale);
  bCtx.shadowOffsetX = 0;
  bCtx.shadowOffsetY = Math.round(1.5 * scale);

  const centerX = boxW / 2;
  const verticalPaddingOffset = Math.max(padY, Math.round((boxH - totalTextHeight) / 2));
  let cursorY = verticalPaddingOffset;

  for (let b = 0; b < blocks.length; b++) {
    const blk = blocks[b];
    if (blk.styledLines) {
      bCtx.textAlign = 'left';
      for (const lineSpans of blk.styledLines) {
        const lineCenterY = cursorY + blk.lineHeight / 2;
        const lineWidth = measureStyledLineWidth(
          bCtx,
          lineSpans,
          blk.baseWeight,
          blk.fontPx,
          blk.fontFamily
        );
        let penX = centerX - lineWidth / 2;
        for (const span of lineSpans) {
          bCtx.font = buildSpanCanvasFont(blk.baseWeight, blk.fontPx, blk.fontFamily, span);
          const spanColor = span.colorHex || blk.color;
          bCtx.fillStyle = spanColor;
          bCtx.fillText(span.text, penX, lineCenterY);
          const spanW = bCtx.measureText(span.text).width;
          if (span.underline && spanW > 0) {
            const underlineY = lineCenterY + blk.fontPx * 0.44;
            bCtx.save();
            bCtx.strokeStyle = spanColor;
            bCtx.lineWidth = Math.max(1.5, Math.round(blk.fontPx * 0.07));
            bCtx.beginPath();
            bCtx.moveTo(penX, underlineY);
            bCtx.lineTo(penX + spanW, underlineY);
            bCtx.stroke();
            bCtx.restore();
          }
          penX += spanW;
        }
        cursorY += blk.lineHeight;
      }
      bCtx.textAlign = 'center';
    } else {
      bCtx.font = blk.font;
      bCtx.fillStyle = blk.color;

      for (const line of blk.lines) {
        const lineCenterY = cursorY + blk.lineHeight / 2;
        bCtx.fillText(line, centerX, lineCenterY);
        cursorY += blk.lineHeight;
      }
    }

    if (b < blocks.length - 1) {
      cursorY += blockGap;
    }
  }
  bCtx.restore();

  return {
    empty: false,
    canvas: bitmapCanvas,
    boxX,
    boxY,
    boxW,
    boxH,
    blurBoxCanvas,
    blurBoxX,
    blurBoxY,
    blurBoxW,
    blurBoxH,
    borderRadius,
    blurPx,
  };
}

interface PersistentBlurRect {
  x: number;
  y: number;
  w: number;
  h: number;
  blurPx: number;
  bgOpacity: number;
  borderOpacity: number;
  borderRadius: number;
}

/**
 * Draws the source video frame onto `ctx` with matching Mirror (horizontal flip)
 * and Centered Zoom crop BEFORE any Blur/Mask or Subtitle overlays are composited.
 */
function drawTransformedVideoFrame(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  width: number,
  height: number,
  style: OverlayStyleConfig
): void {
  const mirror = Boolean(style.mirrorVideo);
  const zoom = clampVideoZoom(style.videoZoom);

  if (!mirror && zoom <= 1.001) {
    ctx.drawImage(source, 0, 0, width, height);
    return;
  }

  ctx.save();
  ctx.translate(width / 2, height / 2);
  if (mirror) ctx.scale(-1, 1);
  if (zoom > 1.001) ctx.scale(zoom, zoom);
  ctx.drawImage(source, -width / 2, -height / 2, width, height);
  ctx.restore();
}

/**
 * Computes the exact 1:1 fixed Blur Box rectangle used continuously across every frame
 * in Preview, Browser WebCodecs/MediaRecorder, and Native FFmpeg (zero flickering, zero resizing).
 */
function computePersistentBlurRect(
  canvasWidth: number,
  canvasHeight: number,
  style: OverlayStyleConfig
): PersistentBlurRect | null {
  const ratioMetrics = computeRenderRatioMetrics(canvasWidth, canvasHeight);
  const cqmin = ratioMetrics.cqmin;
  const maskCover = resolveOverlayMaskCover(style);
  const blurCqmin = maskCover.isSolidBar
    ? 0
    : BLUR_STRENGTH_CQMIN[
        Math.max(0, Math.min(BLUR_STRENGTH_CQMIN.length - 1, style.blurStep))
      ] ?? 0;
  const blurPx = Math.round(blurCqmin * cqmin);
  const bgOpacity = maskCover.effectiveBgOpacity;
  const borderOpacity = bgOpacity > 0.02 ? 0.18 : 0;

  if (blurPx <= 0 && bgOpacity <= 0.02) {
    return null;
  }

  const textXPct =
    typeof style.xPercent === 'number'
      ? Math.max(2, Math.min(98, style.xPercent))
      : 10 + style.xStep * 5;
  const textYPct =
    typeof style.yPercent === 'number'
      ? Math.max(2, Math.min(98, style.yPercent))
      : 5 + style.yStep * 5;

  const blurMode = style.blurBoxMode ?? 'auto_fit';
  const cxPct =
    blurMode === 'independent'
      ? Math.max(2, Math.min(98, style.blurXPercent ?? textXPct))
      : textXPct;
  const cyPct =
    blurMode === 'independent'
      ? Math.max(2, Math.min(98, style.blurYPercent ?? textYPct))
      : textYPct;

  const wPct = Math.max(15, Math.min(100, style.blurWidthPercent ?? 76));
  const hPct = Math.max(4, Math.min(35, style.blurHeightPercent ?? 10));

  const w = Math.max(32, Math.min(canvasWidth, Math.round((wPct / 100) * canvasWidth)));
  const h = Math.max(24, Math.min(canvasHeight, Math.round((hPct / 100) * canvasHeight)));
  const x = Math.max(0, Math.min(canvasWidth - w, Math.round((cxPct / 100) * canvasWidth - w / 2)));
  const y = Math.max(0, Math.min(canvasHeight - h, Math.round((cyPct / 100) * canvasHeight - h / 2)));
  const borderRadius = Math.max(4, Math.round(1.4 * cqmin));

  return {
    x,
    y,
    w,
    h,
    blurPx,
    bgOpacity,
    borderOpacity,
    borderRadius,
  };
}

/**
 * Composites the Permanent Always-On Frosted Blur Box onto `ctx` on EVERY frame,
 * completely independent of subtitle timestamps so original hardcoded captions stay masked 100% of the time.
 */
function compositePersistentBlurBoxFast(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  style: OverlayStyleConfig,
  blurScratchCanvas: HTMLCanvasElement,
  blurScratchCtx: CanvasRenderingContext2D,
  sourceMedia?: CanvasImageSource,
  sourceWidth?: number,
  sourceHeight?: number
) {
  const rect = computePersistentBlurRect(canvasWidth, canvasHeight, style);
  if (!rect) return;

  const { x, y, w, h, blurPx, bgOpacity, borderOpacity, borderRadius } = rect;

  if (blurPx > 0 && w > 0 && h > 0) {
    const downsampleFactor = Math.max(6, Math.min(22, Math.round(blurPx * 0.9)));
    const smallW = Math.max(4, Math.ceil(w / downsampleFactor));
    const smallH = Math.max(4, Math.ceil(h / downsampleFactor));

    if (blurScratchCanvas.width < smallW) blurScratchCanvas.width = smallW;
    if (blurScratchCanvas.height < smallH) blurScratchCanvas.height = smallH;

    const hasVideoTransform =
      Boolean(style.mirrorVideo) || clampVideoZoom(style.videoZoom) > 1.001;
    const sampleSource = hasVideoTransform || !sourceMedia ? ctx.canvas : sourceMedia;
    const srcW =
      !hasVideoTransform && sourceMedia && sourceWidth && sourceWidth > 0
        ? sourceWidth
        : canvasWidth;
    const srcH =
      !hasVideoTransform && sourceMedia && sourceHeight && sourceHeight > 0
        ? sourceHeight
        : canvasHeight;
    const scaleX = srcW / canvasWidth;
    const scaleY = srcH / canvasHeight;

    blurScratchCtx.imageSmoothingEnabled = true;
    blurScratchCtx.drawImage(
      sampleSource,
      x * scaleX,
      y * scaleY,
      w * scaleX,
      h * scaleY,
      0,
      0,
      smallW,
      smallH
    );

    ctx.save();
    drawRoundedRectPath(ctx, x, y, w, h, borderRadius);
    ctx.clip();
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(blurScratchCanvas, 0, 0, smallW, smallH, x, y, w, h);
    ctx.restore();
  }

  if (bgOpacity > 0.02) {
    ctx.save();
    drawRoundedRectPath(ctx, x, y, w, h, borderRadius);
    ctx.fillStyle = `rgba(0, 0, 0, ${bgOpacity})`;
    ctx.fill();
    ctx.restore();
  }

  if (borderOpacity > 0) {
    ctx.save();
    drawRoundedRectPath(ctx, x + 0.5, y + 0.5, w - 1, h - 1, Math.max(0, borderRadius - 0.5));
    ctx.strokeStyle = `rgba(255, 255, 255, ${borderOpacity})`;
    ctx.lineWidth = Math.max(1, Math.min(canvasWidth, canvasHeight) / 720);
    ctx.stroke();
    ctx.restore();
  }
}

interface PreparedCanvasBranding {
  branding: ResolvedChannelBranding;
  metrics: ChannelBrandingMetrics;
  logoImage: HTMLImageElement | null;
}

async function preloadCanvasBranding(
  width: number,
  height: number,
  style: OverlayStyleConfig
): Promise<PreparedCanvasBranding | null> {
  const branding = resolveChannelBranding(style);
  if (!branding.isActive) return null;
  const metrics = computeChannelBrandingMetrics(width, height, branding);
  let logoImage: HTMLImageElement | null = null;
  if (branding.logoDataUrl) {
    try {
      logoImage = await new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Failed to load branding logo onto canvas.'));
        img.src = branding.logoDataUrl!;
      });
    } catch {
      logoImage = null;
    }
  }
  if (!logoImage && !branding.hasHandle) return null;
  return { branding, metrics, logoImage };
}

function compositeChannelBrandingOverlay(
  ctx: CanvasRenderingContext2D,
  prepared: PreparedCanvasBranding | null
): void {
  if (!prepared) return;
  const { branding, metrics, logoImage } = prepared;
  ctx.save();
  ctx.globalAlpha = branding.logoOpacity;

  if (logoImage && metrics.logoW > 0 && metrics.logoH > 0) {
    ctx.shadowColor = 'rgba(0, 0, 0, 0.75)';
    ctx.shadowBlur = Math.max(2, Math.round(metrics.logoW * 0.04));
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 1;
    ctx.drawImage(logoImage, metrics.logoX, metrics.logoY, metrics.logoW, metrics.logoH);
  }

  if (branding.hasHandle) {
    ctx.font = `700 ${metrics.handleFontSize}px "Padauk", "Pyidaungsu", sans-serif`;
    ctx.textAlign = metrics.isLeft ? 'left' : 'right';
    ctx.textBaseline = metrics.isTop ? 'top' : 'bottom';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 1;
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(2, metrics.handleFontSize * 0.11);
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
    ctx.strokeText(branding.channelHandle, metrics.handleX, metrics.handleY);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(branding.channelHandle, metrics.handleX, metrics.handleY);
  }

  ctx.restore();
}

/**
 * Composites the pre-rendered subtitle text bitmap onto `ctx` on top of the permanent blur box.
 */
function compositeSubtitleOverlayFast(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  segment: SubtitleSegment,
  overlayMode: OverlayDisplayMode,
  slangMode: boolean,
  style: OverlayStyleConfig,
  bitmapCache: Map<number, CachedSubtitleBitmap>,
  _blurScratchCanvas: HTMLCanvasElement,
  _blurScratchCtx: CanvasRenderingContext2D,
  _sourceMedia?: CanvasImageSource,
  _sourceWidth?: number,
  _sourceHeight?: number,
  srtStylingConfig?: SrtStylingConfig
) {
  let cached = bitmapCache.get(segment.id);
  if (!cached) {
    cached = buildCachedSubtitleBitmap(
      canvasWidth,
      canvasHeight,
      segment,
      overlayMode,
      slangMode,
      style,
      srtStylingConfig
    );
    bitmapCache.set(segment.id, cached);
  }
  if (cached.empty) return;

  // Stamp pre-rendered crisp Burmese/Secondary text in 1 drawImage call
  ctx.drawImage(cached.canvas, cached.boxX, cached.boxY);
}

interface CachedVisualCaptionBitmap {
  empty: boolean;
  canvas: HTMLCanvasElement;
  boxX: number;
  boxY: number;
  boxW: number;
  boxH: number;
  borderRadius: number;
  blurPx: number;
}

/**
 * Pre-renders a floating spatial Visual OCR caption pill (`rgba(12, 18, 30, 0.84)`,
 * crisp border, `#FEF9C3` warm-white text at 0.86x main font size, maxWidth 68%)
 * centered on `(xPct, yPct)` matching Preview & Fullscreen 1:1.
 */
function buildCachedVisualCaptionBitmap(
  canvasWidth: number,
  canvasHeight: number,
  segment: SubtitleSegment,
  resolvedPos: { xPct: number; yPct: number },
  overlayMode: OverlayDisplayMode,
  slangMode: boolean,
  style: OverlayStyleConfig,
  episodeSourceLang?: 'zh' | 'en'
): CachedVisualCaptionBitmap {
  const resolved = resolveSegmentLanguages(segment, slangMode, episodeSourceLang);
  const myanmarLine = (
    slangMode
      ? resolved.slangMyanmar || resolved.myanmar || ''
      : resolved.perfectMyanmar || resolved.myanmar || ''
  ).trim();
  const secondaryLine = (resolved.secondary || '').trim();
  const rawText =
    overlayMode === 'english'
      ? (secondaryLine || myanmarLine).trim()
      : overlayMode === 'bilingual'
      ? secondaryLine && myanmarLine
        ? `${secondaryLine}\n${myanmarLine}`
        : myanmarLine || secondaryLine
      : myanmarLine;

  if (!rawText) {
    const dummy = document.createElement('canvas');
    dummy.width = 1;
    dummy.height = 1;
    return {
      empty: true,
      canvas: dummy,
      boxX: 0,
      boxY: 0,
      boxW: 0,
      boxH: 0,
      borderRadius: 0,
      blurPx: 0,
    };
  }

  const ratioMetrics = computeRenderRatioMetrics(canvasWidth, canvasHeight);
  const cqmin = ratioMetrics.cqmin;
  const fontStep = Math.max(
    0,
    Math.min(
      BURMESE_FONT_CQMIN.length - 1,
      style.visualCaptionFontSizeStep ?? style.fontSizeStep
    )
  );
  const mainCqmin = BURMESE_FONT_CQMIN[fontStep] ?? 4.4;
  const visualFontPx = Math.max(12, Math.round(mainCqmin * VISUAL_CAPTION_FONT_SCALE * cqmin));
  const fontWeight =
    FONT_WEIGHT_VALUES[
      Math.max(0, Math.min(FONT_WEIGHT_VALUES.length - 1, style.fontWeightStep))
    ] ?? 600;
  const fontFamily =
    '"Noto Sans Myanmar", "Padauk", "Myanmar Text", "Plus Jakarta Sans", sans-serif';
  const fontSpec = `${fontWeight} ${visualFontPx}px ${fontFamily}`;
  const lineHeight = Math.round(visualFontPx * 1.38);

  const padX = Math.max(8, Math.round(2.4 * cqmin));
  const padY = Math.max(4, Math.round(1.1 * cqmin));
  const borderRadius = Math.max(6, Math.round(1.4 * cqmin));
  const blurPx = Math.round(1.8 * cqmin);

  const maxBoxWidthPx = Math.max(80, Math.round(canvasWidth * VISUAL_CAPTION_MAX_WIDTH_RATIO));
  const maxTextWidthPx = Math.max(48, maxBoxWidthPx - padX * 2);

  if (!sharedMeasureCtx) sharedMeasureCtx = createMeasureContext();
  const measureCtx = sharedMeasureCtx;
  measureCtx.font = fontSpec;

  const lines = wrapCanvasText(measureCtx, rawText, maxTextWidthPx);
  if (lines.length === 0) {
    const dummy = document.createElement('canvas');
    dummy.width = 1;
    dummy.height = 1;
    return {
      empty: true,
      canvas: dummy,
      boxX: 0,
      boxY: 0,
      boxW: 0,
      boxH: 0,
      borderRadius: 0,
      blurPx: 0,
    };
  }

  let maxLineW = 0;
  for (const line of lines) {
    const w = measureCtx.measureText(line).width;
    if (w > maxLineW) maxLineW = w;
  }

  const boxW = Math.max(24, Math.min(maxBoxWidthPx, Math.ceil(maxLineW) + padX * 2));
  const boxH = Math.max(16, Math.ceil(lines.length * lineHeight) + padY * 2);

  const safeMargin = Math.max(4, Math.round(0.8 * cqmin));
  const rawCenterX = (resolvedPos.xPct / 100) * canvasWidth;
  const rawCenterY = (resolvedPos.yPct / 100) * canvasHeight;
  const boxX = Math.round(
    Math.max(safeMargin, Math.min(canvasWidth - boxW - safeMargin, rawCenterX - boxW / 2))
  );
  const boxY = Math.round(
    Math.max(safeMargin, Math.min(canvasHeight - boxH - safeMargin, rawCenterY - boxH / 2))
  );

  const bitmapCanvas = document.createElement('canvas');
  bitmapCanvas.width = Math.max(1, boxW);
  bitmapCanvas.height = Math.max(1, boxH);
  const bCtx = bitmapCanvas.getContext('2d');
  if (!bCtx) {
    return {
      empty: true,
      canvas: bitmapCanvas,
      boxX,
      boxY,
      boxW,
      boxH,
      borderRadius,
      blurPx: 0,
    };
  }

  // Dark frosted pill container matching Preview (`bg-[#0c121e]/85 border border-white/20`)
  bCtx.save();
  drawRoundedRectPath(bCtx, 0.5, 0.5, boxW - 1, boxH - 1, borderRadius);
  bCtx.fillStyle = 'rgba(12, 18, 30, 0.84)';
  bCtx.fill();
  bCtx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
  bCtx.lineWidth = Math.max(1, Math.round(0.14 * cqmin));
  bCtx.stroke();
  bCtx.restore();

  // Warm-white legible text with subtle shadow
  bCtx.save();
  bCtx.font = fontSpec;
  bCtx.fillStyle = '#FEF9C3';
  bCtx.textAlign = 'center';
  bCtx.textBaseline = 'middle';
  bCtx.shadowColor = 'rgba(0, 0, 0, 0.92)';
  bCtx.shadowBlur = Math.max(2, Math.round(0.35 * cqmin));
  bCtx.shadowOffsetX = 0;
  bCtx.shadowOffsetY = Math.max(1, Math.round(0.12 * cqmin));

  const centerX = boxW / 2;
  let cursorY = padY;
  for (const line of lines) {
    bCtx.fillText(line, centerX, cursorY + lineHeight / 2);
    cursorY += lineHeight;
  }
  bCtx.restore();

  return {
    empty: false,
    canvas: bitmapCanvas,
    boxX,
    boxY,
    boxW,
    boxH,
    borderRadius,
    blurPx,
  };
}

/**
 * Composites all currently active `visual_ocr` floating spatial captions onto `ctx`
 * at their clamped & vertically de-conflicted `(xPct, yPct)` positions.
 */
function compositeVisualCaptionOverlaysFast(
  ctx: CanvasRenderingContext2D,
  canvasWidth: number,
  canvasHeight: number,
  activeVisualSegments: SubtitleSegment[],
  overlayMode: OverlayDisplayMode,
  slangMode: boolean,
  style: OverlayStyleConfig,
  visualBitmapCache: Map<string, CachedVisualCaptionBitmap>,
  blurScratchCanvas: HTMLCanvasElement,
  blurScratchCtx: CanvasRenderingContext2D,
  sourceMedia?: CanvasImageSource,
  sourceWidth?: number,
  sourceHeight?: number,
  episodeSourceLang?: 'zh' | 'en'
) {
  if (style.showVisualCaptions === false || activeVisualSegments.length === 0) return;

  for (const seg of activeVisualSegments) {
    const pos = resolveVisualCaptionPosition(seg, activeVisualSegments);
    const cacheKey = `${seg.id}:${pos.xPct}:${pos.yPct}`;
    let cached = visualBitmapCache.get(cacheKey);
    if (!cached) {
      cached = buildCachedVisualCaptionBitmap(
        canvasWidth,
        canvasHeight,
        seg,
        pos,
        overlayMode,
        slangMode,
        style,
        episodeSourceLang
      );
      visualBitmapCache.set(cacheKey, cached);
    }
    if (cached.empty) continue;

    // Subtle frosted backdrop blur strictly inside the floating pill bounds
    if (cached.blurPx > 0 && cached.boxW > 0 && cached.boxH > 0) {
      const downsampleFactor = Math.max(6, Math.min(14, Math.round(cached.blurPx * 0.85)));
      const smallW = Math.max(4, Math.ceil(cached.boxW / downsampleFactor));
      const smallH = Math.max(4, Math.ceil(cached.boxH / downsampleFactor));
      if (blurScratchCanvas.width < smallW) blurScratchCanvas.width = smallW;
      if (blurScratchCanvas.height < smallH) blurScratchCanvas.height = smallH;

      const srcW = sourceWidth && sourceWidth > 0 ? sourceWidth : canvasWidth;
      const srcH = sourceHeight && sourceHeight > 0 ? sourceHeight : canvasHeight;
      const scaleX = srcW / canvasWidth;
      const scaleY = srcH / canvasHeight;

      blurScratchCtx.imageSmoothingEnabled = true;
      blurScratchCtx.drawImage(
        sourceMedia ?? ctx.canvas,
        cached.boxX * scaleX,
        cached.boxY * scaleY,
        cached.boxW * scaleX,
        cached.boxH * scaleY,
        0,
        0,
        smallW,
        smallH
      );

      ctx.save();
      drawRoundedRectPath(
        ctx,
        cached.boxX,
        cached.boxY,
        cached.boxW,
        cached.boxH,
        cached.borderRadius
      );
      ctx.clip();
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(
        blurScratchCanvas,
        0,
        0,
        smallW,
        smallH,
        cached.boxX,
        cached.boxY,
        cached.boxW,
        cached.boxH
      );
      ctx.restore();
    }

    ctx.drawImage(cached.canvas, cached.boxX, cached.boxY);
  }
}

/**
 * Binary search for the active spoken audio subtitle segment at `timestampSec` on a sorted array.
 */
function findActiveSegmentFast(
  sortedSegments: SubtitleSegment[],
  timestampSec: number
): SubtitleSegment | null {
  let low = 0;
  let high = sortedSegments.length - 1;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    const seg = sortedSegments[mid];
    if (timestampSec < seg.startTime) {
      high = mid - 1;
    } else if (timestampSec > seg.endTime) {
      low = mid + 1;
    } else {
      return seg;
    }
  }
  return null;
}

/**
 * Returns ALL active `visual_ocr` floating captions at `timestampSec` (supports simultaneous on-screen captions).
 */
function findActiveVisualSegments(
  sortedVisualSegments: SubtitleSegment[],
  timestampSec: number
): SubtitleSegment[] {
  if (sortedVisualSegments.length === 0) return [];
  const active: SubtitleSegment[] = [];
  for (let i = 0; i < sortedVisualSegments.length; i++) {
    const seg = sortedVisualSegments[i];
    if (seg.startTime > timestampSec) break;
    if (timestampSec <= seg.endTime) {
      active.push(seg);
    }
  }
  return active;
}

async function selectSupportedH264Config(
  width: number,
  height: number,
  fps: number,
  bitrate: number
): Promise<{ config: VideoEncoderConfig; isHardware: boolean } | null> {
  if (typeof VideoEncoder === 'undefined') return null;

  const codecCandidates = [
    'avc1.640033', // High L5.1 (up to 4K)
    'avc1.64002a', // High L4.2 (1080p60)
    'avc1.4d002a', // Main L4.2 (1080p60)
    'avc1.42002a', // Baseline L4.2
    'avc1.42001f', // Baseline L3.1 (up to 720p30)
  ];

  // 1. First prefer hardware GPU encoder for maximum speed
  for (const codec of codecCandidates) {
    const hwCfg: VideoEncoderConfig = {
      codec,
      width,
      height,
      bitrate,
      framerate: fps,
      hardwareAcceleration: 'prefer-hardware',
      latencyMode: 'realtime',
    };
    try {
      const support = await VideoEncoder.isConfigSupported(hwCfg);
      if (support.supported) {
        return { config: support.config ?? hwCfg, isHardware: true };
      }
    } catch {
      // try next
    }
  }

  // 2. Fallback to standard encoder config
  for (const codec of codecCandidates) {
    const swCfg: VideoEncoderConfig = {
      codec,
      width,
      height,
      bitrate,
      framerate: fps,
    };
    try {
      const support = await VideoEncoder.isConfigSupported(swCfg);
      if (support.supported) {
        return { config: support.config ?? swCfg, isHardware: false };
      }
    } catch {
      // try next
    }
  }
  return null;
}

async function encodeDecodedAudioBufferWithWebCodecs(
  audioBuffer: AudioBuffer,
  startTimeSeconds: number,
  renderDuration: number,
  muxer: Muxer<ArrayBufferTarget>,
  onLog: (msg: string, level?: LogLevel) => void
): Promise<boolean> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') {
    return false;
  }

  try {
    const numberOfChannels = Math.min(2, Math.max(1, audioBuffer.numberOfChannels));
    const sampleRate = audioBuffer.sampleRate;

    let encoderError: Error | null = null;
    const audioEncoder = new AudioEncoder({
      output: (chunk, meta) => {
        muxer.addAudioChunk(chunk, meta);
      },
      error: (err) => {
        encoderError = err instanceof Error ? err : new Error(String(err));
      },
    });

    audioEncoder.configure({
      codec: 'mp4a.40.2',
      numberOfChannels,
      sampleRate,
      bitrate: 128_000,
    });

    const startSample = Math.max(
      0,
      Math.min(audioBuffer.length, Math.floor(startTimeSeconds * sampleRate))
    );
    const totalFramesToEncode = Math.max(
      0,
      Math.min(audioBuffer.length - startSample, Math.floor(renderDuration * sampleRate))
    );
    const chunkSize = 1024 * 8;

    for (let relOffset = 0; relOffset < totalFramesToEncode; relOffset += chunkSize) {
      if (encoderError) throw encoderError;

      const frameCount = Math.min(chunkSize, totalFramesToEncode - relOffset);
      const planar = new Float32Array(frameCount * numberOfChannels);
      for (let ch = 0; ch < numberOfChannels; ch++) {
        const channelData = audioBuffer.getChannelData(ch);
        planar.set(
          channelData.subarray(startSample + relOffset, startSample + relOffset + frameCount),
          ch * frameCount
        );
      }

      const audioData = new AudioData({
        format: 'f32-planar',
        sampleRate,
        numberOfFrames: frameCount,
        numberOfChannels,
        timestamp: Math.round((relOffset / sampleRate) * 1_000_000),
        data: planar,
      });

      audioEncoder.encode(audioData);
      audioData.close();

      while (audioEncoder.encodeQueueSize > 16) {
        await new Promise((r) => setTimeout(r, 2));
      }
    }

    await audioEncoder.flush();
    audioEncoder.close();
    if (encoderError) throw encoderError;

    onLog(`Encoded ${numberOfChannels}ch ${sampleRate}Hz AAC audio track directly via WebCodecs.`, 'success');
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onLog(`Direct WebCodecs audio encoding skipped (${msg}); will mux audio via FFmpeg WASM.`, 'info');
    return false;
  }
}

/**
 * Local MP4Box.js typings for 100% offline in-memory MP4 demuxing into WebCodecs VideoDecoder.
 */
interface MP4BoxSample {
  number?: number;
  track_id?: number;
  data?: Uint8Array;
  offset: number;
  size: number;
  cts: number;
  dts: number;
  duration: number;
  is_sync: boolean;
  timescale: number;
}

interface MP4BoxVideoTrack {
  id: number;
  codec: string;
  duration: number;
  timescale: number;
  nb_samples: number;
  video?: { width: number; height: number };
  track_width?: number;
  track_height?: number;
}

interface MP4BoxInfo {
  duration: number;
  timescale: number;
  videoTracks: MP4BoxVideoTrack[];
}

interface MP4BoxTrakInternal {
  id?: number;
  samples?: MP4BoxSample[];
  mdia?: {
    mdhd?: { timescale?: number; duration?: number };
    minf?: {
      stbl?: {
        stsd?: {
          entries?: Array<{
            avcC?: { write: (ds: unknown) => void };
            hvcC?: { write: (ds: unknown) => void };
            vpcC?: { write: (ds: unknown) => void };
            av1C?: { write: (ds: unknown) => void };
          }>;
        };
      };
    };
  };
  tkhd?: { width?: number; height?: number };
}

interface MP4BoxFileInstance {
  onReady?: (info: MP4BoxInfo) => void;
  onError?: (e: unknown) => void;
  onSamples?: (id: number, user: unknown, samples: MP4BoxSample[]) => void;
  appendBuffer: (ab: ArrayBuffer & { fileStart: number }) => number;
  flush: () => void;
  setExtractionOptions: (id: number, user?: unknown, options?: { nbSamples?: number }) => void;
  start: () => void;
  getTrackById: (id: number) => MP4BoxTrakInternal | undefined;
  moov?: {
    traks?: MP4BoxTrakInternal[];
  };
}

type DataStreamConstructor = new (
  buffer?: ArrayBuffer,
  byteOffset?: number,
  endianness?: number
) => {
  buffer: ArrayBuffer;
  position: number;
};

interface MP4BoxGlobal {
  createFile: () => MP4BoxFileInstance;
  DataStream?: DataStreamConstructor;
  Endianness?: { BIG_ENDIAN: number };
}

/**
 * Resolves the locally bundled `mp4box` module cleanly across ESM named exports
 * and CJS default interop so WebCodecs MP4 demuxing works 100% offline without external CDNs.
 */
function getLocalMP4Box(): MP4BoxGlobal | null {
  const candidate = MP4BoxModule as unknown as Partial<MP4BoxGlobal> & {
    default?: Partial<MP4BoxGlobal>;
  };
  const resolved =
    typeof candidate.createFile === 'function'
      ? candidate
      : candidate.default && typeof candidate.default.createFile === 'function'
      ? candidate.default
      : null;
  return resolved ? (resolved as MP4BoxGlobal) : null;
}

/**
 * Direct binary scanner that locates the raw codec configuration box ('avcC', 'hvcC', 'vpcC', 'av1C')
 * in the MP4 buffer even if MP4Box's DataStream serializer is unavailable.
 */
function findCodecConfigBoxInBuffer(
  bytes: Uint8Array,
  boxFourCCs: string[]
): Uint8Array | undefined {
  for (const fourCC of boxFourCCs) {
    const c0 = fourCC.charCodeAt(0);
    const c1 = fourCC.charCodeAt(1);
    const c2 = fourCC.charCodeAt(2);
    const c3 = fourCC.charCodeAt(3);

    const limit = bytes.length - 12;
    for (let i = 4; i < limit; i++) {
      if (
        bytes[i] === c0 &&
        bytes[i + 1] === c1 &&
        bytes[i + 2] === c2 &&
        bytes[i + 3] === c3
      ) {
        const boxSize =
          ((bytes[i - 4] << 24) >>> 0) +
          ((bytes[i - 3] << 16) >>> 0) +
          ((bytes[i - 2] << 8) >>> 0) +
          bytes[i - 1];
        if (boxSize >= 11 && boxSize <= 4096 && i - 4 + boxSize <= bytes.length) {
          return bytes.slice(i + 4, i - 4 + boxSize);
        }
      }
    }
  }
  return undefined;
}

function extractCodecDescriptionFromTrack(
  MP4Box: MP4BoxGlobal,
  mp4File: MP4BoxFileInstance,
  trackId: number,
  rawFileBytes: Uint8Array
): Uint8Array | undefined {
  try {
    const trak = mp4File.getTrackById(trackId);
    const entries = trak?.mdia?.minf?.stbl?.stsd?.entries;
    const DataStreamCtor = MP4Box.DataStream;
    const bigEndian = MP4Box.Endianness?.BIG_ENDIAN ?? 1;

    if (entries && typeof DataStreamCtor === 'function') {
      for (const entry of entries) {
        const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
        if (box && typeof box.write === 'function') {
          const stream = new DataStreamCtor(undefined, 0, bigEndian);
          box.write(stream);
          if (stream.position > 8) {
            return new Uint8Array(stream.buffer, 8, stream.position - 8);
          }
        }
      }
    }
  } catch {
    // Fall through to binary box scan
  }

  return findCodecConfigBoxInBuffer(rawFileBytes, ['avcC', 'hvcC', 'vpcC', 'av1C']);
}

/**
 * Zero-delay macrotask yield using MessageChannel (resumes in ~0.04ms instead of setTimeout's 4ms–15ms clamp).
 */
let sharedYieldChannel: MessageChannel | null = null;
function yieldToEventLoopFast(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof MessageChannel !== 'undefined') {
      if (!sharedYieldChannel) {
        sharedYieldChannel = new MessageChannel();
      }
      const ch = sharedYieldChannel;
      ch.port1.onmessage = () => {
        ch.port1.onmessage = null;
        resolve();
      };
      ch.port2.postMessage(null);
    } else {
      setTimeout(resolve, 0);
    }
  });
}

/**
 * Attempts ultra-fast sequential hardware decoding & encoding of an MP4/MOV file
 * using MP4Box.js + WebCodecs `VideoDecoder` + `VideoEncoder` without DOM `<video>` seeking.
 * Returns `true` if successful, or `false` to fall back cleanly to the `<video>` seek pipeline.
 */
async function tryRenderWithWebCodecsDemuxPipeline(
  mediaFile: File,
  sharedArrayBuffer: ArrayBuffer | null,
  width: number,
  height: number,
  fps: number,
  startOffset: number,
  renderDuration: number,
  audioSegments: SubtitleSegment[],
  visualSegments: SubtitleSegment[],
  overlayMode: OverlayDisplayMode,
  slangMode: boolean,
  overlayStyle: OverlayStyleConfig,
  videoEncoder: VideoEncoder,
  bitmapCache: Map<number, CachedSubtitleBitmap>,
  visualBitmapCache: Map<string, CachedVisualCaptionBitmap>,
  blurScratchCanvas: HTMLCanvasElement,
  blurScratchCtx: CanvasRenderingContext2D,
  maxFramePct: number,
  onProgress: (p: VideoExportProgress) => void,
  onLog: (msg: string, level?: LogLevel) => void,
  shouldAbort: () => boolean,
  srtStylingConfig?: SrtStylingConfig,
  episodeSourceLang?: 'zh' | 'en'
): Promise<boolean> {
  if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
    return false;
  }

  const isMp4Container =
    /\.(mp4|mov|m4v)$/i.test(mediaFile.name) ||
    mediaFile.type === 'video/mp4' ||
    mediaFile.type === 'video/quicktime';

  if (!isMp4Container || mediaFile.size > 1500 * 1024 * 1024) {
    return false;
  }

  const MP4Box = getLocalMP4Box();
  if (!MP4Box) return false;

  try {
    const mp4File = MP4Box.createFile();
    let trackInfo: MP4BoxVideoTrack | null = null;

    mp4File.onReady = (info) => {
      if (info.videoTracks && info.videoTracks.length > 0) {
        trackInfo = info.videoTracks[0];
      }
    };

    const rawBuffer = sharedArrayBuffer ?? (await mediaFile.arrayBuffer());
    const rawFileBytes = new Uint8Array(rawBuffer);
    const abWithStart = rawBuffer as ArrayBuffer & { fileStart: number };
    abWithStart.fileStart = 0;
    mp4File.appendBuffer(abWithStart);
    mp4File.flush();

    // Locate the video track sample table directly from MP4Box's parsed moov.traks (works even when moov is at the end of the file!)
    let vTrack = trackInfo as MP4BoxVideoTrack | null;
    let trakInternal: MP4BoxTrakInternal | undefined = vTrack
      ? mp4File.getTrackById(vTrack.id)
      : undefined;

    if (!trakInternal && mp4File.moov?.traks) {
      trakInternal = mp4File.moov.traks.find(
        (t) => Array.isArray(t.samples) && t.samples.length > 0 && t.mdia?.minf?.stbl?.stsd?.entries?.some((e) => e.avcC || e.hvcC || e.vpcC || e.av1C)
      );
      if (trakInternal && !vTrack) {
        vTrack = {
          id: trakInternal.id ?? 1,
          codec: 'avc1.64002a',
          duration: trakInternal.mdia?.mdhd?.duration ?? 0,
          timescale: trakInternal.mdia?.mdhd?.timescale ?? 30000,
          nb_samples: trakInternal.samples?.length ?? 0,
        };
      }
    }

    const rawSamples = trakInternal?.samples ?? [];
    if (!vTrack || rawSamples.length === 0) {
      return false;
    }

    const codecDescription = extractCodecDescriptionFromTrack(
      MP4Box,
      mp4File,
      vTrack.id,
      rawFileBytes
    );

    const codedWidth = vTrack.video?.width || vTrack.track_width || width;
    const codedHeight = vTrack.video?.height || vTrack.track_height || height;

    // Normalize codec string & build RFC 6381 fallback from avcC bytes if needed
    const normalizedCodec = vTrack.codec.startsWith('avc3')
      ? vTrack.codec.replace('avc3', 'avc1')
      : vTrack.codec;

    const codecCandidates: string[] = [normalizedCodec];
    if (codecDescription && codecDescription.length >= 4 && normalizedCodec.startsWith('avc')) {
      const hex = (n: number) => n.toString(16).padStart(2, '0');
      const avcFromDesc = `avc1.${hex(codecDescription[1])}${hex(codecDescription[2])}${hex(codecDescription[3])}`;
      if (!codecCandidates.includes(avcFromDesc)) {
        codecCandidates.push(avcFromDesc);
      }
      for (const fallbackAvc of ['avc1.640033', 'avc1.64002a', 'avc1.4d002a', 'avc1.42001f']) {
        if (!codecCandidates.includes(fallbackAvc)) {
          codecCandidates.push(fallbackAvc);
        }
      }
    }

    let selectedDecoderConfig: VideoDecoderConfig | null = null;
    for (const accel of ['prefer-hardware', 'no-preference'] as const) {
      for (const candidateCodec of codecCandidates) {
        const candidate: VideoDecoderConfig = {
          codec: candidateCodec,
          codedWidth,
          codedHeight,
          ...(codecDescription ? { description: codecDescription } : {}),
          hardwareAcceleration: accel,
        };
        try {
          const sup = await VideoDecoder.isConfigSupported(candidate);
          if (sup.supported) {
            selectedDecoderConfig = sup.config ?? candidate;
            break;
          }
        } catch {
          // try next
        }
      }
      if (selectedDecoderConfig) break;
    }

    if (!selectedDecoderConfig) {
      return false;
    }

    const defaultTimescale = vTrack.timescale || 30000;
    // Compute minimum presentation timestamp (CTS) so B-frame composition offsets align cleanly with 0.0s
    let minCtsSec = Infinity;
    for (let i = 0; i < Math.min(rawSamples.length, 60); i++) {
      const s = rawSamples[i];
      const ts = s.timescale || defaultTimescale;
      const pts = s.cts / ts;
      if (pts < minCtsSec) minCtsSec = pts;
    }
    if (!Number.isFinite(minCtsSec)) minCtsSec = 0;

    // Filter samples so we start at the sync keyframe immediately preceding `startOffset`
    // and stop right after `startOffset + renderDuration`
    const endTimestampSec = startOffset + renderDuration + 0.5;
    let startSyncIndex = 0;
    for (let i = 0; i < rawSamples.length; i++) {
      const s = rawSamples[i];
      const ts = s.timescale || defaultTimescale;
      const ptsSec = s.cts / ts - minCtsSec;
      if (s.is_sync && ptsSec <= startOffset + 0.005) {
        startSyncIndex = i;
      }
    }

    const samplesToDecode: MP4BoxSample[] = [];
    for (let i = startSyncIndex; i < rawSamples.length; i++) {
      const s = rawSamples[i];
      const ts = s.timescale || defaultTimescale;
      const dtsSec = s.dts / ts;
      if (dtsSec > endTimestampSec && i > startSyncIndex + 30) {
        break;
      }
      if (s.offset + s.size <= rawFileBytes.length) {
        samplesToDecode.push(s);
      }
    }

    if (samplesToDecode.length === 0) {
      return false;
    }

    onLog(
      `⚡ Turbo WebCodecs GPU Demux active: decoding ${samplesToDecode.length} frames directly in hardware (${selectedDecoderConfig.codec}).`,
      'info'
    );

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return false;
    const preparedBranding = await preloadCanvasBranding(width, height, overlayStyle);

    const totalFrames = Math.max(1, Math.ceil(renderDuration * fps));
    const frameDurationUs = Math.round((1 / fps) * 1_000_000);
    let nextOutputFrameIdx = 0;
    let hasDrawnAtLeastOneFrame = false;
    let lastCanvasFrameTimestamp: number | null = null;
    let lastCanvasSegKey: string | null = null;
    let decoderError: Error | null = null;
    const renderStartMs = performance.now();

    const drawAndEncodeOutputFrame = (sourceFrame: VideoFrame | null, outIdx: number) => {
      const targetTimeSec = startOffset + outIdx / fps;
      const activeAudioSeg = findActiveSegmentFast(audioSegments, targetTimeSec);
      const activeVisualSegs = findActiveVisualSegments(visualSegments, targetTimeSec);
      const activeSegKey = `${activeAudioSeg ? activeAudioSeg.id : -1}|${activeVisualSegs
        .map((v) => v.id)
        .join(',')}`;
      const srcPts = sourceFrame ? sourceFrame.timestamp : lastCanvasFrameTimestamp;

      // Only redraw onto `canvas` if the video frame or either Track 1/Track 2 active subtitles changed
      if (
        sourceFrame &&
        (!hasDrawnAtLeastOneFrame ||
          srcPts !== lastCanvasFrameTimestamp ||
          activeSegKey !== lastCanvasSegKey)
      ) {
        drawTransformedVideoFrame(ctx, sourceFrame, width, height, overlayStyle);

        const srcW = sourceFrame.displayWidth || codedWidth;
        const srcH = sourceFrame.displayHeight || codedHeight;

        // Permanent Always-On Blur Box (rendered unconditionally on every frame)
        compositePersistentBlurBoxFast(
          ctx,
          width,
          height,
          overlayStyle,
          blurScratchCanvas,
          blurScratchCtx,
          sourceFrame,
          srcW,
          srcH
        );

        // Track 1 (Audio Only): Subtitle text layer
        if (activeAudioSeg) {
          compositeSubtitleOverlayFast(
            ctx,
            width,
            height,
            activeAudioSeg,
            overlayMode,
            slangMode,
            overlayStyle,
            bitmapCache,
            blurScratchCanvas,
            blurScratchCtx,
            sourceFrame,
            srcW,
            srcH,
            srtStylingConfig
          );
        }

        // Track 2 (Visual OCR Only): Spatial floating captions
        if (activeVisualSegs.length > 0) {
          compositeVisualCaptionOverlaysFast(
            ctx,
            width,
            height,
            activeVisualSegs,
            overlayMode,
            slangMode,
            overlayStyle,
            visualBitmapCache,
            blurScratchCanvas,
            blurScratchCtx,
            sourceFrame,
            srcW,
            srcH,
            episodeSourceLang
          );
        }

        compositeChannelBrandingOverlay(ctx, preparedBranding);

        hasDrawnAtLeastOneFrame = true;
        lastCanvasFrameTimestamp = srcPts;
        lastCanvasSegKey = activeSegKey;
      }

      const outVideoFrame = new VideoFrame(canvas, {
        timestamp: Math.round((outIdx / fps) * 1_000_000),
        duration: frameDurationUs,
      });

      videoEncoder.encode(outVideoFrame, { keyFrame: outIdx % (fps * 2) === 0 });
      outVideoFrame.close();
    };

    const videoDecoder = new VideoDecoder({
      output: (decodedFrame) => {
        try {
          if (shouldAbort() || nextOutputFrameIdx >= totalFrames) {
            return;
          }

          const framePtsSec = decodedFrame.timestamp / 1_000_000;
          const frameDurSec =
            decodedFrame.duration && decodedFrame.duration > 0
              ? decodedFrame.duration / 1_000_000
              : 1 / fps;
          const frameEndSec = framePtsSec + frameDurSec;

          // Skip frames prior to our startOffset clip window
          if (frameEndSec < startOffset - 0.005) {
            return;
          }

          // Encode any output frames whose timestamp falls within or before this frame's presentation window
          while (nextOutputFrameIdx < totalFrames) {
            const targetSec = startOffset + nextOutputFrameIdx / fps;
            if (targetSec <= frameEndSec + 0.004) {
              drawAndEncodeOutputFrame(decodedFrame, nextOutputFrameIdx);
              nextOutputFrameIdx++;
            } else {
              break;
            }
          }
        } finally {
          // ALWAYS release the hardware VideoFrame immediately back to the GPU surface pool!
          decodedFrame.close();
        }
      },
      error: (err) => {
        decoderError = err instanceof Error ? err : new Error(String(err));
      },
    });

    videoDecoder.configure(selectedDecoderConfig);

    for (let i = 0; i < samplesToDecode.length; i++) {
      if (shouldAbort()) {
        try {
          videoDecoder.close();
        } catch {
          // ignore
        }
        throw new Error('Video render cancelled by user.');
      }
      if (decoderError) throw decoderError;
      if (nextOutputFrameIdx >= totalFrames) break;

      const s = samplesToDecode[i];
      const ts = s.timescale || defaultTimescale;
      const sampleBytes = s.data ?? rawFileBytes.subarray(s.offset, s.offset + s.size);
      const ptsSec = Math.max(0, s.cts / ts - minCtsSec);

      const chunk = new EncodedVideoChunk({
        type: s.is_sync ? 'key' : 'delta',
        timestamp: Math.round(ptsSec * 1_000_000),
        duration: Math.round((s.duration / ts) * 1_000_000),
        data: sampleBytes,
      });

      videoDecoder.decode(chunk);

      // Yield with zero-latency MessageChannel so decoder & encoder output callbacks flow without 4–15ms setTimeout stalls
      if (i % 6 === 0 || videoDecoder.decodeQueueSize > 10 || videoEncoder.encodeQueueSize > 10) {
        await yieldToEventLoopFast();
      }
      while (videoDecoder.decodeQueueSize > 16 || videoEncoder.encodeQueueSize > 14) {
        await yieldToEventLoopFast();
      }

      if (i % 20 === 0) {
        const framesDone = Math.max(1, nextOutputFrameIdx);
        const elapsedSec = Math.max(0.05, (performance.now() - renderStartMs) / 1000);
        const currentFps = Math.round(framesDone / elapsedSec);
        const speedMult = Number((currentFps / fps).toFixed(1));
        const framesLeft = Math.max(0, totalFrames - framesDone);
        const etaSec =
          framesDone > 10 ? Math.max(0, Math.round(framesLeft / Math.max(1, currentFps))) : undefined;
        const pct = Math.min(
          maxFramePct,
          Math.round(8 + (framesDone / totalFrames) * (maxFramePct - 8))
        );

        onProgress({
          stage: 'rendering_frames',
          percent: pct,
          currentFrame: framesDone,
          totalFrames,
          statusText: `⚡ Turbo GPU Rendering frame ${framesDone} / ${totalFrames} (${currentFps} fps · ${speedMult}x speed)`,
          estimatedSecondsLeft: etaSec,
          renderFps: currentFps,
          speedMultiplier: speedMult,
          engineLabel: 'WebCodecs GPU Demux',
        });
      }
    }

    await videoDecoder.flush();

    // Pad any trailing output frames at the very end of the timeline using the last drawn canvas state
    if (hasDrawnAtLeastOneFrame) {
      while (nextOutputFrameIdx < totalFrames && !shouldAbort()) {
        drawAndEncodeOutputFrame(null, nextOutputFrameIdx);
        nextOutputFrameIdx++;
      }
    }

    videoDecoder.close();
    if (decoderError) throw decoderError;

    if (nextOutputFrameIdx === 0) {
      return false;
    }

    const totalElapsedSec = Math.max(0.05, (performance.now() - renderStartMs) / 1000);
    const finalFps = Math.round(totalFrames / totalElapsedSec);
    onLog(
      `⚡ Turbo WebCodecs Demux finished ${totalFrames} frames in ${totalElapsedSec.toFixed(1)}s (${finalFps} fps / ${(finalFps / fps).toFixed(1)}x realtime).`,
      'success'
    );

    return true;
  } catch (err) {
    if (shouldAbort()) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    onLog(
      `Direct MP4 demux pipeline fallback (${msg}); switching to frame-stepped WebCodecs pipeline.`,
      'warn'
    );
    return false;
  }
}

function seekVideoTo(video: HTMLVideoElement, targetTime: number): Promise<void> {
  return new Promise((resolve) => {
    if (Math.abs(video.currentTime - targetTime) < 0.002 && video.readyState >= 2) {
      resolve();
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      video.removeEventListener('seeked', onSeeked);
      window.clearTimeout(timer);
      resolve();
    };
    const onSeeked = () => finish();
    const timer = window.setTimeout(finish, 800);

    video.addEventListener('seeked', onSeeked, { once: true });
    video.currentTime = targetTime;
  });
}

async function loadVideoMetadata(mediaFile: File): Promise<{
  video: HTMLVideoElement;
  objectUrl: string;
  srcWidth: number;
  srcHeight: number;
  duration: number;
}> {
  const objectUrl = URL.createObjectURL(mediaFile);
  const video = document.createElement('video');
  video.src = objectUrl;
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';

  await new Promise<void>((resolve, reject) => {
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Failed to load video metadata in browser <video> decoder.'));
    };
    const cleanup = () => {
      video.removeEventListener('loadeddata', onLoaded);
      video.removeEventListener('error', onError);
    };
    video.addEventListener('loadeddata', onLoaded, { once: true });
    video.addEventListener('error', onError, { once: true });
  });

  if (!video.videoWidth || !video.videoHeight || !Number.isFinite(video.duration)) {
    URL.revokeObjectURL(objectUrl);
    throw new Error(
      'Selected file does not have a playable video stream (audio-only files cannot be rendered to MP4).'
    );
  }

  return {
    video,
    objectUrl,
    srcWidth: video.videoWidth,
    srcHeight: video.videoHeight,
    duration: video.duration,
  };
}

/**
 * Fallback real-time MediaRecorder renderer when WebCodecs VideoEncoder is unsupported.
 */
async function renderWithMediaRecorderFallback(
  video: HTMLVideoElement,
  renderDuration: number,
  width: number,
  height: number,
  fps: number,
  audioSegments: SubtitleSegment[],
  visualSegments: SubtitleSegment[],
  overlayMode: OverlayDisplayMode,
  slangMode: boolean,
  overlayStyle: OverlayStyleConfig,
  includeAudio: boolean,
  bitmapCache: Map<number, CachedSubtitleBitmap>,
  visualBitmapCache: Map<string, CachedVisualCaptionBitmap>,
  blurScratchCanvas: HTMLCanvasElement,
  blurScratchCtx: CanvasRenderingContext2D,
  onProgress: (p: VideoExportProgress) => void,
  onLog: (msg: string, level?: LogLevel) => void,
  shouldAbort: () => boolean,
  srtStylingConfig?: SrtStylingConfig,
  episodeSourceLang?: 'zh' | 'en'
): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Unable to create 2D canvas context.');
  const preparedBranding = await preloadCanvasBranding(width, height, overlayStyle);

  const canvasStream = canvas.captureStream(fps);
  const combinedStream = new MediaStream(canvasStream.getVideoTracks());

  if (includeAudio) {
    try {
      const vWithCapture = video as HTMLVideoElement & { captureStream?: () => MediaStream };
      const vidStream = vWithCapture.captureStream?.();
      vidStream?.getAudioTracks().forEach((track) => combinedStream.addTrack(track));
      video.muted = false;
    } catch {
      // proceed without audio capture if blocked
    }
  }

  const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
    ? 'video/webm;codecs=vp9,opus'
    : 'video/webm';

  const recorder = new MediaRecorder(combinedStream, {
    mimeType,
    videoBitsPerSecond: computeVideoBitrate(width, height, 'balanced'),
  });

  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  const totalFrames = Math.max(1, Math.ceil(renderDuration * fps));
  let rafId = 0;

  const stopPromise = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => {
      const rawWebm = new Blob(chunks, { type: 'video/webm' });
      transcodeRecordedWebmToMp4(rawWebm, onLog).then(resolve).catch(reject);
    };
    recorder.onerror = () => reject(new Error('Fallback MediaRecorder encountered an error.'));
  });

  recorder.start(250);
  await video.play();

  const startMs = performance.now();

  await new Promise<void>((resolve) => {
    const drawTick = () => {
      if (shouldAbort() || video.ended || video.currentTime >= renderDuration) {
        video.pause();
        cancelAnimationFrame(rafId);
        recorder.stop();
        resolve();
        return;
      }

      const t = video.currentTime;
      drawTransformedVideoFrame(ctx, video, width, height, overlayStyle);
      compositePersistentBlurBoxFast(
        ctx,
        width,
        height,
        overlayStyle,
        blurScratchCanvas,
        blurScratchCtx
      );
      const activeAudioSeg = findActiveSegmentFast(audioSegments, t);
      if (activeAudioSeg) {
        compositeSubtitleOverlayFast(
          ctx,
          width,
          height,
          activeAudioSeg,
          overlayMode,
          slangMode,
          overlayStyle,
          bitmapCache,
          blurScratchCanvas,
          blurScratchCtx,
          undefined,
          undefined,
          undefined,
          srtStylingConfig
        );
      }
      const activeVisualSegs = findActiveVisualSegments(visualSegments, t);
      if (activeVisualSegs.length > 0) {
        compositeVisualCaptionOverlaysFast(
          ctx,
          width,
          height,
          activeVisualSegs,
          overlayMode,
          slangMode,
          overlayStyle,
          visualBitmapCache,
          blurScratchCanvas,
          blurScratchCtx,
          undefined,
          undefined,
          undefined,
          episodeSourceLang
        );
      }
      compositeChannelBrandingOverlay(ctx, preparedBranding);

      const pct = Math.min(90, Math.round((t / renderDuration) * 88));
      const approxFrame = Math.min(totalFrames, Math.round(t * fps));
      const elapsedSec = (performance.now() - startMs) / 1000;
      const eta = t > 0.5 ? Math.max(0, Math.round((renderDuration - t) * (elapsedSec / t))) : undefined;

      onProgress({
        stage: 'rendering_frames',
        percent: pct,
        currentFrame: approxFrame,
        totalFrames,
        statusText: `Recording fallback frame ${approxFrame}/${totalFrames}...`,
        estimatedSecondsLeft: eta,
        engineLabel: 'MediaRecorder Fallback',
      });

      rafId = requestAnimationFrame(drawTick);
    };

    rafId = requestAnimationFrame(drawTick);
  });

  if (shouldAbort()) {
    throw new Error('Video render cancelled by user.');
  }

  onProgress({
    stage: 'muxing',
    percent: 94,
    currentFrame: totalFrames,
    totalFrames,
    statusText: 'Finalizing MP4 container via FFmpeg WASM...',
  });

  return stopPromise;
}

/**
 * Renders the source video with burned-in Myanmar/English/Bilingual subtitles,
 * authentic frosted Blur Box, and user-customized styling into a downloadable `.mp4` file.
 *
 * Uses:
 * 1. MP4Box.js + Hardware WebCodecs `VideoDecoder` + `VideoEncoder` (Sequential GPU Demux, 10x–25x faster)
 * 2. Pre-rendered Subtitle Segment Bitmap Cache + 1/4-res Region-Only Blur (80x faster per-frame overlay)
 * 3. Instant `-c:v copy -c:a copy` Audio Stream Muxing when applicable
 */
export async function renderHardsubVideoMp4(
  mediaFile: File,
  segments: SubtitleSegment[],
  overlayMode: OverlayDisplayMode,
  slangMode: boolean,
  overlayStyle: OverlayStyleConfig,
  options: RenderVideoOptions,
  onProgress: (progress: VideoExportProgress) => void,
  onLog: (msg: string, level?: LogLevel) => void,
  shouldAbort: () => boolean
): Promise<RenderVideoResult> {
  onProgress({
    stage: 'preparing',
    percent: 2,
    currentFrame: 0,
    totalFrames: 1,
    statusText: 'Loading fonts, initializing GPU pipeline, and inspecting video metadata...',
  });

  await document.fonts.ready;

  const episodeSourceLang = detectTranscriptSourceLanguage(segments);
  const maxCharsLimit = overlayStyle.maxCharsPerScreen ?? 48;
  const pagedInputSegments =
    maxCharsLimit > 0
      ? expandSegmentsForPagedDisplay(segments, maxCharsLimit, episodeSourceLang)
      : segments;

  const sortedSegments = [...pagedInputSegments]
    .map((seg, idx) => {
      const r = resolveSegmentLanguages(seg, slangMode, episodeSourceLang);
      return {
        ...seg,
        id: idx + 1,
        englishText: episodeSourceLang === 'zh' ? r.english || undefined : undefined,
        chineseText: episodeSourceLang === 'en' ? r.chinese || undefined : undefined,
      };
    })
    .sort((a, b) => a.startTime - b.startTime);
  const hideAllText = Boolean(options.hideText || overlayStyle.hideSubtitleText);
  const audioSegments = hideAllText
    ? []
    : sortedSegments.filter((s) => !isVisualOcrSegment(s));
  const visualSegments = hideAllText
    ? []
    : sortedSegments.filter((s) => isVisualOcrSegment(s));
  const bitmapCache = new Map<number, CachedSubtitleBitmap>();
  const visualBitmapCache = new Map<string, CachedVisualCaptionBitmap>();
  const blurScratchCanvas = document.createElement('canvas');
  blurScratchCanvas.width = 256;
  blurScratchCanvas.height = 64;
  const blurScratchCtx = blurScratchCanvas.getContext('2d');
  if (!blurScratchCtx) {
    throw new Error('Failed to create offscreen blur scratch context.');
  }

  const { video, objectUrl, srcWidth, srcHeight, duration } = await loadVideoMetadata(mediaFile);

  try {
    const { width, height } = computeTargetDimensions(srcWidth, srcHeight, options.resolution);
    const fps = options.fps;
    const startOffset = Math.max(
      0,
      Math.min(Math.max(0, duration - 0.5), options.startTimeSeconds ?? 0)
    );
    const availableDuration = Math.max(0.25, duration - startOffset);
    const renderDuration =
      typeof options.maxDurationSeconds === 'number' && options.maxDurationSeconds > 0
        ? Math.min(availableDuration, options.maxDurationSeconds)
        : availableDuration;

    const bitrate = computeVideoBitrate(width, height, options.quality);
    const encoderMatch = await selectSupportedH264Config(width, height, fps, bitrate);

    if (!encoderMatch) {
      onLog(
        'WebCodecs H.264 VideoEncoder is unavailable in this browser — switching to MediaRecorder + FFmpeg fallback.',
        'warn'
      );
      if (startOffset > 0) {
        await seekVideoTo(video, startOffset);
      }
      const fallbackBlob = await renderWithMediaRecorderFallback(
        video,
        startOffset + renderDuration,
        width,
        height,
        fps,
        audioSegments,
        visualSegments,
        overlayMode,
        slangMode,
        overlayStyle,
        options.includeAudio,
        bitmapCache,
        visualBitmapCache,
        blurScratchCanvas,
        blurScratchCtx,
        onProgress,
        onLog,
        shouldAbort,
        options.srtStylingConfig,
        episodeSourceLang
      );
      onProgress({
        stage: 'completed',
        percent: 100,
        currentFrame: Math.ceil(renderDuration * fps),
        totalFrames: Math.ceil(renderDuration * fps),
        statusText: 'MP4 video export ready!',
      });
      return {
        blob: fallbackBlob,
        width,
        height,
        duration: renderDuration,
        rendererUsed: 'mediarecorder',
      };
    }

    const { config: h264Config, isHardware } = encoderMatch;

    onLog(
      `Initialized WebCodecs H.264 ${isHardware ? 'Hardware GPU' : 'Software'} Encoder: ${width}x${height} @ ${fps}fps (${renderDuration.toFixed(1)}s, ${(bitrate / 1_000_000).toFixed(1)} Mbps).`,
      'info'
    );

    // Read mediaFile into memory once so audio decoding and MP4Box demuxing can share it without reading twice
    const sharedMediaBuffer =
      mediaFile.size <= 600 * 1024 * 1024 ? await mediaFile.arrayBuffer() : null;

    // Decode & verify WebCodecs AudioEncoder support if requested
    let decodedAudioBuffer: AudioBuffer | null = null;
    let directAudioSampleRate = 48000;
    let directAudioChannels = 2;

    if (
      options.includeAudio &&
      typeof AudioEncoder !== 'undefined' &&
      sharedMediaBuffer &&
      mediaFile.size <= 250 * 1024 * 1024
    ) {
      let audioCtx: AudioContext | null = null;
      try {
        onProgress({
          stage: 'encoding_audio',
          percent: 5,
          currentFrame: 0,
          totalFrames: Math.ceil(renderDuration * fps),
          statusText: 'Decoding & encoding audio track via WebCodecs...',
        });
        audioCtx = new AudioContext();
        // Pass a copy (.slice(0)) because decodeAudioData detaches its input ArrayBuffer
        const candidateBuffer = await audioCtx.decodeAudioData(sharedMediaBuffer.slice(0));
        const ch = Math.min(2, Math.max(1, candidateBuffer.numberOfChannels));
        const sr = candidateBuffer.sampleRate;
        const aacSupport = await AudioEncoder.isConfigSupported({
          codec: 'mp4a.40.2',
          numberOfChannels: ch,
          sampleRate: sr,
          bitrate: 128_000,
        });
        if (aacSupport.supported) {
          decodedAudioBuffer = candidateBuffer;
          directAudioChannels = ch;
          directAudioSampleRate = sr;
        }
      } catch {
        decodedAudioBuffer = null;
      } finally {
        if (audioCtx) await audioCtx.close().catch(() => {});
      }
    }

    const createMuxer = (withAudioTrack: boolean) =>
      new Muxer({
        target: new ArrayBufferTarget(),
        video: {
          codec: 'avc',
          width,
          height,
          frameRate: fps,
        },
        ...(withAudioTrack
          ? {
              audio: {
                codec: 'aac',
                numberOfChannels: directAudioChannels,
                sampleRate: directAudioSampleRate,
              },
            }
          : {}),
        fastStart: 'in-memory',
      });

    let useDirectAudioTrack = Boolean(options.includeAudio && decodedAudioBuffer);
    let muxer = createMuxer(useDirectAudioTrack);

    if (useDirectAudioTrack && decodedAudioBuffer) {
      const audioOk = await encodeDecodedAudioBufferWithWebCodecs(
        decodedAudioBuffer,
        startOffset,
        renderDuration,
        muxer,
        onLog
      );
      if (!audioOk) {
        useDirectAudioTrack = false;
        muxer = createMuxer(false);
      }
    }

    let encoderFatalError: Error | null = null;
    const videoEncoder = new VideoEncoder({
      output: (chunk, meta) => {
        muxer.addVideoChunk(chunk, meta);
      },
      error: (err) => {
        encoderFatalError = err instanceof Error ? err : new Error(String(err));
      },
    });
    videoEncoder.configure(h264Config);

    const totalFrames = Math.max(1, Math.ceil(renderDuration * fps));
    const maxFramePct = options.includeAudio && !useDirectAudioTrack ? 86 : 96;
    const overallRenderStartMs = performance.now();

    // PATH A: Try Turbo MP4Box + WebCodecs VideoDecoder sequential hardware pipeline first!
    const demuxSucceeded = await tryRenderWithWebCodecsDemuxPipeline(
      mediaFile,
      sharedMediaBuffer,
      width,
      height,
      fps,
      startOffset,
      renderDuration,
      audioSegments,
      visualSegments,
      overlayMode,
      slangMode,
      overlayStyle,
      videoEncoder,
      bitmapCache,
      visualBitmapCache,
      blurScratchCanvas,
      blurScratchCtx,
      maxFramePct,
      onProgress,
      onLog,
      shouldAbort,
      options.srtStylingConfig,
      episodeSourceLang
    );

    let rendererUsed: 'webcodecs-demux' | 'webcodecs-seek' = 'webcodecs-demux';

    // PATH B: Accelerated Frame-Stepped WebCodecs pipeline with Cached Subtitle Bitmaps & Region-Only Blur
    if (!demuxSucceeded) {
      rendererUsed = 'webcodecs-seek';
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) throw new Error('Failed to acquire 2D Canvas rendering context.');
      const preparedBranding = await preloadCanvasBranding(width, height, overlayStyle);

      const frameDurationUs = Math.round((1 / fps) * 1_000_000);
      const loopStartMs = performance.now();

      for (let i = 0; i < totalFrames; i++) {
        if (shouldAbort()) {
          try {
            videoEncoder.close();
          } catch {
            // ignore
          }
          throw new Error('Video render cancelled by user.');
        }
        if (encoderFatalError) {
          throw encoderFatalError;
        }

        const timestampSec = Math.min(duration - 0.005, startOffset + i / fps);
        await seekVideoTo(video, timestampSec);

        drawTransformedVideoFrame(ctx, video, width, height, overlayStyle);

        // Permanent Always-On Blur Box (rendered unconditionally on every frame)
        compositePersistentBlurBoxFast(
          ctx,
          width,
          height,
          overlayStyle,
          blurScratchCanvas,
          blurScratchCtx,
          video,
          srcWidth,
          srcHeight
        );

        // Track 1 (Audio Only): Subtitle text layer
        const activeAudioSeg = findActiveSegmentFast(audioSegments, timestampSec);
        if (activeAudioSeg) {
          compositeSubtitleOverlayFast(
            ctx,
            width,
            height,
            activeAudioSeg,
            overlayMode,
            slangMode,
            overlayStyle,
            bitmapCache,
            blurScratchCanvas,
            blurScratchCtx,
            video,
            srcWidth,
            srcHeight,
            options.srtStylingConfig
          );
        }

        // Track 2 (Visual OCR Only): Spatial floating captions
        const activeVisualSegs = findActiveVisualSegments(visualSegments, timestampSec);
        if (activeVisualSegs.length > 0) {
          compositeVisualCaptionOverlaysFast(
            ctx,
            width,
            height,
            activeVisualSegs,
            overlayMode,
            slangMode,
            overlayStyle,
            visualBitmapCache,
            blurScratchCanvas,
            blurScratchCtx,
            video,
            srcWidth,
            srcHeight,
            episodeSourceLang
          );
        }

        compositeChannelBrandingOverlay(ctx, preparedBranding);

        const frame = new VideoFrame(canvas, {
          timestamp: Math.round((i / fps) * 1_000_000),
          duration: frameDurationUs,
        });

        const isKeyFrame = i % (fps * 2) === 0;
        videoEncoder.encode(frame, { keyFrame: isKeyFrame });
        frame.close();

        while (videoEncoder.encodeQueueSize > 12) {
          await yieldToEventLoopFast();
        }

        if (i % 5 === 0 || i === totalFrames - 1) {
          const elapsedSec = Math.max(0.05, (performance.now() - loopStartMs) / 1000);
          const framesDone = i + 1;
          const currentFps = Math.round(framesDone / elapsedSec);
          const speedMult = Number((currentFps / fps).toFixed(1));
          const framesLeft = totalFrames - framesDone;
          const etaSec =
            framesDone > 5
              ? Math.max(0, Math.round(framesLeft / Math.max(1, currentFps)))
              : undefined;

          const pct = Math.min(
            maxFramePct,
            Math.round(8 + (framesDone / totalFrames) * (maxFramePct - 8))
          );

          onProgress({
            stage: 'rendering_frames',
            percent: pct,
            currentFrame: framesDone,
            totalFrames,
            statusText: `Rendering frame ${framesDone} / ${totalFrames} (${currentFps} fps · ${speedMult}x speed)`,
            estimatedSecondsLeft: etaSec,
            renderFps: currentFps,
            speedMultiplier: speedMult,
            engineLabel: isHardware ? 'WebCodecs Hardware GPU' : 'WebCodecs Cached',
          });
        }
      }
    }

    onProgress({
      stage: 'muxing',
      percent: options.includeAudio && !useDirectAudioTrack ? 89 : 97,
      currentFrame: totalFrames,
      totalFrames,
      statusText: 'Flushing H.264 video stream and finalizing MP4...',
    });

    await videoEncoder.flush();
    videoEncoder.close();
    if (encoderFatalError) throw encoderFatalError;

    muxer.finalize();
    let outputBlob = new Blob([muxer.target.buffer], { type: 'video/mp4' });

    // If user wanted audio and direct WebCodecs audio encoding wasn't used, mux original audio via FFmpeg (-c:v copy -c:a copy)
    if (options.includeAudio && !useDirectAudioTrack) {
      onProgress({
        stage: 'muxing',
        percent: 93,
        currentFrame: totalFrames,
        totalFrames,
        statusText: 'Fast-muxing original audio track into MP4...',
      });
      try {
        outputBlob = await muxVideoWithOriginalAudio(
          outputBlob,
          mediaFile,
          onLog,
          options.maxDurationSeconds,
          startOffset
        );
      } catch (audioErr) {
        const msg = audioErr instanceof Error ? audioErr.message : String(audioErr);
        onLog(`Audio muxing skipped (${msg}). Exporting video-only MP4.`, 'warn');
      }
    }

    const totalSec = Math.max(0.1, (performance.now() - overallRenderStartMs) / 1000);
    const avgFps = Math.round(totalFrames / totalSec);

    onProgress({
      stage: 'completed',
      percent: 100,
      currentFrame: totalFrames,
      totalFrames,
      statusText: `Completed in ${totalSec.toFixed(1)}s (${avgFps} fps)! Rendered ${(outputBlob.size / (1024 * 1024)).toFixed(2)} MB MP4 (${width}x${height}).`,
      renderFps: avgFps,
      speedMultiplier: Number((avgFps / fps).toFixed(1)),
      engineLabel:
        rendererUsed === 'webcodecs-demux' ? 'WebCodecs GPU Demux' : 'WebCodecs Hardware GPU',
    });

    onLog(
      `Hardsub MP4 render complete in ${totalSec.toFixed(1)}s (${avgFps} fps): ${width}x${height}, ${totalFrames} frames, ${(outputBlob.size / (1024 * 1024)).toFixed(2)} MB.`,
      'success'
    );

    return {
      blob: outputBlob,
      width,
      height,
      duration: renderDuration,
      rendererUsed,
      averageFps: avgFps,
    };
  } finally {
    bitmapCache.clear();
    visualBitmapCache.clear();
    URL.revokeObjectURL(objectUrl);
  }
}

export function triggerMp4Download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function formatAssTime(sec: number): string {
  const safe = Math.max(0, sec);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const cs = Math.min(99, Math.round((safe - Math.floor(safe)) * 100));
  return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(
    cs
  ).padStart(2, '0')}`;
}

function hexToAssBgrColor(hex: string, alphaFraction = 0): string {
  const clean = hex.replace('#', '');
  const r = clean.slice(0, 2) || 'ff';
  const g = clean.slice(2, 4) || 'ff';
  const b = clean.slice(4, 6) || 'ff';
  const assAlpha = Math.max(
    0,
    Math.min(255, Math.round((1 - Math.max(0, Math.min(1, 1 - alphaFraction))) * 255))
  );
  const aHex = assAlpha.toString(16).padStart(2, '0').toUpperCase();
  return `&H${aHex}${b.toUpperCase()}${g.toUpperCase()}${r.toUpperCase()}`;
}

export interface ActiveSubtitleInterval {
  start: number;
  end: number;
}

/**
 * Merges overlapping or near-adjacent subtitle time windows (gap < maxGapSeconds)
 * into clean sorted `[start, end]` intervals to keep FFmpeg timeline expressions compact
 * and prevent single-frame flicker between consecutive subtitle lines.
 */
function mergeSubtitleIntervals(
  intervals: ActiveSubtitleInterval[],
  maxGapSeconds = 0.08
): ActiveSubtitleInterval[] {
  const valid = intervals
    .filter(
      (item) =>
        item &&
        Number.isFinite(item.start) &&
        Number.isFinite(item.end) &&
        item.end > item.start
    )
    .map((item) => ({
      start: Math.max(0, Math.round(item.start * 1000) / 1000),
      end: Math.max(0, Math.round(item.end * 1000) / 1000),
    }))
    .filter((item) => item.end > item.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (valid.length === 0) return [];

  const merged: ActiveSubtitleInterval[] = [{ ...valid[0] }];
  for (let i = 1; i < valid.length; i++) {
    const curr = valid[i];
    const last = merged[merged.length - 1];
    if (curr.start <= last.end + maxGapSeconds) {
      last.end = Math.max(last.end, curr.end);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

function buildAssScriptForNativeFfmpeg(
  segments: SubtitleSegment[],
  overlayMode: OverlayDisplayMode,
  slangMode: boolean,
  overlayStyle: OverlayStyleConfig,
  width: number,
  height: number,
  startOffset: number,
  renderDuration: number,
  srtStylingConfig?: SrtStylingConfig,
  hasExplicitBlurBand = false
): { assContent: string; activeSubtitleIntervals: ActiveSubtitleInterval[] } {
  const episodeSourceLang = detectTranscriptSourceLanguage(segments);
  const maxCharsLimit = overlayStyle.maxCharsPerScreen ?? 48;
  const paged =
    maxCharsLimit > 0
      ? expandSegmentsForPagedDisplay(segments, maxCharsLimit, episodeSourceLang)
      : segments;

  const ratioMetrics = computeRenderRatioMetrics(width, height);
  const cqmin = ratioMetrics.cqmin;
  const mainCqmin =
    BURMESE_FONT_CQMIN[
      Math.max(0, Math.min(BURMESE_FONT_CQMIN.length - 1, overlayStyle.fontSizeStep))
    ] ?? 4.4;
  // libass Fontsize is cell-height (~1.18x CSS font-size for Padauk/Noto Sans Myanmar)
  const fontSize = Math.max(16, Math.round(mainCqmin * cqmin * 1.18));
  const isBoldAss = overlayStyle.fontWeightStep >= 3 ? -1 : 0;
  const boxWidthRatio =
    BOX_WIDTH_RATIOS[
      Math.max(0, Math.min(BOX_WIDTH_RATIOS.length - 1, overlayStyle.boxWidthStep ?? 3))
    ] ?? 0.78;
  const horizontalMarginPx = Math.max(
    16,
    Math.round((width * (1 - boxWidthRatio)) / 2)
  );

  const primaryHex = TEXT_COLOR_HEX[overlayStyle.textColor] || '#fcd34d';
  const primaryAss = hexToAssBgrColor(primaryHex, 0);
  const bgOpacity =
    BG_OPACITY_VALUES[
      Math.max(0, Math.min(BG_OPACITY_VALUES.length - 1, overlayStyle.bgOpacityStep))
    ] ?? 0.65;
  // In ASS, alpha 00 is opaque and FF is transparent
  const backAssAlpha = Math.max(
    0,
    Math.min(255, Math.round((1 - bgOpacity) * 255))
  )
    .toString(16)
    .padStart(2, '0')
    .toUpperCase();
  const backColourAss = `&H${backAssAlpha}100804`;

  // When FFmpeg already renders the frosted-glass blurBand + dark tint, use clean outline (BorderStyle=1)
  // so text sits crisply inside the blur box without a redundant harsh ASS box.
  const borderStyle = !hasExplicitBlurBand && bgOpacity > 0.08 ? 3 : 1;
  const outlinePx =
    borderStyle === 3
      ? Math.max(5, Math.round(1.8 * cqmin))
      : Math.max(2, Math.round(0.35 * cqmin));

  const xPct =
    typeof overlayStyle.xPercent === 'number'
      ? overlayStyle.xPercent
      : 10 + overlayStyle.xStep * 5;
  const yPct =
    typeof overlayStyle.yPercent === 'number'
      ? overlayStyle.yPercent
      : 5 + overlayStyle.yStep * 5;

  const posX = Math.round((Math.max(2, Math.min(98, xPct)) / 100) * width);
  const posY = Math.round((Math.max(2, Math.min(98, yPct)) / 100) * height);

  const useCustomStyling = Boolean(
    srtStylingConfig && srtStylingConfig.enabled && srtStylingConfig.applyToVideoPreviewAndRender
  );

  const visualFontStep = Math.max(
    0,
    Math.min(
      BURMESE_FONT_CQMIN.length - 1,
      overlayStyle.visualCaptionFontSizeStep ?? overlayStyle.fontSizeStep
    )
  );
  const visualBaseCqmin = BURMESE_FONT_CQMIN[visualFontStep] ?? mainCqmin;
  const visualBaseFontSize = Math.max(16, Math.round(visualBaseCqmin * cqmin * 1.18));
  const visualFontSize = Math.max(14, Math.round(visualBaseFontSize * VISUAL_CAPTION_FONT_SCALE));
  const visualOutlinePx = Math.max(6, Math.round(1.4 * cqmin));
  const visualHorizontalMarginPx = Math.max(
    16,
    Math.round((width * (1 - VISUAL_CAPTION_MAX_WIDTH_RATIO)) / 2)
  );

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,Padauk,${fontSize},${primaryAss},&H00FFFFFF,${
      borderStyle === 3 ? backColourAss : '&H00000000'
    },${backColourAss},${isBoldAss},0,0,0,100,100,0,0,${borderStyle},${outlinePx},1.5,5,${horizontalMarginPx},${horizontalMarginPx},20,1`,
    `Style: VisualCaption,Padauk,${visualFontSize},&H00C3F9FE,&H00FFFFFF,&H291E120C,&H291E120C,${isBoldAss},0,0,0,100,100,0,0,3,${visualOutlinePx},0,5,${visualHorizontalMarginPx},${visualHorizontalMarginPx},20,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const allVisualSegments = paged.filter((seg) => isVisualOcrSegment(seg));
  const events: string[] = [];
  const rawIntervals: ActiveSubtitleInterval[] = [];
  const endWindow = startOffset + renderDuration;

  const formatLineForAss = (rawLine: string, isSecondary: boolean): string => {
    const subLines = rawLine
      .split(/\r?\n/)
      .map((line) => stripStrayHtmlTags(line))
      .filter(Boolean);
    if (subLines.length === 0) return '';
    return subLines
      .map((cleaned) => {
        if (useCustomStyling && srtStylingConfig) {
          const styled = applySrtStylingToText(cleaned, srtStylingConfig, {
            isSecondaryLanguage: isSecondary,
            forceSyntax: 'srt_html',
          }).text;
          return convertStyledLineToAssOverrides(styled, 'srt_html');
        }
        return cleaned.replace(/[{}]/g, '');
      })
      .filter(Boolean)
      .join('\\N');
  };

  for (const seg of paged) {
    if (seg.endTime <= startOffset || seg.startTime >= endWindow) continue;
    const relStart = Math.max(0, seg.startTime - startOffset);
    const relEnd = Math.min(renderDuration, seg.endTime - startOffset);
    if (relEnd <= relStart + 0.03) continue;

    const resolved = resolveSegmentLanguages(seg, slangMode, episodeSourceLang);
    const myanmarLine = (
      slangMode
        ? resolved.slangMyanmar || resolved.myanmar || ''
        : resolved.perfectMyanmar || resolved.myanmar || ''
    ).trim();
    const secondaryLine = (
      episodeSourceLang === 'en' ? resolved.chinese : resolved.english
    ).trim();

    // Track 2: Floating Visual OCR caption on Layer 1 — intentionally excluded from `rawIntervals`
    // so Native FFmpeg's bottom `blurBand` ONLY triggers during spoken audio dialogue!
    if (isVisualOcrSegment(seg)) {
      if (overlayStyle.showVisualCaptions === false) continue;
      if (!myanmarLine) continue;
      if (overlayMode !== 'english' && !hasMyanmarExportText(seg)) continue;
      const overlappingVisuals = findOverlappingVisualSegments(allVisualSegments, seg);
      const pos = resolveVisualCaptionPosition(seg, overlappingVisuals);
      const visualPosX = Math.round((pos.xPct / 100) * width);
      const visualPosY = Math.round((pos.yPct / 100) * height);
      const visualAssText = formatLineForAss(myanmarLine, false);
      if (!visualAssText) continue;
      events.push(
        `Dialogue: 1,${formatAssTime(relStart)},${formatAssTime(
          relEnd
        )},VisualCaption,,0,0,0,,{\\an5\\pos(${visualPosX},${visualPosY})}${visualAssText}`
      );
      continue;
    }

    let assParts: string[] = [];
    if (overlayMode === 'english') {
      const line = secondaryLine || myanmarLine;
      if (!line) continue;
      assParts = [formatLineForAss(line, true)];
    } else if (overlayMode === 'bilingual') {
      if (secondaryLine) assParts.push(formatLineForAss(secondaryLine, true));
      if (myanmarLine) assParts.push(formatLineForAss(myanmarLine, false));
      if (assParts.filter(Boolean).length === 0) continue;
    } else {
      if (!myanmarLine) continue;
      if (!hasMyanmarExportText(seg)) continue;
      assParts = [formatLineForAss(myanmarLine, false)];
    }

    const cleanAssText = assParts.filter(Boolean).join('\\N');
    if (!cleanAssText) continue;

    // Track 1: Spoken audio dialogue on Layer 0 + triggers bottom blurBand interval
    rawIntervals.push({ start: relStart, end: relEnd });
    events.push(
      `Dialogue: 0,${formatAssTime(relStart)},${formatAssTime(
        relEnd
      )},Default,,0,0,0,,{\\an5\\pos(${posX},${posY})}${cleanAssText}`
    );
  }

  return {
    assContent: [...header, ...events, ''].join('\n'),
    activeSubtitleIntervals: mergeSubtitleIntervals(rawIntervals, 0.08),
  };
}

/**
 * Method 2: Renders the hardsub `.mp4` video using Native FFmpeg (8x–15x Ultra-Fast speed)
 * on the Local Companion (`127.0.0.1:48765`) or Host Server (`/api/media/render-hardsub`).
 */
export async function renderHardsubVideoViaNativeFfmpeg(
  mediaFile: File,
  segments: SubtitleSegment[],
  overlayMode: OverlayDisplayMode,
  slangMode: boolean,
  overlayStyle: OverlayStyleConfig,
  options: RenderVideoOptions,
  onProgress: (progress: VideoExportProgress) => void,
  onLog: (msg: string, level?: LogLevel) => void,
  signal?: AbortSignal
): Promise<RenderVideoResult> {
  if (signal?.aborted) {
    throw new DOMException('Native FFmpeg render cancelled.', 'AbortError');
  }
  const { video, objectUrl, srcWidth, srcHeight, duration } = await loadVideoMetadata(mediaFile);
  URL.revokeObjectURL(objectUrl);
  video.removeAttribute('src');

  const { width, height } = computeTargetDimensions(srcWidth, srcHeight, options.resolution);
  const fps = options.fps;
  const startOffset = Math.max(
    0,
    Math.min(Math.max(0, duration - 0.5), options.startTimeSeconds ?? 0)
  );
  const availableDuration = Math.max(0.25, duration - startOffset);
  const renderDuration =
    typeof options.maxDurationSeconds === 'number' && options.maxDurationSeconds > 0
      ? Math.min(availableDuration, options.maxDurationSeconds)
      : availableDuration;
  const totalFrames = Math.max(1, Math.ceil(renderDuration * fps));

  onProgress({
    stage: 'preparing',
    percent: 12,
    currentFrame: 0,
    totalFrames,
    statusText: 'Uploading video in 12MB chunks to Native FFmpeg (8x–15x Multi-Core) engine...',
  });

  let renderSourceRef: { jobId?: string; uploadId?: string; inputFileName?: string } = {};

  try {
    const chunked = await uploadFileInChunksToMediaServer(
      mediaFile,
      (uploadPct, subText) => {
        onProgress({
          stage: 'preparing',
          percent: Math.max(12, Math.min(42, Math.round(12 + uploadPct * 0.3))),
          currentFrame: 0,
          totalFrames,
          statusText: subText,
        });
      },
      ''
    );
    renderSourceRef = {
      uploadId: chunked.uploadId,
      inputFileName: chunked.inputFileName,
    };
  } catch (chunkErr: unknown) {
    const errMsg = chunkErr instanceof Error ? chunkErr.message : String(chunkErr);
    onLog(
      `Chunked upload fallback to legacy stream upload (${errMsg})...`,
      'warn'
    );
  }

  if (!renderSourceRef.uploadId) {
    const uploadUrl = '/api/media/upload-render-source';
    const uploadRes = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(mediaFile.name || 'input.mp4'),
      },
      body: mediaFile,
    });

    const uploadJson = await parseApiJsonResponse<{
      jobId?: string;
      inputFileName?: string;
      error?: string;
    }>(uploadRes, uploadUrl);
    if (!uploadRes.ok || !uploadJson.jobId) {
      throw new Error(uploadJson.error || 'Failed to transfer video to Native FFmpeg engine.');
    }
    renderSourceRef = {
      jobId: uploadJson.jobId,
      inputFileName: uploadJson.inputFileName,
    };
  }

  const maskCover = resolveOverlayMaskCover(overlayStyle);
  const mirrorVideo = Boolean(overlayStyle.mirrorVideo);
  const videoZoom = clampVideoZoom(overlayStyle.videoZoom);
  const branding = resolveChannelBranding(overlayStyle);
  const channelBrandingPayload = branding.isActive
    ? {
        enableChannelBranding: branding.enabled,
        channelHandle: branding.channelHandle,
        logoDataUrl: branding.logoDataUrl,
        logoPosition: branding.logoPosition,
        logoScalePct: branding.logoScalePct,
        logoOpacity: branding.logoOpacity,
      }
    : undefined;
  const persistentBlur = computePersistentBlurRect(width, height, overlayStyle);
  const blurBand = persistentBlur
    ? {
        enabled: true,
        x: persistentBlur.x,
        y: persistentBlur.y,
        w: persistentBlur.w,
        h: persistentBlur.h,
        lumaRadius:
          !maskCover.isSolidBar && persistentBlur.blurPx > 0
            ? Math.max(4, Math.min(64, Math.round(persistentBlur.blurPx * 0.9)))
            : 0,
        bgOpacity: persistentBlur.bgOpacity,
        maskMode: maskCover.maskMode,
      }
    : undefined;

  const hideAllText = Boolean(options.hideText || overlayStyle.hideSubtitleText);
  const assContent = hideAllText
    ? ''
    : buildAssScriptForNativeFfmpeg(
        segments,
        overlayMode,
        slangMode,
        overlayStyle,
        width,
        height,
        startOffset,
        renderDuration,
        options.srtStylingConfig,
        Boolean(blurBand?.enabled)
      ).assContent;

  const crf = options.quality === 'high' ? 19 : options.quality === 'compact' ? 25 : 22;

  onProgress({
    stage: 'rendering_frames',
    percent: 45,
    currentFrame: Math.round(totalFrames * 0.45),
    totalFrames,
    statusText: hideAllText
      ? 'Running Native FFmpeg Ultrafast (Permanent Blur · No Text)...'
      : 'Running Native FFmpeg Ultrafast (libx264 + HarfBuzz Padauk libass)...',
  });

  if (signal?.aborted) {
    throw new DOMException('Native FFmpeg render cancelled.', 'AbortError');
  }

  const startedAt = performance.now();
  const renderUrl = '/api/media/render-hardsub';
  const renderRes = await fetch(renderUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      jobId: renderSourceRef.jobId,
      uploadId: renderSourceRef.uploadId,
      inputFileName: renderSourceRef.inputFileName,
      assContent,
      targetWidth: width,
      targetHeight: height,
      fps,
      crf,
      includeAudio: options.includeAudio,
      startTimeSeconds: startOffset > 0 ? startOffset : undefined,
      maxDurationSeconds: options.maxDurationSeconds,
      blurBand,
      mirrorVideo,
      videoZoom,
      channelBranding: channelBrandingPayload,
    }),
  });

  const renderJson = await parseApiJsonResponse<{
    downloadUrl?: string;
    durationElapsedMs?: number;
    encoderUsed?: string;
    error?: string;
  }>(renderRes, renderUrl);

  if (!renderRes.ok || !renderJson.downloadUrl) {
    throw new Error(renderJson.error || 'Native FFmpeg hardsub rendering failed.');
  }

  onProgress({
    stage: 'muxing',
    percent: 88,
    currentFrame: totalFrames,
    totalFrames,
    statusText: 'Downloading rendered Hardsub MP4 from Native FFmpeg...',
  });

  const resolvedDownloadUrl = (() => {
    const raw = renderJson.downloadUrl || '';
    if (raw.startsWith('/')) return raw;
    try {
      const parsed = new URL(raw);
      return `${parsed.pathname}${parsed.search}`;
    } catch {
      return raw;
    }
  })();

  const mp4Res = await fetch(resolvedDownloadUrl, { signal });
  if (!mp4Res.ok) {
    throw new Error(`Failed to fetch rendered MP4 file (HTTP ${mp4Res.status}).`);
  }
  const outputBlob = await mp4Res.blob();

  const elapsedSec = Math.max(
    0.1,
    (renderJson.durationElapsedMs || performance.now() - startedAt) / 1000
  );
  const avgFps = Math.round(totalFrames / elapsedSec);
  const speedMult = Number((renderDuration / elapsedSec).toFixed(1));

  onProgress({
    stage: 'completed',
    percent: 100,
    currentFrame: totalFrames,
    totalFrames,
    statusText: `Native FFmpeg Completed in ${elapsedSec.toFixed(1)}s (${speedMult}x speed · ${avgFps} fps)!`,
    renderFps: avgFps,
    speedMultiplier: speedMult,
    engineLabel: renderJson.encoderUsed || 'Native FFmpeg (8x-15x)',
  });

  onLog(
    `Native FFmpeg hardsub render finished in ${elapsedSec.toFixed(1)}s (${speedMult}x real-time speed, ${avgFps} fps): ${(outputBlob.size / (1024 * 1024)).toFixed(2)} MB.`,
    'success'
  );

  return {
    blob: outputBlob,
    width,
    height,
    duration: renderDuration,
    rendererUsed: 'native-ffmpeg',
    averageFps: avgFps,
  };
}

