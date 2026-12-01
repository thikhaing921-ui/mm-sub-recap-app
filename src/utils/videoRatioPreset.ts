import { OverlayStyleConfig, SubtitleMaskMode } from '../types/subtitle';

/**
 * Unified WYSIWYG overlay metrics expressed in `cqmin` units (`1 cqmin = Math.min(videoW, videoH) / 100`).
 * Shared identically by:
 *   1. Live HTML5 Video Preview (CSS Container Queries `[container-type:size]` + `cqmin`)
 *   2. Browser WebCodecs / Canvas Hardsub MP4 Renderer
 *   3. Native FFmpeg ASS + BoxBlur Hardsub MP4 Renderer
 * Guarantees 1:1 visual parity across small preview, Cinema Mode, True Fullscreen, and exported MP4.
 */
export const BURMESE_FONT_CQMIN = [3.0, 3.6, 4.4, 5.2, 6.0, 7.0, 8.2, 9.6] as const;
export const SECONDARY_FONT_CQMIN = [2.4, 2.9, 3.4, 4.0, 4.6, 5.4, 6.2, 7.2] as const;
export const BLUR_STRENGTH_CQMIN = [0, 0.8, 1.6, 2.8, 4.4, 6.5, 9.5, 13.5] as const;
export const LEGACY_BG_OPACITY_PCT = [0, 20, 35, 50, 65, 75, 85, 95] as const;
export const BOX_PADDING_CQMIN = [
  { px: 1.6, py: 0.6, radius: 0.8 },
  { px: 2.4, py: 1.0, radius: 1.2 },
  { px: 3.4, py: 1.6, radius: 1.6 },
  { px: 4.8, py: 2.4, radius: 2.2 },
  { px: 6.4, py: 3.2, radius: 2.4 },
  { px: 8.0, py: 4.0, radius: 3.0 },
] as const;
export const BOX_WIDTH_RATIOS = [0.38, 0.52, 0.66, 0.78, 0.88, 0.96] as const;
export const BURMESE_LINE_HEIGHT_RATIO = 1.45;
export const SECONDARY_LINE_HEIGHT_RATIO = 1.35;
export const BILINGUAL_GAP_CQMIN = 0.8;

export type VideoAspectPresetId = '9:16' | '3:4' | '4:5' | '1:1' | '4:3' | '16:9' | '21:9';
export type PreviewRatioSelection = 'auto' | VideoAspectPresetId;
export type VideoOrientation = 'portrait' | 'square' | 'landscape' | 'ultrawide';

export interface VideoAspectPresetMeta {
  id: VideoAspectPresetId;
  labelMy: string;
  labelEn: string;
  shortLabel: string;
  orientation: VideoOrientation;
  numericRatio: number;
  previewContainerClass: string;
  cinemaContainerClass: string;
  /**
   * Visual font-size step adjustment in CSS preview so narrow portrait preview frames
   * match rendered hardsub MP4 proportions 1:1.
   */
  previewFontStepOffset: number;
  /**
   * Auto-fixed layout values for Blur box & Subtitle text tailored to this aspect ratio.
   */
  autoFix: {
    xPercent: number;
    yPercent: number;
    blurXPercent: number;
    blurYPercent: number;
    blurWidthPercent: number;
    blurHeightPercent: number;
    fontSizeStep: number;
    boxPaddingStep: number;
    boxWidthStep: number;
    maxCharsPerScreen: number;
  };
}

