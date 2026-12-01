import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Clapperboard,
  Download,
  Eye,
  Film,
  Maximize2,
  Minimize2,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Play,
  RotateCcw,
  Scan,
  SkipBack,
  SkipForward,
  Upload,
  Volume2,
  VolumeX,
  Wand2,
} from 'lucide-react';
import {
  BlurBoxMode,
  OverlayDisplayMode,
  OverlayStyleConfig,
  PreviewSourceMode,
  SrtStylingConfig,
  SubtitleSegment,
  UILanguage,
} from '../../types/subtitle';
import { formatSrtTimestamp, stripStrayHtmlTags } from '../../utils/srt';
import {
  PreviewRatioSelection,
  VIDEO_ASPECT_PRESET_LIST,
  VideoAspectPresetMeta,
  VideoAspectPresetId,
  clampVideoZoom,
  detectVideoAspectPreset,
  resolveOverlayMaskCover,
} from '../../utils/videoRatioPreset';
import {
  COLOR_HEX_TO_TEXT_CLASS,
  applySrtStylingToText,
  parseStyledLineToSpans,
} from '../../utils/srtStyling';
import { resolveChannelBranding } from '../../utils/channelBranding';

function renderStyledPreviewOverlayText(
  rawText: string,
  srtStylingConfig?: SrtStylingConfig,
  isSecondary = false
): React.ReactNode {
  if (!rawText) return rawText;
  const cleanedInput = stripStrayHtmlTags(rawText);
  const isLiveCustomStyleActive = Boolean(
    srtStylingConfig?.enabled && srtStylingConfig?.applyToVideoPreviewAndRender
  );
  if (!isLiveCustomStyleActive || !srtStylingConfig) {
    return cleanedInput;
  }
  const styledHtml = applySrtStylingToText(cleanedInput, srtStylingConfig, {
    isSecondaryLanguage: isSecondary,
    forceSyntax: 'srt_html',
  }).text;
  const lines = styledHtml.split('\n');
  return lines.map((line, lineIdx) => {
    const spans = parseStyledLineToSpans(line, 'srt_html');
    return (
      <React.Fragment key={lineIdx}>
        {lineIdx > 0 && <br />}
        {spans.length === 0
          ? stripStrayHtmlTags(line)
          : spans.map((sp, spIdx) => {
              const colorClass = sp.colorHex
                ? COLOR_HEX_TO_TEXT_CLASS[sp.colorHex.toLowerCase()] || 'text-amber-300'
                : '';
              return (
                <span
                  key={spIdx}
                  className={`${sp.bold ? 'font-extrabold' : ''} ${
                    sp.italic ? 'italic' : ''
                  } ${
                    sp.underline ? 'underline underline-offset-2' : ''
                  } ${colorClass}`}
                >
                  {sp.text}
                </span>
              );
            })}
      </React.Fragment>
    );
  });
}
import {
  BLUR_STRENGTH_CLASSES,
  BOX_PADDING_CLASSES,
  BOX_WIDTH_CLASSES,
  BURMESE_FONT_SIZE_CLASSES,
  FONT_SIZE_LABELS,
  FONT_WEIGHT_CLASSES,
  HEIGHT_PCT_CLASSES,
  LEFT_PCT_CLASSES,
  MIN_HEIGHT_PCT_CLASSES,
  ORIGINAL_FONT_SIZE_CLASSES,
  TEXT_COLOR_OPTIONS,
  TOP_PCT_CLASSES,
  VISUAL_CAPTION_FONT_SIZE_CLASSES,
  WIDTH_PCT_CLASSES,
} from './overlayStyleConstants';
import {
  VISUAL_CAPTION_MAX_X_PCT,
  VISUAL_CAPTION_MAX_Y_PCT,
  VISUAL_CAPTION_MIN_X_PCT,
  VISUAL_CAPTION_MIN_Y_PCT,
} from '../../utils/visualCaptionLayout';

export interface ActiveVisualCaptionItem {
  segment: SubtitleSegment;
  myanmar: string;
  secondary: string;
  xPct: number;
  yPct: number;
}

export interface VideoPreviewPlayerProps {
  uiLanguage: UILanguage;
  slangMode: boolean;
  mediaFile: File | null;
  mediaUrl: string | null;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  onSelectMediaFile: (file: File) => void;
  isPlaying: boolean;
  isMuted: boolean;
  currentTime: number;
  duration: number;
  onTimeUpdate: (time: number) => void;
  onDurationChange: (duration: number) => void;
  onPlayingChange: (playing: boolean) => void;
  onTogglePlay: () => void;
  onStepSegment: (direction: -1 | 1) => void;
  onReplaySelectedLine: () => void;
  onTimelineScrub: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onToggleMute: () => void;
  overlayMode: OverlayDisplayMode;
  onChangeOverlayMode: (mode: OverlayDisplayMode) => void;
  overlayStyle: OverlayStyleConfig;
  onUpdateOverlayStyle: (partial: Partial<OverlayStyleConfig>) => void;
  isEnglishSource: boolean;
  secondaryShortLabelMy: string;
  secondaryShortLabelEn: string;
  bilingualTag: string;
  missingEnglishCount: number;
  onEnsureEnglishTranslations: () => void;
  isProcessing: boolean;
  activeTimedSegment: SubtitleSegment | null;
  selectedSegment: SubtitleSegment | null;
  displayedOverlaySegment: SubtitleSegment | null;
  showBottomAudioOverlay: boolean;
  activeVisualCaptions: ActiveVisualCaptionItem[];
  onUpdateVisualCaptionPosition?: (
    segmentId: number,
    position: { xPct: number; yPct: number; nearResolved?: boolean }
  ) => void;
  resolvedOverlay: {
    myanmar: string;
    english: string;
    chinese: string;
    secondary: string;
  } | null;
  pagedOverlay: {
    myanmar: string;
    secondary: string;
    pageIndex: number;
    totalPages: number;
  } | null;
  srtStylingConfig?: SrtStylingConfig;
  videoDimensions: { width: number; height: number } | null;
  onVideoDimensionsChange: (dims: { width: number; height: number } | null) => void;
  previewRatioSelection: PreviewRatioSelection;
  detectedAspectPreset: VideoAspectPresetMeta;
  activeAspectPreset: VideoAspectPresetMeta;
  autoFitByRatioEnabled: boolean;
  onSelectPreviewRatio: (nextRatio: PreviewRatioSelection) => void;
  onApplyRatioAutoFix: (presetId: VideoAspectPresetId, dimLabel?: string) => void;
  leftSlideOpen: boolean;
  onToggleSlide: () => void;
  isCinemaMode: boolean;
  onToggleCinemaMode: () => void;
  onOpenRenderMp4?: () => void;
  onDownloadPrimarySrt?: () => void;
  subtitlesCount?: number;
  previewSourceMode?: PreviewSourceMode;
  hasRenderedRecapOutput?: boolean;
  onChangePreviewSourceMode?: (mode: PreviewSourceMode) => void;
  visualOcrCount?: number;
  cachedUnmergedOcrCount?: number;
  onJumpToNextVisualOcr?: () => void;
  onSyncCachedVisualOcr?: () => void;
  recapBurnedInSubtitles?: boolean;
  recapSubtitleTrackView?: 'original_remapped' | 'recap_script';
  hasRemappedOriginalRecapTrack?: boolean;
  onChangeRecapSubtitleTrackView?: (view: 'original_remapped' | 'recap_script') => void;
}