export const VIDEO_ASPECT_PRESETS: Record<VideoAspectPresetId, VideoAspectPresetMeta> = {
  '9:16': {
    id: '9:16',
    labelMy: '9:16 ဒေါင်လိုက် (Reels/TikTok)',
    labelEn: '9:16 Vertical (Reels/Shorts)',
    shortLabel: '9:16',
    orientation: 'portrait',
    numericRatio: 9 / 16,
    previewContainerClass: 'aspect-[9/16] w-[min(100%,calc(54vh*0.5625))]',
    cinemaContainerClass: 'aspect-[9/16] w-[min(100%,calc(74vh*0.5625))]',
    previewFontStepOffset: 0,
    autoFix: {
      xPercent: 50,
      yPercent: 78,
      blurXPercent: 50,
      blurYPercent: 78,
      blurWidthPercent: 90,
      blurHeightPercent: 8,
      fontSizeStep: 1,
      boxPaddingStep: 1,
      boxWidthStep: 4,
      maxCharsPerScreen: 28,
    },
  },
  '3:4': {
    id: '3:4',
    labelMy: '3:4 ဒေါင်လိုက် (Portrait)',
    labelEn: '3:4 Portrait',
    shortLabel: '3:4',
    orientation: 'portrait',
    numericRatio: 3 / 4,
    previewContainerClass: 'aspect-[3/4] w-[min(100%,calc(54vh*0.75))]',
    cinemaContainerClass: 'aspect-[3/4] w-[min(100%,calc(74vh*0.75))]',
    previewFontStepOffset: 0,
    autoFix: {
      xPercent: 50,
      yPercent: 81,
      blurXPercent: 50,
      blurYPercent: 81,
      blurWidthPercent: 88,
      blurHeightPercent: 9,
      fontSizeStep: 1,
      boxPaddingStep: 1,
      boxWidthStep: 4,
      maxCharsPerScreen: 32,
    },
  },
  '4:5': {
    id: '4:5',
    labelMy: '4:5 ဒေါင်လိုက် (Social Feed)',
    labelEn: '4:5 Vertical Feed',
    shortLabel: '4:5',
    orientation: 'portrait',
    numericRatio: 4 / 5,
    previewContainerClass: 'aspect-[4/5] w-[min(100%,calc(54vh*0.8))]',
    cinemaContainerClass: 'aspect-[4/5] w-[min(100%,calc(74vh*0.8))]',
    previewFontStepOffset: 0,
    autoFix: {
      xPercent: 50,
      yPercent: 82,
      blurXPercent: 50,
      blurYPercent: 82,
      blurWidthPercent: 88,
      blurHeightPercent: 9,
      fontSizeStep: 1,
      boxPaddingStep: 1,
      boxWidthStep: 4,
      maxCharsPerScreen: 34,
    },
  },
  '1:1': {
    id: '1:1',
    labelMy: '1:1 စတုရန်း (Square)',
    labelEn: '1:1 Square',
    shortLabel: '1:1',
    orientation: 'square',
    numericRatio: 1,
    previewContainerClass: 'aspect-square w-[min(100%,54vh)]',
    cinemaContainerClass: 'aspect-square w-[min(100%,74vh)]',
    previewFontStepOffset: 0,
    autoFix: {
      xPercent: 50,
      yPercent: 84,
      blurXPercent: 50,
      blurYPercent: 84,
      blurWidthPercent: 86,
      blurHeightPercent: 10,
      fontSizeStep: 2,
      boxPaddingStep: 2,
      boxWidthStep: 4,
      maxCharsPerScreen: 38,
    },
  },
  '4:3': {
    id: '4:3',
    labelMy: '4:3 စံနှုန်း (Classic)',
    labelEn: '4:3 Classic',
    shortLabel: '4:3',
    orientation: 'landscape',
    numericRatio: 4 / 3,
    previewContainerClass: 'aspect-[4/3] w-[min(100%,calc(54vh*1.3333))]',
    cinemaContainerClass: 'aspect-[4/3] w-[min(100%,calc(74vh*1.3333))]',
    previewFontStepOffset: 0,
    autoFix: {
      xPercent: 50,
      yPercent: 85,
      blurXPercent: 50,
      blurYPercent: 85,
      blurWidthPercent: 82,
      blurHeightPercent: 10,
      fontSizeStep: 2,
      boxPaddingStep: 2,
      boxWidthStep: 3,
      maxCharsPerScreen: 42,
    },
  },
  '16:9': {
    id: '16:9',
    labelMy: '16:9 အလျားလိုက် (HD/YouTube)',
    labelEn: '16:9 Landscape (HD)',
    shortLabel: '16:9',
    orientation: 'landscape',
    numericRatio: 16 / 9,
    previewContainerClass: 'aspect-video w-[min(100%,calc(54vh*1.7778))]',
    cinemaContainerClass: 'aspect-video w-[min(100%,calc(74vh*1.7778))]',
    previewFontStepOffset: 0,
    autoFix: {
      xPercent: 50,
      yPercent: 85,
      blurXPercent: 50,
      blurYPercent: 86,
      blurWidthPercent: 76,
      blurHeightPercent: 10,
      fontSizeStep: 2,
      boxPaddingStep: 2,
      boxWidthStep: 3,
      maxCharsPerScreen: 48,
    },
  },
  '21:9': {
    id: '21:9',
    labelMy: '21:9 ကျယ်ပြန့် (Ultrawide)',
    labelEn: '21:9 Ultrawide Cinema',
    shortLabel: '21:9',
    orientation: 'ultrawide',
    numericRatio: 21 / 9,
    previewContainerClass: 'aspect-[21/9] w-[min(100%,calc(54vh*2.3333))]',
    cinemaContainerClass: 'aspect-[21/9] w-[min(100%,calc(74vh*2.3333))]',
    previewFontStepOffset: 0,
    autoFix: {
      xPercent: 50,
      yPercent: 85,
      blurXPercent: 50,
      blurYPercent: 86,
      blurWidthPercent: 68,
      blurHeightPercent: 13,
      fontSizeStep: 2,
      boxPaddingStep: 1,
      boxWidthStep: 2,
      maxCharsPerScreen: 56,
    },
  },
};