export const VideoPreviewPlayer: React.FC<VideoPreviewPlayerProps> = ({
  uiLanguage,
  slangMode,
  mediaFile,
  mediaUrl,
  videoRef,
  fileInputRef,
  onSelectMediaFile,
  isPlaying,
  isMuted,
  currentTime,
  duration,
  onTimeUpdate,
  onDurationChange,
  onPlayingChange,
  onTogglePlay,
  onStepSegment,
  onReplaySelectedLine,
  onTimelineScrub,
  onToggleMute,
  overlayMode,
  onChangeOverlayMode,
  overlayStyle,
  onUpdateOverlayStyle,
  isEnglishSource,
  secondaryShortLabelMy,
  secondaryShortLabelEn,
  bilingualTag,
  missingEnglishCount,
  onEnsureEnglishTranslations,
  isProcessing,
  activeTimedSegment,
  selectedSegment,
  displayedOverlaySegment,
  showBottomAudioOverlay,
  activeVisualCaptions,
  onUpdateVisualCaptionPosition,
  resolvedOverlay,
  pagedOverlay,
  srtStylingConfig,
  videoDimensions,
  onVideoDimensionsChange,
  previewRatioSelection,
  detectedAspectPreset,
  activeAspectPreset,
  autoFitByRatioEnabled,
  onSelectPreviewRatio,
  onApplyRatioAutoFix,
  leftSlideOpen,
  onToggleSlide,
  isCinemaMode,
  onToggleCinemaMode,
  onOpenRenderMp4,
  onDownloadPrimarySrt,
  subtitlesCount = 0,
  previewSourceMode = 'original',
  hasRenderedRecapOutput = false,
  onChangePreviewSourceMode,
  visualOcrCount = 0,
  cachedUnmergedOcrCount = 0,
  onJumpToNextVisualOcr,
  onSyncCachedVisualOcr,
  recapBurnedInSubtitles = false,
  recapSubtitleTrackView = 'recap_script',
  hasRemappedOriginalRecapTrack = false,
  onChangeRecapSubtitleTrackView,
}) => {
  const videoStageRef = useRef<HTMLDivElement | null>(null);
  const videoContainerRef = useRef<HTMLDivElement | null>(null);
  const lastAutoFixedKeyRef = useRef<string | null>(null);

  const [isStageFullscreen, setIsStageFullscreen] = useState<boolean>(false);
  const [showLiveOverlayOnBurnedRecap, setShowLiveOverlayOnBurnedRecap] = useState<boolean>(false);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 800,
    height: 450,
  });
  const [isDraggingOverlay, setIsDraggingOverlay] = useState<boolean>(false);
  const [isDraggingBlurBox, setIsDraggingBlurBox] = useState<boolean>(false);
  const [draggingVisualId, setDraggingVisualId] = useState<number | null>(null);

  // Reset auto-fix tracking key whenever a new media file is loaded
  useEffect(() => {
    lastAutoFixedKeyRef.current = null;
  }, [mediaFile]);

  const suppressHtmlOverlayForBurnedRecap =
    previewSourceMode === 'recap' &&
    recapBurnedInSubtitles &&
    !showLiveOverlayOnBurnedRecap;

  // Track exact outer stage dimensions so the video frame hugs actual video pixels with 0px letterboxing
  useEffect(() => {
    const stageEl = videoStageRef.current;
    if (!stageEl || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) {
        setStageSize((prev) =>
          Math.abs(prev.width - width) > 2 || Math.abs(prev.height - height) > 2
            ? { width, height }
            : prev
        );
      }
    });
    ro.observe(stageEl);
    return () => ro.disconnect();
  }, []);

  // Track True Stage Fullscreen (keeps Live Blur Box + Live Subtitles visible & draggable in Fullscreen!)
  useEffect(() => {
    const handleFsChange = () => {
      const fsEl = document.fullscreenElement;
      const stageEl = videoStageRef.current;
      const vidEl = videoRef.current;
      // If a browser somehow put raw <video> into fullscreen, seamlessly redirect to stage wrapper
      if (fsEl && vidEl && fsEl === vidEl && stageEl && typeof stageEl.requestFullscreen === 'function') {
        void document
          .exitFullscreen()
          .then(() => stageEl.requestFullscreen())
          .catch(() => {});
        return;
      }
      setIsStageFullscreen(Boolean(fsEl && stageEl && fsEl === stageEl));
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, [videoRef]);

  const handleToggleStageFullscreen = async () => {
    const stageEl = videoStageRef.current;
    if (!stageEl) return;
    try {
      if (document.fullscreenElement === stageEl) {
        await document.exitFullscreen();
      } else if (typeof stageEl.requestFullscreen === 'function') {
        await stageEl.requestFullscreen();
      }
    } catch {
      // Fallback: toggle Cinema Mode if browser blocks Fullscreen API in restricted iframe
      onToggleCinemaMode();
    }
  };

  // True zero-letterbox fit: compares video pixel ratio against available stage ratio
  const isVideoWidthConstrained = useMemo(() => {
    if (!videoDimensions || stageSize.width <= 0 || stageSize.height <= 0) return false;
    const videoRatio = videoDimensions.width / Math.max(1, videoDimensions.height);
    const stageRatio = stageSize.width / Math.max(1, stageSize.height);
    return videoRatio > stageRatio;
  }, [videoDimensions, stageSize]);

  const updatePositionFromPointer = (clientX: number, clientY: number, isIndependentBlur = false) => {
    const container = videoContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const pctX = Math.max(2, Math.min(98, Math.round(((clientX - rect.left) / rect.width) * 100)));
    const pctY = Math.max(2, Math.min(98, Math.round(((clientY - rect.top) / rect.height) * 100)));

    if (isIndependentBlur) {
      onUpdateOverlayStyle({
        blurXPercent: pctX,
        blurYPercent: pctY,
      });
    } else {
      onUpdateOverlayStyle({
        xPercent: pctX,
        yPercent: pctY,
      });
    }
  };

  const handleOverlayPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    setIsDraggingOverlay(true);
  };

  const handleOverlayPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingOverlay) return;
    e.stopPropagation();
    updatePositionFromPointer(e.clientX, e.clientY, false);
  };

  const handleOverlayPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingOverlay) return;
    e.stopPropagation();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setIsDraggingOverlay(false);
  };

  const handleBlurBoxPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    setIsDraggingBlurBox(true);
  };

  const handleBlurBoxPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingBlurBox) return;
    e.stopPropagation();
    updatePositionFromPointer(e.clientX, e.clientY, true);
  };

  const handleBlurBoxPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingBlurBox) return;
    e.stopPropagation();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setIsDraggingBlurBox(false);
  };

  const handleVisualCaptionPointerDown = (
    segmentId: number,
    e: React.PointerEvent<HTMLDivElement>
  ) => {
    if (!onUpdateVisualCaptionPosition) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDraggingVisualId(segmentId);
  };

  const handleVisualCaptionPointerMove = (
    segmentId: number,
    e: React.PointerEvent<HTMLDivElement>
  ) => {
    if (draggingVisualId !== segmentId || !onUpdateVisualCaptionPosition) return;
    const container = videoContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    e.stopPropagation();

    const rawX = Math.round(((e.clientX - rect.left) / rect.width) * 100);
    const rawY = Math.round(((e.clientY - rect.top) / rect.height) * 100);
    const xPct = Math.max(VISUAL_CAPTION_MIN_X_PCT, Math.min(VISUAL_CAPTION_MAX_X_PCT, rawX));
    const yPct = Math.max(VISUAL_CAPTION_MIN_Y_PCT, Math.min(VISUAL_CAPTION_MAX_Y_PCT, rawY));
    onUpdateVisualCaptionPosition(segmentId, { xPct, yPct, nearResolved: true });
  };

  const handleVisualCaptionPointerUp = (
    segmentId: number,
    e: React.PointerEvent<HTMLDivElement>
  ) => {
    if (draggingVisualId !== segmentId) return;
    e.stopPropagation();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setDraggingVisualId(null);
  };

  const activeColorOption =
    TEXT_COLOR_OPTIONS.find((c) => c.id === overlayStyle.textColor) || TEXT_COLOR_OPTIONS[0];

  const textXPct = Math.max(
    2,
    Math.min(98, Math.round(overlayStyle.xPercent ?? 10 + overlayStyle.xStep * 5))
  );
  const textYPct = Math.max(
    2,
    Math.min(98, Math.round(overlayStyle.yPercent ?? 5 + overlayStyle.yStep * 5))
  );
  const blurMode: BlurBoxMode = overlayStyle.blurBoxMode ?? 'auto_fit';
  const blurXPct = Math.max(2, Math.min(98, Math.round(overlayStyle.blurXPercent ?? textXPct)));
  const blurYPct = Math.max(2, Math.min(98, Math.round(overlayStyle.blurYPercent ?? textYPct)));
  const blurWPct = Math.max(15, Math.min(100, Math.round(overlayStyle.blurWidthPercent ?? 76)));
  const blurHPct = Math.max(4, Math.min(35, Math.round(overlayStyle.blurHeightPercent ?? 10)));

  const xPosClass = LEFT_PCT_CLASSES[textXPct] ?? 'left-[50%]';
  const yPosClass = TOP_PCT_CLASSES[textYPct] ?? 'top-[84%]';
  const blurXPosClass = LEFT_PCT_CLASSES[blurXPct] ?? 'left-[50%]';
  const blurYPosClass = TOP_PCT_CLASSES[blurYPct] ?? 'top-[86%]';
  const blurWidthClass = WIDTH_PCT_CLASSES[blurWPct] ?? 'w-[76%]';
  const blurMinHeightClass = MIN_HEIGHT_PCT_CLASSES[blurHPct] ?? 'min-h-[10%]';
  const blurExactHeightClass = HEIGHT_PCT_CLASSES[blurHPct] ?? 'h-[10%]';

  const previewFontStep = Math.max(
    0,
    Math.min(BURMESE_FONT_SIZE_CLASSES.length - 1, overlayStyle.fontSizeStep)
  );
  const burmeseFontSizeClass =
    BURMESE_FONT_SIZE_CLASSES[previewFontStep] ?? 'text-[length:4.4cqmin]';
  const originalFontSizeClass =
    ORIGINAL_FONT_SIZE_CLASSES[previewFontStep] ?? 'text-[length:3.4cqmin]';
  const visualFontStep = Math.max(
    0,
    Math.min(
      VISUAL_CAPTION_FONT_SIZE_CLASSES.length - 1,
      overlayStyle.visualCaptionFontSizeStep ?? overlayStyle.fontSizeStep
    )
  );
  const visualCaptionFontSizeClass =
    VISUAL_CAPTION_FONT_SIZE_CLASSES[visualFontStep] ?? 'text-[length:3.78cqmin]';
  const maskCover = resolveOverlayMaskCover(overlayStyle);
  const videoZoom = clampVideoZoom(overlayStyle.videoZoom);
  const mirrorVideo = Boolean(overlayStyle.mirrorVideo);
  const videoTransformValue = [
    mirrorVideo ? 'scaleX(-1)' : '',
    videoZoom > 1.001 ? `scale(${videoZoom})` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const videoTransformStyle: React.CSSProperties | undefined = videoTransformValue
    ? { transform: videoTransformValue, transformOrigin: 'center center' }
    : undefined;
  const fontWeightClass =
    FONT_WEIGHT_CLASSES[overlayStyle.fontWeightStep] ?? 'font-semibold';
  const blurStrengthClass = maskCover.isSolidBar
    ? 'backdrop-blur-none'
    : BLUR_STRENGTH_CLASSES[overlayStyle.blurStep] ?? 'backdrop-blur-[4.4cqmin]';
  const maskBoxInlineStyle: React.CSSProperties = {
    backgroundColor: `rgba(0, 0, 0, ${maskCover.effectiveBgOpacity.toFixed(2)})`,
    borderColor:
      maskCover.effectiveBgOpacity > 0.02
        ? 'rgba(255, 255, 255, 0.18)'
        : 'transparent',
  };
  const boxPaddingClass =
    BOX_PADDING_CLASSES[overlayStyle.boxPaddingStep] ??
    'px-[3.4cqmin] py-[1.6cqmin] rounded-[1.6cqmin]';
  const autoFitPortraitMaxWidth =
    BOX_WIDTH_CLASSES[overlayStyle.boxWidthStep] ?? 'max-w-[78%] w-auto';
  const boxWidthClass =
    blurMode === 'fixed_bar'
      ? `${blurWidthClass} ${blurMinHeightClass} flex flex-col justify-center`
      : autoFitPortraitMaxWidth;

  return (
    <>
      {/* 1. Decluttered Video Studio Top Bar (Essential Playback & Stage Controls Only) */}
      <div className="px-3 py-2 border-b border-slate-800/90 flex flex-wrap items-center justify-between gap-2 bg-slate-900/80 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          {/* Toggle Left Drawer Button */}
          <button
            type="button"
            onClick={onToggleSlide}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-950 hover:bg-slate-800 text-slate-200 border border-slate-800 text-xs font-medium transition-colors cursor-pointer font-myanmar shrink-0"
          >
            {leftSlideOpen ? (
              <>
                <PanelLeftClose className="w-3.5 h-3.5 text-indigo-400" />
                <span>{uiLanguage === 'my' ? 'Panel ပိတ်' : 'Hide Panel'}</span>
              </>
            ) : (
              <>
                <PanelLeftOpen className="w-3.5 h-3.5 text-emerald-400" />
                <span>{uiLanguage === 'my' ? 'Panel ဖွင့်' : 'Open Panel'}</span>
              </>
            )}
          </button>

          <div className="flex items-center gap-1.5 min-w-0">
            <Film className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
            <h3 className="text-xs font-semibold text-slate-100 font-myanmar truncate">
              {uiLanguage === 'my' ? 'Video Preview' : 'Video Preview'}
            </h3>
            {displayedOverlaySegment && (
              <span className="text-[11px] text-indigo-300 font-mono-tabular shrink-0">
                · #{displayedOverlaySegment.id}
                {pagedOverlay && pagedOverlay.totalPages > 1
                  ? ` (P${pagedOverlay.pageIndex + 1}/${pagedOverlay.totalPages})`
                  : ''}
              </span>
            )}
          </div>

          {/* Quick Vision OCR Indicator / Jump / Sync Button */}
          {visualOcrCount > 0 && onJumpToNextVisualOcr && (
            <button
              type="button"
              onClick={onJumpToNextVisualOcr}
              title={
                uiLanguage === 'my'
                  ? `Screen Vision OCR စာသား ${visualOcrCount} ကြောင်း ရှိသည် — နှိပ်၍ OCR စာသားပေါ်ချိန်သို့ တိုက်ရိုက်ခုန်ကြည့်မည်`
                  : `${visualOcrCount} Vision OCR caption(s) — Click to jump to next OCR caption`
              }
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-400/45 text-[11px] font-semibold text-cyan-200 transition-colors cursor-pointer whitespace-nowrap shrink-0 font-myanmar"
            >
              <span>OCR: {visualOcrCount}</span>
            </button>
          )}

          {previewSourceMode === 'original' &&
            cachedUnmergedOcrCount > 0 &&
            onSyncCachedVisualOcr && (
              <button
                type="button"
                disabled={isProcessing}
                onClick={onSyncCachedVisualOcr}
                title={
                  uiLanguage === 'my'
                    ? `Cache ထဲတွင် ဖတ်ထားပြီးသား Vision OCR စာသား ${cachedUnmergedOcrCount} ကြောင်း တွေ့ရှိသည် — နှိပ်၍ Subtitle Preview ထဲသို့ ပေါင်းထည့်ပြီး ဘာသာပြန်မည်`
                    : `${cachedUnmergedOcrCount} scanned Vision OCR caption(s) in cache — Click to merge & translate into Subtitle Preview`
                }
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/35 border border-amber-400/60 text-[11px] font-semibold text-amber-200 transition-colors cursor-pointer disabled:opacity-45 whitespace-nowrap shrink-0 font-myanmar"
              >
                <Wand2 className="w-3 h-3 text-amber-300" />
                <span>
                  {uiLanguage === 'my'
                    ? `OCR ပေါင်းထည့် (+${cachedUnmergedOcrCount})`
                    : `Sync OCR (+${cachedUnmergedOcrCount})`}
                </span>
              </button>
            )}

          {/* Seamless [Original Video | Rendered Recap] Preview Source Switcher (shown ONLY when rendered recap exists) */}
          {hasRenderedRecapOutput && onChangePreviewSourceMode && (
            <div
              role="group"
              aria-label="Preview Source Mode Switcher"
              className="inline-flex items-center gap-0.5 p-0.5 bg-slate-950 border border-slate-800 rounded-lg shrink-0"
            >
              <button
                type="button"
                onClick={() => onChangePreviewSourceMode('original')}
                className={`px-2.5 py-0.5 text-[11px] font-semibold rounded transition-colors whitespace-nowrap cursor-pointer font-myanmar ${
                  previewSourceMode === 'original'
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                title={
                  uiLanguage === 'my'
                    ? 'မူရင်းဗီဒီယို နှင့် မူရင်းစာတန်းထိုး ကြည့်ရန်'
                    : 'Switch to Original Video & Original Subtitles'
                }
              >
                {uiLanguage === 'my' ? 'မူရင်းဗီဒီယို (Original)' : 'Original Video'}
              </button>
              <button
                type="button"
                onClick={() => onChangePreviewSourceMode('recap')}
                className={`px-2.5 py-0.5 text-[11px] font-semibold rounded transition-colors whitespace-nowrap cursor-pointer font-myanmar ${
                  previewSourceMode === 'recap'
                    ? 'bg-emerald-600 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
                title={
                  uiLanguage === 'my'
                    ? 'Render ထုတ်ထားသော Recap MP4 နှင့် TTS စာတန်းထိုး ကြည့်ရန်'
                    : 'Switch to Rendered Recap MP4 & Synced Subtitles'
                }
              >
                {uiLanguage === 'my' ? 'Rendered Recap' : 'Rendered Recap'}
              </button>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Subtitle Overlay Preview Language Toggle */}
          <div className="flex items-center gap-0.5 p-0.5 bg-slate-950 border border-slate-800 rounded-lg">
            <Eye className="w-3 h-3 text-slate-400 ml-1.5 mr-0.5" />
            {(
              [
                { id: 'myanmar', labelMy: 'မြန်မာ', labelEn: 'MY' },
                {
                  id: 'bilingual',
                  labelMy: isEnglishSource ? 'MY+中文' : 'MY+EN',
                  labelEn: bilingualTag,
                },
                {
                  id: 'english',
                  labelMy: isEnglishSource ? '中文' : 'EN',
                  labelEn: isEnglishSource ? 'ZH' : 'EN',
                },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  onChangeOverlayMode(opt.id);
                  if (
                    (opt.id === 'bilingual' || opt.id === 'english') &&
                    missingEnglishCount > 0 &&
                    !isProcessing
                  ) {
                    onEnsureEnglishTranslations();
                  }
                }}
                className={`px-2 py-0.5 text-[11px] font-medium rounded transition-colors whitespace-nowrap cursor-pointer font-myanmar ${
                  overlayMode === opt.id
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {uiLanguage === 'my' ? opt.labelMy : opt.labelEn}
              </button>
            ))}
          </div>

          {/* Video Aspect Ratio Switcher + One-Click Auto-Fix */}
          <div className="inline-flex items-center gap-1 p-0.5 bg-slate-950 border border-emerald-500/35 rounded-lg">
            <Scan className="w-3 h-3 text-emerald-400 ml-1 shrink-0" />
            <select
              aria-label="Video Preview Aspect Ratio"
              value={previewRatioSelection}
              onChange={(e) =>
                onSelectPreviewRatio(e.target.value as PreviewRatioSelection)
              }
              className="bg-transparent text-[11px] font-mono-tabular font-semibold text-emerald-200 pr-1 py-0.5 outline-none cursor-pointer"
            >
              <option value="auto" className="bg-slate-900 text-slate-100">
                Auto ({detectedAspectPreset.shortLabel}
                {videoDimensions
                  ? ` · ${videoDimensions.width}×${videoDimensions.height}`
                  : ''}
                )
              </option>
              {VIDEO_ASPECT_PRESET_LIST.map((preset) => (
                <option
                  key={preset.id}
                  value={preset.id}
                  className="bg-slate-900 text-slate-100"
                >
                  {preset.shortLabel}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() =>
                onApplyRatioAutoFix(
                  activeAspectPreset.id,
                  videoDimensions
                    ? `${videoDimensions.width}×${videoDimensions.height}`
                    : undefined
                )
              }
              title={
                uiLanguage === 'my'
                  ? `${activeAspectPreset.shortLabel} Ratio အလိုက် Blur နှင့် စာတန်းထိုး Auto-Fix ချိန်ညှိရန်`
                  : `Auto-fix Blur & Subtitle for ${activeAspectPreset.shortLabel}`
              }
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-600/25 hover:bg-emerald-600/40 text-emerald-200 border border-emerald-500/40 text-[10px] font-semibold transition-colors cursor-pointer font-myanmar"
            >
              <Wand2 className="w-2.5 h-2.5" />
              <span>Auto-Fix</span>
            </button>
          </div>

          {/* Quick 1-Click Standard .SRT Download */}
          {onDownloadPrimarySrt && (
            <button
              type="button"
              disabled={subtitlesCount === 0}
              onClick={onDownloadPrimarySrt}
              title={
                subtitlesCount === 0
                  ? uiLanguage === 'my'
                    ? 'စာတန်းထိုး ဖန်တီးပြီးမှ .SRT ဒေါင်းနိုင်ပါသည်'
                    : 'Generate or import subtitles first to download .SRT'
                  : uiLanguage === 'my'
                  ? 'လက်ရှိ Active စာတန်းထိုး .SRT ဖိုင်ကို ၁ ချက်နှိပ်၍ ဒေါင်းမည်'
                  : '1-Click Download Active Track .SRT'
              }
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white border border-emerald-400/50 transition-colors disabled:opacity-40 cursor-pointer font-myanmar shadow-sm"
            >
              <Download className="w-3 h-3" />
              <span>{uiLanguage === 'my' ? '.SRT ဒေါင်း' : 'Download .SRT'}</span>
            </button>
          )}

          {/* Quick 1-Click Render Hardsub MP4 Video */}
          {onOpenRenderMp4 && (
            <button
              type="button"
              onClick={onOpenRenderMp4}
              title={
                uiLanguage === 'my'
                  ? 'စာတန်းထိုးကပ်ပြီး MP4 ဗီဒီယို Render ထုတ်ရန်'
                  : 'Render Hardsub MP4 Video'
              }
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white border border-indigo-400/50 transition-colors cursor-pointer font-myanmar shadow-sm"
            >
              <Clapperboard className="w-3 h-3" />
              <span>{uiLanguage === 'my' ? 'Render MP4' : 'Render MP4'}</span>
            </button>
          )}

          {/* True Fullscreen Preview */}
          <button
            type="button"
            onClick={() => void handleToggleStageFullscreen()}
            title={
              uiLanguage === 'my'
                ? 'Blur နှင့် စာတန်းထိုးများပါ 1:1 အပြည့်ကြည့်ရန် True Fullscreen ဖွင့်မည်'
                : 'True Fullscreen Preview with Live Blur & Subtitles (1:1 MP4 scale)'
            }
            className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold rounded-lg border transition-colors cursor-pointer font-myanmar ${
              isStageFullscreen
                ? 'bg-emerald-600/30 border-emerald-400/60 text-emerald-100'
                : 'bg-indigo-600/20 hover:bg-indigo-600/35 text-indigo-200 border-indigo-500/40'
            }`}
          >
            {isStageFullscreen ? (
              <>
                <Minimize2 className="w-3 h-3 text-emerald-300" />
                <span>{uiLanguage === 'my' ? 'ပိတ်' : 'Exit'}</span>
              </>
            ) : (
              <>
                <Maximize2 className="w-3 h-3 text-indigo-300" />
                <span>{uiLanguage === 'my' ? 'Fullscreen' : 'Fullscreen'}</span>
              </>
            )}
          </button>

          {/* Compact Cinema Toggle */}
          <button
            type="button"
            onClick={onToggleCinemaMode}
            title={
              isCinemaMode
                ? uiLanguage === 'my'
                  ? 'စာတန်းထိုးဇယား ပြန်ဖော်ရန်'
                  : 'Show Subtitle Table'
                : uiLanguage === 'my'
                ? 'ဗီဒီယို Preview သီးသန့် အကျယ်ချဲ့ကြည့်ရန်'
                : 'Maximize Video Preview (Hide Table)'
            }
            className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-lg border transition-colors cursor-pointer font-myanmar ${
              isCinemaMode
                ? 'bg-amber-500/20 border-amber-500/50 text-amber-200'
                : 'bg-slate-950 hover:bg-slate-800 text-slate-300 border-slate-800'
            }`}
          >
            {isCinemaMode ? (
              <Minimize2 className="w-3 h-3 text-amber-400" />
            ) : (
              <Scan className="w-3 h-3 text-slate-400" />
            )}
            <span className="hidden sm:inline">
              {isCinemaMode
                ? uiLanguage === 'my'
                  ? 'ဇယားပြ'
                  : 'Table'
                : uiLanguage === 'my'
                ? 'အကျယ်'
                : 'Cinema'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            title={mediaFile ? 'Change Video' : 'Load Video'}
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-lg bg-slate-950 hover:bg-slate-800 text-slate-200 border border-slate-800 transition-colors whitespace-nowrap cursor-pointer font-myanmar"
          >
            <Upload className="w-3 h-3 text-emerald-400" />
            <span className="hidden xl:inline">
              {mediaFile
                ? uiLanguage === 'my'
                  ? 'ဗီဒီယိုလဲ'
                  : 'Video'
                : uiLanguage === 'my'
                ? 'ဗီဒီယို'
                : 'Video'}
            </span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".mp4,.mkv,.mov,.webm,.avi,.mp3,.wav,.m4a,video/*,audio/*"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onSelectMediaFile(file);
            }}
            className="hidden"
          />
        </div>
      </div>

      {/* Prominent Recap Preview Active Banner (Always visible in Recap Mode so user can return to Original Subtitle Preview in 1 click!) */}
      {previewSourceMode === 'recap' && onChangePreviewSourceMode && (
        <div className="px-3 py-1.5 bg-emerald-950/80 border-b border-emerald-500/40 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-emerald-100 font-myanmar">
            <span className="font-bold text-emerald-300">
              {uiLanguage === 'my'
                ? '🎬 Recap Video Preview ဖွင့်ထားပါသည်'
                : '🎬 Viewing Rendered Recap Preview'}
            </span>
            {recapBurnedInSubtitles && (
              <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/40 text-[10px] text-emerald-200">
                {uiLanguage === 'my'
                  ? '1-Pass စာတန်းထိုး ကပ်ပြီးသား MP4'
                  : '1-Pass Subtitles Burned-In'}
              </span>
            )}
            {hasRemappedOriginalRecapTrack && onChangeRecapSubtitleTrackView && (
              <div className="inline-flex items-center gap-0.5 p-0.5 rounded-md bg-slate-950/90 border border-emerald-500/35">
                <button
                  type="button"
                  onClick={() => onChangeRecapSubtitleTrackView('original_remapped')}
                  className={`px-2 py-0.5 rounded text-[10px] font-semibold transition-colors cursor-pointer ${
                    recapSubtitleTrackView === 'original_remapped'
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  {uiLanguage === 'my' ? 'မူရင်း ဘာသာပြန် (Remapped)' : 'Original Subtitles'}
                </button>
                <button
                  type="button"
                  onClick={() => onChangeRecapSubtitleTrackView('recap_script')}
                  className={`px-2 py-0.5 rounded text-[10px] font-semibold transition-colors cursor-pointer ${
                    recapSubtitleTrackView === 'recap_script'
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  {uiLanguage === 'my' ? 'Recap Script' : 'Recap Script'}
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {recapBurnedInSubtitles && (
              <button
                type="button"
                onClick={() => setShowLiveOverlayOnBurnedRecap((prev) => !prev)}
                className={`px-2 py-1 rounded-md text-[10px] font-semibold border transition-colors cursor-pointer font-myanmar ${
                  showLiveOverlayOnBurnedRecap
                    ? 'bg-amber-500/25 border-amber-400/60 text-amber-200'
                    : 'bg-slate-900/90 border-slate-700 text-slate-300 hover:text-white'
                }`}
                title={
                  uiLanguage === 'my'
                    ? 'MP4 ထဲ စာတန်းကပ်ပြီးသားဖြစ်၍ နှစ်ထပ်မဖြစ်အောင် HTML Overlay ကို အလိုအလျောက်ပိတ်ထားပါသည်'
                    : 'HTML overlay is hidden by default to prevent doubling already burned-in subtitles'
                }
              >
                {showLiveOverlayOnBurnedRecap
                  ? uiLanguage === 'my'
                    ? 'HTML Overlay ပိတ်မည်'
                    : 'Hide Live Overlay'
                  : uiLanguage === 'my'
                  ? 'HTML Overlay ပြမည်'
                  : 'Show Live Overlay'}
              </button>
            )}
            <button
              type="button"
              onClick={() => onChangePreviewSourceMode('original')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-bold border border-indigo-400/60 shadow-sm transition-colors cursor-pointer font-myanmar whitespace-nowrap"
            >
              <RotateCcw className="w-3 h-3" />
              <span>
                {uiLanguage === 'my'
                  ? 'မူရင်း Subtitle Preview ပြန်ကြည့်မည်'
                  : 'Back to Original Subtitle Preview'}
              </span>
            </button>
          </div>
        </div>
      )}

      {/* 2. Adaptive Zero-Letterbox HTML5 Video Preview Viewport (Supports True Fullscreen with Live Blur & Subtitles!) */}
      <div
        ref={videoStageRef}
        className={`relative bg-black w-full flex items-center justify-center overflow-hidden select-none group shrink-0 ${
          isStageFullscreen
            ? 'w-screen h-screen p-0'
            : isCinemaMode
            ? 'flex-1 min-h-[380px] p-2'
            : 'h-[40vh] sm:h-[44vh] min-h-[220px] max-h-[460px] p-1.5'
        }`}
      >
        {/* Top-Left Timecode HUD (mounted on outer stage so it never obscures portrait video frames) */}
        <div className="absolute top-2 left-2.5 z-30 px-2.5 py-1 rounded-md bg-black/75 border border-white/10 text-[11px] font-mono-tabular text-slate-200 pointer-events-none">
          {formatSrtTimestamp(currentTime)} ({currentTime.toFixed(2)}s)
          {activeTimedSegment ? (
            <span className="text-emerald-400 ml-2">
              SYNC #{activeTimedSegment.id}
              {pagedOverlay && pagedOverlay.totalPages > 1
                ? ` (${pagedOverlay.pageIndex + 1}/${pagedOverlay.totalPages})`
                : ''}
            </span>
          ) : selectedSegment ? (
            <span className="text-amber-300 ml-2">
              LINE #{selectedSegment.id}
              {pagedOverlay && pagedOverlay.totalPages > 1
                ? ` (${pagedOverlay.pageIndex + 1}/${pagedOverlay.totalPages})`
                : ''}
            </span>
          ) : null}
        </div>

        {/* Top-Right Ratio, 1:1 WYSIWYG Badge & Quick Fullscreen Toggle */}
        <div className="absolute top-2 right-2.5 z-30 flex items-center gap-1.5">
          <div className="px-2 py-0.5 rounded bg-black/75 border border-white/10 text-[10px] font-mono-tabular text-slate-300 pointer-events-none">
            <span className="text-emerald-300 font-semibold">1:1 {activeAspectPreset.shortLabel}</span>
            {videoDimensions ? ` (${videoDimensions.width}×${videoDimensions.height})` : ''}
            {' · '}Text: ({textXPct}%, {textYPct}%)
            {blurMode === 'independent' ? ` · Blur: (${blurXPct}%, ${blurYPct}%)` : ''}
          </div>
          <button
            type="button"
            onClick={() => void handleToggleStageFullscreen()}
            title={
              isStageFullscreen
                ? uiLanguage === 'my'
                  ? 'Fullscreen ပိတ်မည် (Esc)'
                  : 'Exit Fullscreen (Esc)'
                : uiLanguage === 'my'
                ? 'Blur & စာတန်းထိုးများပါ Fullscreen ကြည့်မည်'
                : 'Fullscreen with Live Blur & Subtitles'
            }
            className="p-1.5 rounded-md bg-black/80 hover:bg-indigo-600/80 border border-white/15 text-slate-200 hover:text-white transition-colors cursor-pointer"
          >
            {isStageFullscreen ? (
              <Minimize2 className="w-3.5 h-3.5" />
            ) : (
              <Maximize2 className="w-3.5 h-3.5" />
            )}
          </button>
        </div>

        {/* Exact 0-Letterbox Video-Tight Frame Wrapper: hugs true video pixels 100% */}
        <div
          className={`relative inline-flex items-center justify-center overflow-hidden select-none ring-1 ring-slate-800/90 shadow-2xl bg-slate-950 ${
            mediaUrl && videoDimensions
              ? isVideoWidthConstrained
                ? 'w-full'
                : 'h-full'
              : isStageFullscreen
              ? activeAspectPreset.cinemaContainerClass
              : isCinemaMode
              ? activeAspectPreset.cinemaContainerClass
              : activeAspectPreset.previewContainerClass
          }`}
        >
          <video
            ref={videoRef}
            src={mediaUrl ?? undefined}
            controls={Boolean(mediaUrl) && !isStageFullscreen}
            controlsList="nofullscreen"
            style={videoTransformStyle}
            onDoubleClick={() => void handleToggleStageFullscreen()}
            onTimeUpdate={(e) => onTimeUpdate(e.currentTarget.currentTime)}
            onLoadedMetadata={(e) => {
              const vid = e.currentTarget;
              if (vid.duration && Number.isFinite(vid.duration)) {
                onDurationChange(vid.duration);
              }
              if (vid.videoWidth > 0 && vid.videoHeight > 0) {
                onVideoDimensionsChange({ width: vid.videoWidth, height: vid.videoHeight });
                const detected = detectVideoAspectPreset(vid.videoWidth, vid.videoHeight);
                const autoFixKey = `${mediaFile?.name || 'media'}:${vid.videoWidth}x${vid.videoHeight}:${detected.id}`;
                if (
                  autoFitByRatioEnabled &&
                  previewRatioSelection === 'auto' &&
                  lastAutoFixedKeyRef.current !== autoFixKey
                ) {
                  lastAutoFixedKeyRef.current = autoFixKey;
                  onApplyRatioAutoFix(detected.id, `${vid.videoWidth}×${vid.videoHeight}`);
                }
              }
            }}
            onPlay={() => onPlayingChange(true)}
            onPause={() => onPlayingChange(false)}
            onEnded={() => onPlayingChange(false)}
            className={
              mediaUrl && videoDimensions
                ? isVideoWidthConstrained
                  ? 'block w-full h-auto cursor-pointer transition-transform duration-150'
                  : 'block h-full w-auto cursor-pointer transition-transform duration-150'
                : 'w-full h-full object-contain cursor-pointer transition-transform duration-150'
            }
            playsInline
          />

          {!mediaUrl && (
            <div
              onClick={onTogglePlay}
              className="absolute inset-0 flex flex-col items-center justify-center p-5 text-center bg-gradient-to-b from-slate-900/60 via-slate-950 to-black cursor-pointer select-none"
            >
              <Film className="w-8 h-8 text-slate-600 mb-2" />
              <p className="text-xs font-medium text-slate-300 font-myanmar">
                {uiLanguage === 'my'
                  ? 'ဘယ်ဘက် Slide မှ Video Link ဆွဲထုတ်ပါ သို့မဟုတ် ဗီဒီယိုဖိုင် ရွေးချယ်ပါ'
                  : 'Fetch a Video Link or select a video file from the Left Slide'}
              </p>
              <p className="text-[11px] text-emerald-400/90 mt-1 font-mono-tabular">
                {uiLanguage === 'my'
                  ? `1:1 Preview Ratio: ${activeAspectPreset.labelMy}`
                  : `1:1 Preview Ratio: ${activeAspectPreset.labelEn}`}
              </p>
              <p className="text-[10px] text-slate-500 mt-1 font-myanmar">
                {uiLanguage === 'my'
                  ? '(Preview · Fullscreen နှင့် Render MP4 အားလုံး 1:1 အချိုးတူညီစွာ ချိန်ညှိပေးပါသည်)'
                  : '(Preview, Fullscreen, and Rendered MP4 scale identically 1:1)'}
              </p>
            </div>
          )}

          {/* 1:1 Video-Pixel Overlay Stage (`[container-type:size]` locks 1cqmin = 1% of exact video shorter side!) */}
          <div
            ref={videoContainerRef}
            className="absolute inset-0 [container-type:size] overflow-hidden pointer-events-none"
          >
            {/* Track 1 Layer 1 (Permanent Always-On Blur/Dark Mask): Stays upright outside transformed <video> */}
            {!suppressHtmlOverlayForBurnedRecap &&
              ((!maskCover.isSolidBar && overlayStyle.blurStep > 0) ||
                maskCover.effectiveBgOpacity > 0.02) && (
              <div
                onPointerDown={
                  blurMode === 'independent' ? handleBlurBoxPointerDown : handleOverlayPointerDown
                }
                onPointerMove={
                  blurMode === 'independent' ? handleBlurBoxPointerMove : handleOverlayPointerMove
                }
                onPointerUp={
                  blurMode === 'independent' ? handleBlurBoxPointerUp : handleOverlayPointerUp
                }
                style={maskBoxInlineStyle}
                title={
                  uiLanguage === 'my'
                    ? 'အမြဲဖုံး Blur / Dark Mask — ဗီဒီယိုတစ်လျှောက်လုံး မူရင်းစာသားကို အမြဲဖုံးထားပေးပါသည် (Mouse ဖြင့် စိတ်ကြိုက် ဆွဲရွှေ့နိုင်ပါသည်)'
                    : 'Always-On Blur / Dark Mask — Permanently covers original hardcoded subtitles across the entire video (Drag to move)'
                }
                className={`pointer-events-auto absolute ${
                  blurMode === 'independent' ? blurXPosClass : xPosClass
                } ${
                  blurMode === 'independent' ? blurYPosClass : yPosClass
                } -translate-x-1/2 -translate-y-1/2 z-10 ${blurWidthClass} ${blurExactHeightClass} rounded-[1.4cqmin] ${blurStrengthClass} border shadow-lg transition-shadow touch-none flex items-start justify-end p-[0.6cqmin] ${
                  isDraggingBlurBox || isDraggingOverlay
                    ? 'cursor-grabbing ring-2 ring-cyan-400/90'
                    : 'cursor-grab hover:ring-1 hover:ring-cyan-400/50'
                }`}
              >
                {(blurMode === 'independent' || overlayStyle.hideSubtitleText) && (
                  <span className="px-1.5 py-0.5 rounded bg-cyan-950/80 border border-cyan-500/40 text-[9px] font-mono-tabular text-cyan-200 pointer-events-none opacity-80">
                    {maskCover.isSolidBar ? 'MASK' : 'BLUR'} (
                    {blurMode === 'independent' ? blurXPct : textXPct}%,{' '}
                    {blurMode === 'independent' ? blurYPct : textYPct}%)
                  </span>
                )}
              </div>
            )}

            {/* Track 1 Layer 2 (Audio Only): Draggable Subtitle Text Overlay (Transparent BG since Layer 1 handles permanent blur!) */}
            {!suppressHtmlOverlayForBurnedRecap &&
              showBottomAudioOverlay &&
              !overlayStyle.hideSubtitleText && (
              <div
                onPointerDown={handleOverlayPointerDown}
                onPointerMove={handleOverlayPointerMove}
                onPointerUp={handleOverlayPointerUp}
                title={
                  uiLanguage === 'my'
                    ? 'စာတန်းထိုး — Mouse ဖြင့် 1% အသေးစိတ် စိတ်ကြိုက်နေရာ ဆွဲရွှေ့နိုင်ပါသည်'
                    : 'Drag to move subtitle anywhere on the video with 1% precision'
                }
                className={`pointer-events-auto absolute ${xPosClass} ${yPosClass} -translate-x-1/2 -translate-y-1/2 z-20 ${boxWidthClass} ${boxPaddingClass} bg-transparent border-transparent text-center transition-shadow touch-none ${
                  isDraggingOverlay
                    ? 'cursor-grabbing ring-2 ring-indigo-500/80'
                    : 'cursor-grab hover:ring-1 hover:ring-white/30'
                }`}
              >
                <div className="space-y-[0.8cqmin]">
                {(() => {
                  const renderOverlayText = (rawText: string, isSecondary = false) =>
                    renderStyledPreviewOverlayText(rawText, srtStylingConfig, isSecondary);

                  return (
                    <>
                      {overlayMode === 'english' && (
                        <p
                          className={`${burmeseFontSizeClass} ${fontWeightClass} ${activeColorOption.textClass} leading-[1.35] whitespace-pre-line drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)]`}
                        >
                          {pagedOverlay
                            ? pagedOverlay.secondary
                              ? renderOverlayText(pagedOverlay.secondary, true)
                              : isProcessing
                              ? uiLanguage === 'my'
                                ? `${secondaryShortLabelMy} စာသား ဘာသာပြန်နေပါသည်...`
                                : `Translating ${secondaryShortLabelEn} subtitle...`
                              : uiLanguage === 'my'
                              ? `${secondaryShortLabelMy} ဘာသာပြန်ရန်`
                              : `Click Translate Missing ${secondaryShortLabelEn}`
                            : `${secondaryShortLabelEn} Subtitle Preview — Drag to move`}
                        </p>
                      )}

                      {overlayMode === 'bilingual' && (
                        <>
                          <p
                            className={`${originalFontSizeClass} text-slate-100 leading-[1.35] whitespace-pre-line drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]`}
                          >
                            {pagedOverlay
                              ? pagedOverlay.secondary
                                ? renderOverlayText(pagedOverlay.secondary, true)
                                : isProcessing
                                ? uiLanguage === 'my'
                                  ? `${secondaryShortLabelMy} (${bilingualTag}) ဘာသာပြန်နေပါသည်...`
                                  : `Translating ${secondaryShortLabelEn} (${bilingualTag})...`
                                : ''
                              : 'Drag this subtitle box anywhere on the video'}
                          </p>
                          <p
                            className={`${burmeseFontSizeClass} ${fontWeightClass} ${activeColorOption.textClass} font-myanmar leading-[1.45] whitespace-pre-line drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)]`}
                          >
                            {pagedOverlay
                              ? renderOverlayText(
                                  pagedOverlay.myanmar || pagedOverlay.secondary,
                                  !pagedOverlay.myanmar
                                )
                              : uiLanguage === 'my'
                              ? 'ဤစာတန်းထိုးကို ဆွဲယူ၍ စိတ်ကြိုက်နေရာချနိုင်ပါသည်'
                              : 'မြန်မာစာတန်းထိုး နမူနာ — စိတ်ကြိုက်ချိန်ညှိနိုင်ပါသည်'}
                          </p>
                        </>
                      )}

                      {overlayMode === 'myanmar' && (
                        <p
                          className={`${burmeseFontSizeClass} ${fontWeightClass} ${activeColorOption.textClass} font-myanmar leading-[1.45] whitespace-pre-line drop-shadow-[0_1px_3px_rgba(0,0,0,0.95)]`}
                        >
                          {pagedOverlay
                            ? renderOverlayText(
                                pagedOverlay.myanmar || pagedOverlay.secondary,
                                !pagedOverlay.myanmar
                              )
                            : uiLanguage === 'my'
                            ? 'ဤစာတန်းထိုးကို ဆွဲယူ၍ စိတ်ကြိုက်နေရာချနိုင်ပါသည်'
                            : 'မြန်မာစာတန်းထိုး နမူနာ — စိတ်ကြိုက်ချိန်ညှိနိုင်ပါသည်'}
                        </p>
                      )}
                    </>
                  );
                })()}
                </div>
              </div>
            )}

            {/* Track 2 Layer 3 (Visual OCR Only): Independent Spatial Floating Captions (Zero collision with bottom audio zone!) */}
            {!suppressHtmlOverlayForBurnedRecap &&
              !overlayStyle.hideSubtitleText &&
              overlayStyle.showVisualCaptions !== false &&
              activeVisualCaptions.map((item) => {
              const visualText =
                overlayMode === 'english'
                  ? item.secondary || item.myanmar || item.segment.originalText
                  : overlayMode === 'bilingual'
                  ? item.secondary && item.myanmar
                    ? `${item.secondary}\n${item.myanmar}`
                    : item.myanmar || item.secondary || item.segment.originalText
                  : item.myanmar || item.secondary || item.segment.originalText;

              if (!visualText || !visualText.trim()) return null;

              const leftClass = LEFT_PCT_CLASSES[item.xPct] ?? 'left-[50%]';
              const topClass = TOP_PCT_CLASSES[item.yPct] ?? 'top-[22%]';
              const isDraggingThisVisual = draggingVisualId === item.segment.id;

              return (
                <div
                  key={`visual-caption-${item.segment.id}`}
                  onPointerDown={(e) => handleVisualCaptionPointerDown(item.segment.id, e)}
                  onPointerMove={(e) => handleVisualCaptionPointerMove(item.segment.id, e)}
                  onPointerUp={(e) => handleVisualCaptionPointerUp(item.segment.id, e)}
                  title={
                    uiLanguage === 'my'
                      ? `On-Screen OCR စာတန်း #${item.segment.id} (${item.xPct}%, ${item.yPct}%) — ဆွဲရွှေ့ချိန်ညှိနိုင်ပါသည်`
                      : `On-Screen Visual Caption #${item.segment.id} (${item.xPct}%, ${item.yPct}%) — Drag to reposition`
                  }
                  className={`${
                    onUpdateVisualCaptionPosition ? 'pointer-events-auto' : 'pointer-events-none'
                  } absolute ${leftClass} ${topClass} -translate-x-1/2 -translate-y-1/2 z-30 max-w-[68%] w-auto px-[2.4cqmin] py-[1.1cqmin] rounded-[1.4cqmin] bg-[#0c121e]/85 backdrop-blur-[1.8cqmin] border border-white/20 shadow-[0_6px_22px_rgba(0,0,0,0.65)] text-center touch-none transition-shadow ${
                    isDraggingThisVisual
                      ? 'cursor-grabbing ring-2 ring-cyan-400/90'
                      : onUpdateVisualCaptionPosition
                      ? 'cursor-grab hover:ring-1 hover:ring-cyan-300/60'
                      : ''
                  }`}
                >
                  <p
                    className={`${visualCaptionFontSizeClass} ${fontWeightClass} text-[#FEF9C3] font-myanmar leading-[1.38] whitespace-pre-line drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)]`}
                  >
                    {overlayMode === 'bilingual' && item.secondary && item.myanmar ? (
                      <>
                        {renderStyledPreviewOverlayText(item.secondary, srtStylingConfig, true)}
                        <br />
                        {renderStyledPreviewOverlayText(item.myanmar, srtStylingConfig, false)}
                      </>
                    ) : (
                      renderStyledPreviewOverlayText(
                        visualText,
                        srtStylingConfig,
                        overlayMode === 'english' || !item.myanmar
                      )
                    )}
                  </p>
                </div>
              );
            })}

            {/* Layer 4 (Channel Branding Overlay): Outside transformed <video> so Mirror Flip / Zoom never flip or crop it */}
            {!suppressHtmlOverlayForBurnedRecap && (() => {
              const branding = resolveChannelBranding(overlayStyle);
              if (!branding.isActive) return null;
              const isLeft =
                branding.logoPosition === 'top-left' ||
                branding.logoPosition === 'bottom-left';
              const isTop =
                branding.logoPosition === 'top-left' ||
                branding.logoPosition === 'top-right';

              return (
                <div
                  style={{
                    position: 'absolute',
                    top: isTop ? '2.2%' : undefined,
                    bottom: !isTop ? '2.2%' : undefined,
                    left: isLeft ? '2.2%' : undefined,
                    right: !isLeft ? '2.2%' : undefined,
                    opacity: branding.logoOpacity,
                    gap: '0.8cqmin',
                    maxWidth: '92%',
                  }}
                  className={`z-30 flex flex-col pointer-events-none select-none ${
                    isLeft ? 'items-start text-left' : 'items-end text-right'
                  }`}
                >
                  {branding.logoDataUrl && (
                    <img
                      src={branding.logoDataUrl}
                      alt="Channel logo overlay"
                      style={{
                        width: `${branding.logoScalePct}cqw`,
                        height: 'auto',
                        display: 'block',
                      }}
                      className="object-contain drop-shadow-[0_1px_4px_rgba(0,0,0,0.75)]"
                    />
                  )}
                  {branding.hasHandle && (
                    <span
                      style={{
                        fontSize: '2.7cqmin',
                        lineHeight: 1.35,
                        fontWeight: 700,
                        color: '#ffffff',
                        textShadow: '0 1px 3px rgba(0, 0, 0, 0.9)',
                      }}
                      className="font-myanmar whitespace-nowrap"
                    >
                      {branding.channelHandle}
                    </span>
                  )}
                </div>
              );
            })()}
          </div>
        </div>

        {/* Floating Interactive Fullscreen Transport & Quick Calibration Bar (Visible in True Fullscreen!) */}
        {isStageFullscreen && (
          <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-40 w-[min(94vw,860px)] px-3.5 py-2 rounded-2xl bg-slate-950/90 backdrop-blur-md border border-white/15 shadow-2xl flex flex-wrap items-center gap-2.5 opacity-95 hover:opacity-100 transition-opacity">
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => onStepSegment(-1)}
                className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-700 cursor-pointer"
                title="Previous subtitle"
              >
                <SkipBack className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={onTogglePlay}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold cursor-pointer font-myanmar"
              >
                {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 fill-current" />}
                <span>{isPlaying ? (uiLanguage === 'my' ? 'ရပ်' : 'Pause') : uiLanguage === 'my' ? 'ဖွင့်' : 'Play'}</span>
              </button>
              <button
                type="button"
                onClick={() => onStepSegment(1)}
                className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-700 cursor-pointer"
                title="Next subtitle"
              >
                <SkipForward className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={onToggleMute}
                className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-700 cursor-pointer"
              >
                {isMuted ? <VolumeX className="w-3.5 h-3.5 text-red-400" /> : <Volume2 className="w-3.5 h-3.5" />}
              </button>
            </div>

            {/* Scrubber */}
            <div className="flex-1 flex items-center gap-2 min-w-[160px]">
              <span className="text-[11px] font-mono-tabular text-slate-300 shrink-0">
                {formatSrtTimestamp(currentTime).slice(0, 8)}
              </span>
              <input
                type="range"
                min={0}
                max={Math.max(0.1, duration)}
                step={0.05}
                value={Math.min(currentTime, duration)}
                onChange={onTimelineScrub}
                className="w-full accent-indigo-500 h-1.5 cursor-pointer"
              />
              <span className="text-[11px] font-mono-tabular text-slate-400 shrink-0">
                {formatSrtTimestamp(duration).slice(0, 8)}
              </span>
            </div>

            {/* Quick Font Size & Blur Height Calibration right inside Fullscreen */}
            <div className="flex items-center gap-1.5 shrink-0">
              <div className="flex items-center gap-1 bg-slate-900 px-2 py-1 rounded-lg border border-slate-700">
                <span className="text-[10px] text-slate-400 font-myanmar">
                  {uiLanguage === 'my' ? 'စာလုံး:' : 'Size:'}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    onUpdateOverlayStyle({
                      fontSizeStep: Math.max(0, overlayStyle.fontSizeStep - 1),
                    })
                  }
                  className="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-xs font-bold text-white cursor-pointer"
                >
                  A-
                </button>
                <span className="text-[10px] font-mono text-amber-300 px-1">
                  {FONT_SIZE_LABELS[overlayStyle.fontSizeStep]?.split(' ')[0] || 'MD'}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    onUpdateOverlayStyle({
                      fontSizeStep: Math.min(
                        BURMESE_FONT_SIZE_CLASSES.length - 1,
                        overlayStyle.fontSizeStep + 1
                      ),
                    })
                  }
                  className="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-xs font-bold text-white cursor-pointer"
                >
                  A+
                </button>
              </div>

              {(blurMode === 'independent' || blurMode === 'fixed_bar') && (
                <div className="flex items-center gap-1 bg-slate-900 px-2 py-1 rounded-lg border border-cyan-500/40">
                  <span className="text-[10px] text-cyan-300 font-myanmar">
                    {uiLanguage === 'my' ? 'Blur အမြင့်:' : 'Blur H:'}
                  </span>
                  <button
                    type="button"
                    onClick={() => onUpdateOverlayStyle({ blurHeightPercent: blurHPct - 1 })}
                    className="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-xs font-bold text-white cursor-pointer"
                  >
                    -
                  </button>
                  <span className="text-[10px] font-mono text-cyan-200 px-0.5">{blurHPct}%</span>
                  <button
                    type="button"
                    onClick={() => onUpdateOverlayStyle({ blurHeightPercent: blurHPct + 1 })}
                    className="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-xs font-bold text-white cursor-pointer"
                  >
                    +
                  </button>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => void handleToggleStageFullscreen()}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-600/80 hover:bg-rose-500 text-white text-xs font-semibold cursor-pointer font-myanmar shrink-0"
            >
              <Minimize2 className="w-3.5 h-3.5" />
              <span>{uiLanguage === 'my' ? 'ပိတ်မည် (Esc)' : 'Exit'}</span>
            </button>
          </div>
        )}
      </div>

      {/* 3. Compact Unified Transport & Active Subtitle Inspector Strip */}
      <div className="px-3.5 py-2 bg-slate-900/95 border-t border-b border-slate-800/90 flex flex-col xl:flex-row xl:items-center justify-between gap-2.5">
        {/* Transport Buttons + Scrubber */}
        <div className="flex flex-1 items-center gap-2 min-w-0">
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => onStepSegment(-1)}
              title="Previous subtitle line"
              className="p-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 text-slate-300 border border-slate-800 transition-colors cursor-pointer"
            >
              <SkipBack className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={onTogglePlay}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer font-myanmar"
            >
              {isPlaying ? (
                <>
                  <Pause className="w-3.5 h-3.5" />
                  <span>{uiLanguage === 'my' ? 'ရပ်မည်' : 'Pause'}</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>{uiLanguage === 'my' ? 'ဖွင့်မည်' : 'Play'}</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => onStepSegment(1)}
              title="Next subtitle line"
              className="p-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 text-slate-300 border border-slate-800 transition-colors cursor-pointer"
            >
              <SkipForward className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={onReplaySelectedLine}
              title={uiLanguage === 'my' ? 'ဤစာကြောင်းပြန်ဖွင့်ရန်' : 'Replay current line'}
              className="p-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 text-emerald-400 border border-slate-800 transition-colors cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={onToggleMute}
              aria-label={isMuted ? 'Unmute video' : 'Mute video'}
              className="p-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 text-slate-300 border border-slate-800 transition-colors cursor-pointer"
            >
              {isMuted ? (
                <VolumeX className="w-3.5 h-3.5 text-red-400" />
              ) : (
                <Volume2 className="w-3.5 h-3.5 text-slate-300" />
              )}
            </button>
          </div>

          <div className="flex-1 flex items-center gap-2 min-w-[140px]">
            <span className="text-[11px] font-mono-tabular text-slate-400 shrink-0">
              {formatSrtTimestamp(currentTime)}
            </span>
            <input
              type="range"
              min={0}
              max={Math.max(1, duration)}
              step={0.05}
              value={Math.min(currentTime, duration)}
              onChange={onTimelineScrub}
              aria-label="Video timeline scrubber"
              className="flex-1 accent-indigo-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
            />
            <span className="text-[11px] font-mono-tabular text-slate-500 shrink-0">
              {formatSrtTimestamp(duration)}
            </span>
          </div>
        </div>

        {/* Compact Active Line Readout */}
        {displayedOverlaySegment && resolvedOverlay && (
          <div className="xl:max-w-[44%] flex items-center gap-2 px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800/90 text-xs min-w-0">
            <span className="font-mono-tabular text-indigo-400 font-semibold shrink-0">
              #{displayedOverlaySegment.id}
            </span>
            <span className="text-emerald-300 font-myanmar truncate">
              {(pagedOverlay?.myanmar ?? resolvedOverlay.myanmar) || 'Untranslated'}
            </span>
          </div>
        )}
      </div>
    </>
  );
};