export const VIDEO_ASPECT_PRESET_LIST: VideoAspectPresetMeta[] = [
  VIDEO_ASPECT_PRESETS['16:9'],
  VIDEO_ASPECT_PRESETS['9:16'],
  VIDEO_ASPECT_PRESETS['4:5'],
  VIDEO_ASPECT_PRESETS['3:4'],
  VIDEO_ASPECT_PRESETS['1:1'],
  VIDEO_ASPECT_PRESETS['4:3'],
  VIDEO_ASPECT_PRESETS['21:9'],
];

/**
 * Classifies arbitrary video pixel dimensions into the closest standard aspect ratio preset.
 */
export function detectVideoAspectPreset(
  width: number,
  height: number
): VideoAspectPresetMeta {
  if (!width || !height || width <= 0 || height <= 0) {
    return VIDEO_ASPECT_PRESETS['16:9'];
  }
  const ratio = width / height;
  if (ratio < 0.66) return VIDEO_ASPECT_PRESETS['9:16'];
  if (ratio < 0.78) return VIDEO_ASPECT_PRESETS['3:4'];
  if (ratio < 0.92) return VIDEO_ASPECT_PRESETS['4:5'];
  if (ratio <= 1.15) return VIDEO_ASPECT_PRESETS['1:1'];
  if (ratio <= 1.5) return VIDEO_ASPECT_PRESETS['4:3'];
  if (ratio <= 1.98) return VIDEO_ASPECT_PRESETS['16:9'];
  return VIDEO_ASPECT_PRESETS['21:9'];
}

/**
 * Builds an auto-fixed OverlayStyleConfig for the given video aspect ratio while
 * preserving the user's chosen text color, blur intensity, opacity, weight, and blur box mode.
 */
export function buildAutoFixedOverlayStyle(
  presetId: VideoAspectPresetId,
  currentStyle: OverlayStyleConfig
): OverlayStyleConfig {
  const preset = VIDEO_ASPECT_PRESETS[presetId] ?? VIDEO_ASPECT_PRESETS['16:9'];
  const cfg = preset.autoFix;

  return {
    ...currentStyle,
    autoFitByRatio: currentStyle.autoFitByRatio ?? true,
    xPercent: cfg.xPercent,
    yPercent: cfg.yPercent,
    xStep: Math.max(0, Math.min(16, Math.round((cfg.xPercent - 10) / 5))),
    yStep: Math.max(0, Math.min(18, Math.round((cfg.yPercent - 5) / 5))),
    blurXPercent: cfg.blurXPercent,
    blurYPercent: cfg.blurYPercent,
    blurWidthPercent: cfg.blurWidthPercent,
    blurHeightPercent: cfg.blurHeightPercent,
    fontSizeStep: cfg.fontSizeStep,
    boxPaddingStep: cfg.boxPaddingStep,
    boxWidthStep: cfg.boxWidthStep,
    maxCharsPerScreen: cfg.maxCharsPerScreen,
  };
}

/**
 * Computes ratio-safe scale multipliers for Hardsub MP4 rendering (both WebCodecs Canvas and Native FFmpeg ASS)
 * using the exact same `cqmin = Math.min(width, height) / 100` coordinate basis as the CSS Preview.
 */
export function computeRenderRatioMetrics(width: number, height: number): {
  preset: VideoAspectPresetMeta;
  isPortrait: boolean;
  isUltrawide: boolean;
  cqmin: number;
  canvasScale: number;
  assScaleFactor: number;
  maxAutoWidthRatio: number;
} {
  const preset = detectVideoAspectPreset(width, height);
  const isPortrait = preset.orientation === 'portrait';
  const isUltrawide = preset.orientation === 'ultrawide';

  // Single Source of Truth: 1 cqmin = 1% of the shorter video dimension (identical to CSS `1cqmin`)
  const cqmin = Math.max(2, Math.min(width, height) / 100);
  const canvasScale = Math.max(0.65, Math.min(width, height) / 400);
  const assScaleFactor = Math.max(0.65, Math.min(width, height) / 360);
  const maxAutoWidthRatio = isPortrait ? 0.96 : isUltrawide ? 0.82 : 0.96;

  return {
    preset,
    isPortrait,
    isUltrawide,
    cqmin,
    canvasScale,
    assScaleFactor,
    maxAutoWidthRatio,
  };
}

/**
 * Clamps centered video zoom factor to 1.00..1.50 (step 0.05).
 */
export function clampVideoZoom(rawZoom?: number): number {
  if (typeof rawZoom !== 'number' || !Number.isFinite(rawZoom)) return 1.0;
  const clamped = Math.max(1.0, Math.min(1.5, rawZoom));
  return Number((Math.round(clamped * 20) / 20).toFixed(2));
}

/**
 * Single source of truth resolving mask mode (`frosted_blur` vs `solid_bar`) and
 * dark tint opacity (0..100%) across CSS Preview, Browser Canvas, and Native FFmpeg.
 */
export function resolveOverlayMaskCover(style: OverlayStyleConfig): {
  maskMode: SubtitleMaskMode;
  darkOpacityPct: number;
  effectiveBgOpacity: number;
  isSolidBar: boolean;
} {
  const maskMode: SubtitleMaskMode =
    style.maskMode === 'solid_bar' ? 'solid_bar' : 'frosted_blur';
  const fallbackPct =
    LEGACY_BG_OPACITY_PCT[
      Math.max(0, Math.min(LEGACY_BG_OPACITY_PCT.length - 1, style.bgOpacityStep ?? 6))
    ] ?? 85;
  const darkOpacityPct =
    typeof style.maskDarkOpacity === 'number' && Number.isFinite(style.maskDarkOpacity)
      ? Math.max(0, Math.min(100, Math.round(style.maskDarkOpacity)))
      : fallbackPct;
  const isSolidBar = maskMode === 'solid_bar';
  const effectiveBgOpacity = isSolidBar
    ? Math.max(0.95, darkOpacityPct / 100)
    : darkOpacityPct / 100;

  return {
    maskMode,
    darkOpacityPct,
    effectiveBgOpacity: Number(effectiveBgOpacity.toFixed(2)),
    isSolidBar,
  };
}
