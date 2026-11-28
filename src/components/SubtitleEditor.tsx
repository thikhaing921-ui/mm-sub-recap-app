import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Clapperboard,
  ListVideo,
  Monitor,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Sliders,
  Smartphone,
  Sparkles,
} from 'lucide-react';
import {
  GlossaryEntry,
  LogLevel,
  OverlayDisplayMode,
  OverlayStyleConfig,
  PreviewSourceMode,
  SrtStylingConfig,
  SubtitleSegment,
  TargetLanguageMode,
  UILanguage,
} from '../types/subtitle';
import {
  detectTranscriptSourceLanguage,
  getPagedSegmentAtTimestamp,
  resolveSegmentLanguages,
  segmentNeedsSecondaryTranslation,
} from '../utils/srt';
import {
  isVisualOcrSegment,
  resolveVisualCaptionPosition,
} from '../utils/visualCaptionLayout';
import {
  PreviewRatioSelection,
  VIDEO_ASPECT_PRESETS,
  VideoAspectPresetId,
  buildAutoFixedOverlayStyle,
  detectVideoAspectPreset,
} from '../utils/videoRatioPreset';
import { CustomSrtExportPanel } from './CustomSrtExportPanel';
import {
  OVERLAY_STYLE_STORAGE_KEY,
  loadSavedOverlayStyle,
} from './editor/overlayStyleConstants';
import { BlurStylePanel } from './editor/BlurStylePanel';
import { VideoPreviewPlayer } from './editor/VideoPreviewPlayer';
import { SubtitleTable } from './editor/SubtitleTable';
import type { AutoBlurDetectionResult } from '../utils/autoBlurDetector';

export type LeftSlideTab = 'studio' | 'style' | 'glossary';
export type StyleSubTab = 'layout_blur' | 'text_highlights';
export type PlatformLayoutMode = 'auto' | 'android_apk' | 'desktop_app';

export interface SubtitleEditorActions {
  pauseVideo: () => void;
  openVideoPicker: () => void;
  seekToTime: (timeSec: number) => void;
  getCurrentPlaybackTime?: () => number;
}

interface SubtitleEditorProps {
  uiLanguage: UILanguage;
  targetLanguage: TargetLanguageMode;
  slangMode: boolean;
  mediaFile: File | null;
  onSelectMediaFile: (file: File) => void;
  segments: SubtitleSegment[];
  onUpdateSegment: (id: number, changes: Partial<SubtitleSegment>) => void;
  onDeleteSegment: (id: number) => void;
  onAddSegment: () => void;
  onShiftAllTimestamps: (offsetSeconds: number) => void;
  onRetranslateLine: (id: number, forceSlang?: boolean) => void;
  onAutoSplitLongSegments?: (maxCharsPerSegment: number) => void;
  onSplitSingleSegment?: (id: number) => void;
  onMergeSegmentWithNext?: (id: number) => void;
  onFindAndReplaceAll?: (
    findQuery: string,
    replaceWith: string,
    scope: 'burmese' | 'all'
  ) => number;
  undoCount?: number;
  onUndo?: () => void;
  glossaryEntries?: GlossaryEntry[];
  srtStylingConfig?: SrtStylingConfig;
  onChangeSrtStylingConfig?: (next: SrtStylingConfig) => void;
  onDownloadCustomStyledSrt?: (config: SrtStylingConfig) => void;
  onDownloadCustomStyledAss?: (
    config: SrtStylingConfig,
    videoDimensions?: { width: number; height: number } | null
  ) => void;
  onCopyCustomStyledSrt?: (config: SrtStylingConfig) => Promise<boolean> | boolean;
  onApplyStylingToEditorLines?: (config: SrtStylingConfig) => void;
  onStripTagsFromEditorLines?: () => void;
  onEnsureEnglishTranslations: () => void;
  onAppendLog?: (stage: string, message: string, level?: LogLevel) => void;
  isProcessing: boolean;
  studioSlot?: React.ReactNode;
  pipelineSlot?: React.ReactNode;
  glossarySlot?: React.ReactNode;
  activeLeftTab?: LeftSlideTab;
  onSelectLeftTab?: (tab: LeftSlideTab) => void;
  styleSubTab?: StyleSubTab;
  onSelectStyleSubTab?: (subTab: StyleSubTab) => void;
  isLeftSlideOpen?: boolean;
  onToggleLeftSlide?: () => void;
  platformLayout?: PlatformLayoutMode;
  onChangePlatformLayout?: (mode: PlatformLayoutMode) => void;
  overlayStyle?: OverlayStyleConfig;
  onChangeOverlayStyle?: React.Dispatch<React.SetStateAction<OverlayStyleConfig>>;
  onVideoDimensionsChange?: (dims: { width: number; height: number } | null) => void;
  onOverlayModeChange?: (mode: OverlayDisplayMode) => void;
  onSelectedSegmentChange?: (segment: SubtitleSegment | null) => void;
  onOpenRenderMp4?: () => void;
  onDownloadPrimarySrt?: () => void;
  autoBlurResult?: AutoBlurDetectionResult | null;
  isDetectingAutoBlur?: boolean;
  onRunAutoBlurDetection?: () => void;
  editorActionsRef?: React.MutableRefObject<SubtitleEditorActions | null>;
  previewSourceMode?: PreviewSourceMode;
  hasRenderedRecapOutput?: boolean;
  onChangePreviewSourceMode?: (mode: PreviewSourceMode) => void;
  cachedUnmergedOcrCount?: number;
  onSyncCachedVisualOcr?: () => void;
  recapBurnedInSubtitles?: boolean;
  recapSubtitleTrackView?: 'original_remapped' | 'recap_script';
  hasRemappedOriginalRecapTrack?: boolean;
  onChangeRecapSubtitleTrackView?: (view: 'original_remapped' | 'recap_script') => void;
}

export const SubtitleEditor: React.FC<SubtitleEditorProps> = ({
  uiLanguage,
  targetLanguage,
  slangMode,
  mediaFile,
  onSelectMediaFile,
  segments,
  onUpdateSegment,
  onDeleteSegment,
  onAddSegment,
  onShiftAllTimestamps,
  onRetranslateLine,
  onAutoSplitLongSegments,
  onSplitSingleSegment,
  onMergeSegmentWithNext,
  onFindAndReplaceAll,
  undoCount,
  onUndo,
  glossaryEntries = [],
  srtStylingConfig,
  onChangeSrtStylingConfig,
  onDownloadCustomStyledSrt,
  onDownloadCustomStyledAss,
  onCopyCustomStyledSrt,
  onApplyStylingToEditorLines,
  onStripTagsFromEditorLines,
  onEnsureEnglishTranslations,
  onAppendLog,
  isProcessing,
  studioSlot,
  pipelineSlot,
  glossarySlot,
  activeLeftTab,
  onSelectLeftTab,
  styleSubTab,
  onSelectStyleSubTab,
  isLeftSlideOpen,
  onToggleLeftSlide,
  platformLayout = 'auto',
  onChangePlatformLayout,
  overlayStyle: controlledOverlayStyle,
  onChangeOverlayStyle,
  onVideoDimensionsChange,
  onOverlayModeChange,
  onSelectedSegmentChange,
  onOpenRenderMp4,
  onDownloadPrimarySrt,
  autoBlurResult,
  isDetectingAutoBlur,
  onRunAutoBlurDetection,
  editorActionsRef,
  previewSourceMode = 'original',
  hasRenderedRecapOutput = false,
  onChangePreviewSourceMode,
  cachedUnmergedOcrCount = 0,
  onSyncCachedVisualOcr,
  recapBurnedInSubtitles = false,
  recapSubtitleTrackView = 'recap_script',
  hasRemappedOriginalRecapTrack = false,
  onChangeRecapSubtitleTrackView,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(30);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const [overlayMode, setOverlayMode] = useState<OverlayDisplayMode>(targetLanguage);
  const [internalOverlayStyle, setInternalOverlayStyle] = useState<OverlayStyleConfig>(
    loadSavedOverlayStyle
  );
  const overlayStyle = controlledOverlayStyle ?? internalOverlayStyle;
  const setOverlayStyle: React.Dispatch<React.SetStateAction<OverlayStyleConfig>> =
    onChangeOverlayStyle ?? setInternalOverlayStyle;
  const [internalSlideOpen, setInternalSlideOpen] = useState<boolean>(true);
  const [internalLeftTab, setInternalLeftTab] = useState<LeftSlideTab>('studio');
  const [internalStyleSubTab, setInternalStyleSubTab] = useState<StyleSubTab>('layout_blur');
  const [isCinemaMode, setIsCinemaMode] = useState<boolean>(false);
  const [videoDimensions, setVideoDimensions] = useState<{ width: number; height: number } | null>(
    null
  );
  const [previewRatioSelection, setPreviewRatioSelection] =
    useState<PreviewRatioSelection>('auto');

  const [selectedSegmentId, setSelectedSegmentId] = useState<number | null>(
    segments[0]?.id ?? null
  );

  const currentStyleSubTab = styleSubTab ?? internalStyleSubTab;
  const handleSelectStyleSubTab = (nextSub: StyleSubTab) => {
    if (onSelectStyleSubTab) {
      onSelectStyleSubTab(nextSub);
    } else {
      setInternalStyleSubTab(nextSub);
    }
  };

  const detectedAspectPreset = useMemo(
    () =>
      videoDimensions
        ? detectVideoAspectPreset(videoDimensions.width, videoDimensions.height)
        : VIDEO_ASPECT_PRESETS['16:9'],
    [videoDimensions]
  );

  const activeAspectPreset = useMemo(
    () =>
      previewRatioSelection === 'auto'
        ? detectedAspectPreset
        : VIDEO_ASPECT_PRESETS[previewRatioSelection],
    [previewRatioSelection, detectedAspectPreset]
  );

  const autoFitByRatioEnabled = overlayStyle.autoFitByRatio ?? true;

  const applyRatioAutoFix = (presetId: VideoAspectPresetId, dimLabel?: string) => {
    const preset = VIDEO_ASPECT_PRESETS[presetId] ?? VIDEO_ASPECT_PRESETS['16:9'];
    setOverlayStyle((prev) => buildAutoFixedOverlayStyle(presetId, prev));
    onAppendLog?.(
      'Ratio Auto-Fix',
      uiLanguage === 'my'
        ? `Video Ratio (${preset.shortLabel}${dimLabel ? ` · ${dimLabel}` : ''}) အလိုက် Blur အကွက်နှင့် စာတန်းထိုး (Y:${preset.autoFix.yPercent}%, W:${preset.autoFix.blurWidthPercent}%, Max:${preset.autoFix.maxCharsPerScreen}L) Auto-Fix ချိန်ညှိပြီးပါပြီ။`
        : `Auto-fixed Blur box & Subtitle text for ${preset.shortLabel}${dimLabel ? ` (${dimLabel})` : ''} (Y:${preset.autoFix.yPercent}%, W:${preset.autoFix.blurWidthPercent}%, Max:${preset.autoFix.maxCharsPerScreen} chars).`,
      'info'
    );
  };

  const handleSelectPreviewRatio = (nextRatio: PreviewRatioSelection) => {
    setPreviewRatioSelection(nextRatio);
    const targetPresetId: VideoAspectPresetId =
      nextRatio === 'auto' ? detectedAspectPreset.id : nextRatio;
    if (autoFitByRatioEnabled) {
      applyRatioAutoFix(
        targetPresetId,
        nextRatio === 'auto' && videoDimensions
          ? `${videoDimensions.width}×${videoDimensions.height}`
          : undefined
      );
    }
  };

  const leftSlideOpen = isLeftSlideOpen ?? internalSlideOpen;
  const currentLeftTab = activeLeftTab ?? internalLeftTab;

  const handleToggleSlide = () => {
    if (onToggleLeftSlide) {
      onToggleLeftSlide();
    } else {
      setInternalSlideOpen((prev) => !prev);
    }
  };

  const handleOpenLeftTab = (tab: LeftSlideTab) => {
    if (onSelectLeftTab) {
      onSelectLeftTab(tab);
    } else {
      setInternalLeftTab(tab);
    }
    if (!leftSlideOpen) {
      handleToggleSlide();
    }
  };

  // Keep Video Preview overlayMode synchronized when user changes targetLanguage in SettingsBar
  useEffect(() => {
    setOverlayMode(targetLanguage);
  }, [targetLanguage]);

  // Create and clean up Object URL when mediaFile changes
  useEffect(() => {
    setIsPlaying(false);
    setCurrentTime(0);
    setVideoDimensions(null);
    if (!mediaFile) {
      setMediaUrl(null);
      return;
    }
    const url = URL.createObjectURL(mediaFile);
    setMediaUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [mediaFile]);

  // Update fallback timeline duration from segments when no media file is loaded
  useEffect(() => {
    if (!mediaFile && segments.length > 0) {
      const maxEnd = Math.max(...segments.map((s) => s.endTime), 25);
      setDuration(maxEnd + 2);
    }
  }, [mediaFile, segments]);

  // Simulated clock when previewing without a loaded video file
  useEffect(() => {
    if (mediaUrl || !isPlaying) return;
    const interval = window.setInterval(() => {
      setCurrentTime((prev) => {
        if (prev + 0.05 >= duration) {
          setIsPlaying(false);
          return 0;
        }
        return Number((prev + 0.05).toFixed(3));
      });
    }, 50);
    return () => window.clearInterval(interval);
  }, [mediaUrl, isPlaying, duration]);

  // Track 1 (Audio): active spoken audio segment at current playback timestamp
  const activeAudioSegment = useMemo(
    () =>
      segments.find(
        (s) => !isVisualOcrSegment(s) && currentTime >= s.startTime && currentTime <= s.endTime
      ) ?? null,
    [segments, currentTime]
  );

  // Track 2 (Visual OCR): all active floating on-screen captions at current playback timestamp
  const allVisualOcrSegments = useMemo(
    () => segments.filter((s) => isVisualOcrSegment(s)),
    [segments]
  );

  const activeVisualSegments = useMemo(
    () =>
      allVisualOcrSegments.filter(
        (s) => currentTime >= s.startTime && currentTime <= s.endTime
      ),
    [allVisualOcrSegments, currentTime]
  );

  const handleJumpToNextVisualOcr = () => {
    if (allVisualOcrSegments.length === 0) return;
    const nextVis =
      allVisualOcrSegments.find((s) => s.startTime > currentTime + 0.15) ??
      allVisualOcrSegments[0];
    if (!nextVis) return;
    setSelectedSegmentId(nextVis.id);
    const seekTarget = Number((nextVis.startTime + 0.05).toFixed(3));
    if (videoRef.current) {
      videoRef.current.currentTime = seekTarget;
    }
    setCurrentTime(seekTarget);
  };

  // Combined active segment reference for table row highlight & timecode HUD
  const activeTimedSegment = activeAudioSegment ?? activeVisualSegments[0] ?? null;

  const selectedSegment = useMemo(
    () => segments.find((s) => s.id === selectedSegmentId) ?? null,
    [segments, selectedSegmentId]
  );

  // Sync selectedSegmentId with video playback currentTime
  useEffect(() => {
    if (isPlaying && activeTimedSegment && activeTimedSegment.id !== selectedSegmentId) {
      setSelectedSegmentId(activeTimedSegment.id);
    }
  }, [isPlaying, activeTimedSegment, selectedSegmentId]);

  // Persist overlay style changes to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(OVERLAY_STYLE_STORAGE_KEY, JSON.stringify(overlayStyle));
    } catch {
      // ignore storage errors
    }
  }, [overlayStyle]);

  const updateOverlayStyle = (partial: Partial<OverlayStyleConfig>) => {
    setOverlayStyle((prev) => {
      const next = { ...prev, ...partial };
      if (typeof partial.xPercent === 'number') {
        const clampedX = Math.max(2, Math.min(98, Math.round(partial.xPercent)));
        next.xPercent = clampedX;
        next.xStep = Math.max(0, Math.min(16, Math.round((clampedX - 10) / 5)));
      }
      if (typeof partial.yPercent === 'number') {
        const clampedY = Math.max(2, Math.min(98, Math.round(partial.yPercent)));
        next.yPercent = clampedY;
        next.yStep = Math.max(0, Math.min(18, Math.round((clampedY - 5) / 5)));
      }
      if (typeof partial.blurXPercent === 'number') {
        next.blurXPercent = Math.max(2, Math.min(98, Math.round(partial.blurXPercent)));
      }
      if (typeof partial.blurYPercent === 'number') {
        next.blurYPercent = Math.max(2, Math.min(98, Math.round(partial.blurYPercent)));
      }
      if (typeof partial.blurWidthPercent === 'number') {
        next.blurWidthPercent = Math.max(15, Math.min(100, Math.round(partial.blurWidthPercent)));
      }
      if (typeof partial.blurHeightPercent === 'number') {
        next.blurHeightPercent = Math.max(4, Math.min(35, Math.round(partial.blurHeightPercent)));
      }
      return next;
    });
  };

  const episodeSourceLang = useMemo(
    () => detectTranscriptSourceLanguage(segments),
    [segments]
  );
  const isEnglishSource = episodeSourceLang === 'en';
  const secondaryShortLabelMy = isEnglishSource ? 'တရုတ် (中文)' : 'English';
  const secondaryShortLabelEn = isEnglishSource ? 'Chinese (中文)' : 'English';
  const bilingualTag = isEnglishSource ? 'MY+ZH' : 'MY+EN';

  // Track 2 Floating Visual Captions (active at playback time, selected visual_ocr row, or first OCR preview when paused at t≈0)
  const firstVisualOcrSegment = allVisualOcrSegments[0] ?? null;

  const displayedVisualSegments = useMemo(() => {
    if (activeVisualSegments.length > 0) return activeVisualSegments;
    if (!isPlaying && selectedSegment && isVisualOcrSegment(selectedSegment)) {
      return [selectedSegment];
    }
    if (
      !isPlaying &&
      currentTime <= 0.25 &&
      (!selectedSegment || !isVisualOcrSegment(selectedSegment)) &&
      firstVisualOcrSegment
    ) {
      return [firstVisualOcrSegment];
    }
    return [];
  }, [activeVisualSegments, isPlaying, selectedSegment, currentTime, firstVisualOcrSegment]);

  const activeVisualCaptions = useMemo(
    () =>
      displayedVisualSegments.map((seg) => {
        const resolved = resolveSegmentLanguages(seg, slangMode, episodeSourceLang);
        const pos = resolveVisualCaptionPosition(seg, displayedVisualSegments);
        return {
          segment: seg,
          myanmar: resolved.myanmar || '',
          secondary: resolved.secondary || '',
          xPct: pos.xPct,
          yPct: pos.yPct,
        };
      }),
    [displayedVisualSegments, slangMode, episodeSourceLang]
  );

  // Track 1 Bottom Audio Subtitle & Blur visibility:
  // Strictly spoken audio only. Hide bottom box & bottom blur during playback silence or visual-only moments.
  const firstAudioSegment = useMemo(
    () => segments.find((s) => !isVisualOcrSegment(s)) ?? null,
    [segments]
  );

  const showBottomAudioOverlay = useMemo(() => {
    if (activeAudioSegment) return true;
    const isInitialPausedPreview =
      !isPlaying && currentTime <= 0.25 && (!selectedSegment || !isVisualOcrSegment(selectedSegment));
    if (displayedVisualSegments.length > 0 && !isInitialPausedPreview) return false;
    if (isPlaying && segments.length > 0) return false;
    return true;
  }, [
    activeAudioSegment,
    displayedVisualSegments.length,
    isPlaying,
    currentTime,
    selectedSegment,
    segments.length,
  ]);

  const displayedOverlaySegment = useMemo(() => {
    if (activeAudioSegment) return activeAudioSegment;
    if (!showBottomAudioOverlay) return null;

    const selectedInRange =
      selectedSegment &&
      !isVisualOcrSegment(selectedSegment) &&
      currentTime >= selectedSegment.startTime &&
      currentTime <= selectedSegment.endTime;
    if (selectedInRange) return selectedSegment;

    const isInitialPausedPreview =
      !isPlaying &&
      currentTime <= 0.25 &&
      (!selectedSegment || !isVisualOcrSegment(selectedSegment));
    if (isInitialPausedPreview && firstAudioSegment) return firstAudioSegment;

    return null;
  }, [
    activeAudioSegment,
    showBottomAudioOverlay,
    selectedSegment,
    firstAudioSegment,
    currentTime,
    isPlaying,
  ]);

  const resolvedOverlay = useMemo(
    () =>
      displayedOverlaySegment
        ? resolveSegmentLanguages(displayedOverlaySegment, slangMode, episodeSourceLang)
        : null,
    [displayedOverlaySegment, slangMode, episodeSourceLang]
  );

  const maxCharsPerScreen = overlayStyle.maxCharsPerScreen ?? 48;
  const pagedOverlay = useMemo(
    () =>
      displayedOverlaySegment
        ? getPagedSegmentAtTimestamp(
            displayedOverlaySegment,
            currentTime,
            maxCharsPerScreen,
            slangMode,
            episodeSourceLang
          )
        : null,
    [displayedOverlaySegment, currentTime, maxCharsPerScreen, slangMode, episodeSourceLang]
  );

  const longSegmentsCount = useMemo(() => {
    const threshold = maxCharsPerScreen > 0 ? maxCharsPerScreen : 52;
    return segments.filter((seg) => {
      const r = resolveSegmentLanguages(seg, slangMode, episodeSourceLang);
      return (
        r.myanmar.trim().length > threshold ||
        seg.originalText.trim().length > threshold + 15 ||
        seg.burmeseText.split('\n').length > 2
      );
    }).length;
  }, [segments, maxCharsPerScreen, slangMode, episodeSourceLang]);

  const missingEnglishCount = useMemo(
    () =>
      segments.filter((s) => segmentNeedsSecondaryTranslation(s, episodeSourceLang)).length,
    [segments, episodeSourceLang]
  );

  // Sync shared stage state up to App.tsx for ExportModal
  useEffect(() => {
    onVideoDimensionsChange?.(videoDimensions);
  }, [videoDimensions, onVideoDimensionsChange]);

  useEffect(() => {
    onOverlayModeChange?.(overlayMode);
  }, [overlayMode, onOverlayModeChange]);

  useEffect(() => {
    onSelectedSegmentChange?.(selectedSegment);
  }, [selectedSegment, onSelectedSegmentChange]);

  /**
   * Clicking a subtitle row seeks the HTML5 <video> element directly to `seg.startTime`
   * and synchronizes `currentTime`.
   */
  const handleRowSelectAndSeek = (seg: SubtitleSegment) => {
    setSelectedSegmentId(seg.id);
    setCurrentTime(seg.startTime);

    if (videoRef.current) {
      try {
        videoRef.current.currentTime = seg.startTime;
      } catch {
        // Ignore if media metadata hasn't loaded yet
      }
      if (mediaUrl) {
        videoRef.current.play().catch(() => {});
        setIsPlaying(true);
      }
    }
  };

  const handleTogglePlay = () => {
    if (videoRef.current && mediaUrl) {
      if (videoRef.current.paused) {
        videoRef.current.play().catch(() => {});
        setIsPlaying(true);
      } else {
        videoRef.current.pause();
        setIsPlaying(false);
      }
    } else {
      setIsPlaying((prev) => !prev);
    }
  };

  const handlePauseVideo = () => {
    if (videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
      setIsPlaying(false);
    }
  };

  const handleReplaySelectedLine = () => {
    const target = selectedSegment || segments[0];
    if (!target) return;
    handleRowSelectAndSeek(target);
  };

  const handleStepSegment = (direction: -1 | 1) => {
    if (segments.length === 0) return;
    const currentIndex = segments.findIndex((s) => s.id === selectedSegmentId);
    const nextIndex =
      currentIndex === -1
        ? 0
        : Math.max(0, Math.min(segments.length - 1, currentIndex + direction));
    const target = segments[nextIndex];
    if (target) {
      handleRowSelectAndSeek(target);
    }
  };

  const handleTimelineScrub = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newTime = parseFloat(e.target.value);
    setCurrentTime(newTime);
    if (videoRef.current) {
      try {
        videoRef.current.currentTime = newTime;
      } catch {
        // Ignore if video metadata is not ready
      }
    }
    const match = segments.find((s) => newTime >= s.startTime && newTime <= s.endTime);
    if (match) {
      setSelectedSegmentId(match.id);
    }
  };

  const handleToggleMute = () => {
    if (videoRef.current) {
      videoRef.current.muted = !isMuted;
    }
    setIsMuted((prev) => !prev);
  };

  useEffect(() => {
    if (!editorActionsRef) return;
    editorActionsRef.current = {
      pauseVideo: handlePauseVideo,
      openVideoPicker: () => fileInputRef.current?.click(),
      seekToTime: (timeSec: number) => {
        setCurrentTime(timeSec);
        if (videoRef.current) {
          try {
            videoRef.current.currentTime = timeSec;
          } catch {
            // Ignore if metadata not loaded
          }
        }
      },
      getCurrentPlaybackTime: () => {
        if (videoRef.current && Number.isFinite(videoRef.current.currentTime)) {
          return videoRef.current.currentTime;
        }
        return currentTime;
      },
    };
    return () => {
      editorActionsRef.current = null;
    };
  }, [currentTime, editorActionsRef]);

  const leftSlideTabs: {
    id: LeftSlideTab;
    labelMy: string;
    labelEn: string;
    icon: React.ReactNode;
  }[] = [
    {
      id: 'studio',
      labelMy: 'Studio',
      labelEn: 'Studio',
      icon: <Clapperboard className="w-3.5 h-3.5" />,
    },
    {
      id: 'style',
      labelMy: 'စတိုင်',
      labelEn: 'Style',
      icon: <Palette className="w-3.5 h-3.5" />,
    },
    {
      id: 'glossary',
      labelMy: 'အဘိဓာန်',
      labelEn: 'Glossary',
      icon: <BookOpen className="w-3.5 h-3.5" />,
    },
  ];

  const isForcedAndroidApk = platformLayout === 'android_apk';
  const isForcedDesktopApp = platformLayout === 'desktop_app';

  return (
    <section
      id="editor"
      aria-label="Adaptive Studio Workspace: Android APK Mobile Mode & Desktop Widescreen Studio Mode"
      className={
        isForcedAndroidApk
          ? 'max-w-[520px] w-full mx-auto flex flex-col items-stretch bg-slate-950 border-2 border-indigo-500/40 rounded-2xl overflow-hidden min-h-[calc(100vh-84px)] pb-16 shadow-2xl relative'
          : isForcedDesktopApp
          ? 'flex-1 min-h-0 flex flex-row items-stretch bg-slate-950 border border-slate-800/90 rounded-xl overflow-hidden h-full'
          : 'flex-1 min-h-0 flex flex-col lg:flex-row items-stretch bg-slate-950 border border-slate-800/90 rounded-xl overflow-hidden min-h-[calc(100vh-76px)] lg:min-h-0 lg:h-full pb-16 lg:pb-0'
      }
    >
      {/* ===================================================================== */}
      {/* LEFT SLIDE PANEL: CLEAN 3-TAB STUDIO DRAWER (STUDIO | STYLE | GLOSSARY)*/}
      {/* ===================================================================== */}
      <aside
        aria-label="Studio Workspace Drawer"
        className={
          !leftSlideOpen
            ? 'hidden'
            : isForcedAndroidApk
            ? 'order-2 w-full shrink-0 bg-slate-900/95 border-t border-slate-800/90 flex flex-col'
            : isForcedDesktopApp
            ? 'order-1 w-[380px] xl:w-[410px] shrink-0 bg-slate-900/95 border-r border-slate-800/90 flex flex-col h-full min-h-0'
            : 'order-2 lg:order-1 w-full lg:w-[380px] xl:w-[410px] shrink-0 bg-slate-900/95 border-t lg:border-t-0 lg:border-r border-slate-800/90 flex flex-col lg:h-full lg:min-h-0'
        }
      >
        {/* Drawer Header with 3 Core Tabs + Collapse Button */}
        <div className="px-2.5 py-2 bg-slate-950/90 border-b border-slate-800/90 flex items-center gap-2 shrink-0">
          <div className="flex-1 grid grid-cols-3 gap-1 p-0.5 bg-slate-900/90 border border-slate-800 rounded-lg">
            {leftSlideTabs.map((tab) => {
              const isActive = currentLeftTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => handleOpenLeftTab(tab.id)}
                  className={`inline-flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-md text-xs font-semibold transition-colors cursor-pointer font-myanmar ${
                    isActive
                      ? 'bg-indigo-600 text-white shadow-sm'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/70'
                  }`}
                >
                  {tab.icon}
                  <span className="truncate">
                    {uiLanguage === 'my' ? tab.labelMy : tab.labelEn}
                  </span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={handleToggleSlide}
            title={
              uiLanguage === 'my'
                ? 'ဘယ်ဘက် Drawer ပိတ်၍ Video Preview အကျယ်ကြည့်ရန်'
                : 'Collapse drawer to maximize video preview'
            }
            aria-label={uiLanguage === 'my' ? 'Drawer ပိတ်ရန်' : 'Hide drawer'}
            className="p-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-800 transition-colors cursor-pointer shrink-0"
          >
            <PanelLeftClose className="w-3.5 h-3.5 text-indigo-400" />
          </button>
        </div>

        {/* Independent Smooth Scrollable Drawer Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3">
          {/* TAB 1: UNIFIED STUDIO (Keep-Alive Mounted so switching to Style/Glossary never interrupts active jobs) */}
          <div className={currentLeftTab === 'studio' ? 'block' : 'hidden'}>
            {studioSlot ?? pipelineSlot}
          </div>

          {/* TAB 2: UNIFIED STYLE (LAYOUT & BLUR | TEXT & HIGHLIGHTS) */}
          {currentLeftTab === 'style' && (
            <div className="space-y-3">
              {/* 2-Segment Sub-Switcher */}
              <div className="grid grid-cols-2 gap-1 p-1 bg-slate-950 border border-slate-800 rounded-xl">
                <button
                  type="button"
                  onClick={() => handleSelectStyleSubTab('layout_blur')}
                  className={`inline-flex items-center justify-center gap-1.5 py-1.5 px-2.5 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer font-myanmar ${
                    currentStyleSubTab === 'layout_blur'
                      ? 'bg-indigo-600 text-white shadow-sm'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Sliders className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">
                    {uiLanguage === 'my' ? 'Blur & နေရာ' : 'Layout & Blur'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => handleSelectStyleSubTab('text_highlights')}
                  className={`inline-flex items-center justify-center gap-1.5 py-1.5 px-2.5 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer font-myanmar ${
                    currentStyleSubTab === 'text_highlights'
                      ? 'bg-indigo-600 text-white shadow-sm'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">
                    {uiLanguage === 'my' ? 'စာသား Highlight' : 'Text & Highlights'}
                  </span>
                </button>
              </div>

              {currentStyleSubTab === 'layout_blur' && (
                <BlurStylePanel
                  uiLanguage={uiLanguage}
                  overlayStyle={overlayStyle}
                  onUpdateOverlayStyle={updateOverlayStyle}
                  onResetOverlayStyle={setOverlayStyle}
                  activeAspectPreset={activeAspectPreset}
                  maxCharsPerScreen={maxCharsPerScreen}
                  autoBlurResult={autoBlurResult}
                  isDetectingAutoBlur={isDetectingAutoBlur}
                  onRunAutoBlurDetection={onRunAutoBlurDetection}
                />
              )}

              {currentStyleSubTab === 'text_highlights' &&
                srtStylingConfig &&
                onChangeSrtStylingConfig &&
                onDownloadCustomStyledSrt && (
                  <CustomSrtExportPanel
                    uiLanguage={uiLanguage}
                    segments={segments}
                    glossaryEntries={glossaryEntries}
                    config={srtStylingConfig}
                    onChangeConfig={onChangeSrtStylingConfig}
                    onExportCustomStyledSrt={onDownloadCustomStyledSrt}
                    onExportCustomStyledAss={
                      onDownloadCustomStyledAss
                        ? (cfg) => onDownloadCustomStyledAss(cfg, videoDimensions)
                        : undefined
                    }
                    onCopyCustomStyledSrt={onCopyCustomStyledSrt}
                    onApplyStylingToEditorLines={onApplyStylingToEditorLines}
                    onStripTagsFromEditorLines={onStripTagsFromEditorLines}
                    styleOnly={true}
                  />
                )}
            </div>
          )}

          {/* TAB 3: GLOSSARY & CHARACTER BIBLE */}
          {currentLeftTab === 'glossary' && glossarySlot}
        </div>
      </aside>

      {!leftSlideOpen && (
        /* COLLAPSED LEFT SLIDE RAIL (48px Desktop Quick-Access Bar) */
        <aside
          aria-label="Collapsed Functions Rail"
          className={
            isForcedAndroidApk
              ? 'hidden'
              : isForcedDesktopApp
              ? 'order-1 w-12 shrink-0 bg-slate-900/95 border-r border-slate-800/90 flex flex-col items-center justify-start px-3 py-3 gap-2'
              : 'hidden lg:flex lg:order-1 lg:w-12 shrink-0 bg-slate-900/95 border-r border-slate-800/90 lg:flex-col items-center justify-start px-3 py-3 gap-2'
          }
        >
          <button
            type="button"
            onClick={handleToggleSlide}
            title={
              uiLanguage === 'my'
                ? 'ဘယ်ဘက် Studio Drawer ပြန်ဖွင့်ရန်'
                : 'Open Studio Drawer'
            }
            className="p-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white transition-colors cursor-pointer"
          >
            <PanelLeftOpen className="w-4 h-4" />
          </button>

          <div className="flex lg:flex-col items-center gap-1.5">
            {leftSlideTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => handleOpenLeftTab(tab.id)}
                title={uiLanguage === 'my' ? tab.labelMy : tab.labelEn}
                className={`p-2 rounded-lg border transition-colors cursor-pointer ${
                  currentLeftTab === tab.id
                    ? 'bg-slate-800 border-indigo-500/60 text-indigo-300'
                    : 'bg-slate-950/80 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.icon}
              </button>
            ))}
          </div>
        </aside>
      )}

      {/* ===================================================================== */}
      {/* RIGHT WIDE PANE: VIDEO PREVIEW STAGE + INDEPENDENT SUBTITLE TABLE      */}
      {/* ===================================================================== */}
      <div
        className={
          isForcedAndroidApk
            ? 'order-1 flex-1 min-w-0 flex flex-col bg-slate-950'
            : isForcedDesktopApp
            ? 'order-2 flex-1 min-w-0 min-h-0 flex flex-col bg-slate-950 overflow-hidden'
            : 'order-1 lg:order-2 flex-1 min-w-0 lg:min-h-0 flex flex-col bg-slate-950 lg:overflow-hidden'
        }
      >
        <VideoPreviewPlayer
          uiLanguage={uiLanguage}
          slangMode={slangMode}
          mediaFile={mediaFile}
          mediaUrl={mediaUrl}
          videoRef={videoRef}
          fileInputRef={fileInputRef}
          onSelectMediaFile={onSelectMediaFile}
          isPlaying={isPlaying}
          isMuted={isMuted}
          currentTime={currentTime}
          duration={duration}
          onTimeUpdate={setCurrentTime}
          onDurationChange={setDuration}
          onPlayingChange={setIsPlaying}
          onTogglePlay={handleTogglePlay}
          onStepSegment={handleStepSegment}
          onReplaySelectedLine={handleReplaySelectedLine}
          onTimelineScrub={handleTimelineScrub}
          onToggleMute={handleToggleMute}
          overlayMode={overlayMode}
          onChangeOverlayMode={setOverlayMode}
          overlayStyle={overlayStyle}
          onUpdateOverlayStyle={updateOverlayStyle}
          isEnglishSource={isEnglishSource}
          secondaryShortLabelMy={secondaryShortLabelMy}
          secondaryShortLabelEn={secondaryShortLabelEn}
          bilingualTag={bilingualTag}
          missingEnglishCount={missingEnglishCount}
          onEnsureEnglishTranslations={onEnsureEnglishTranslations}
          isProcessing={isProcessing}
          activeTimedSegment={activeTimedSegment}
          selectedSegment={selectedSegment}
          displayedOverlaySegment={displayedOverlaySegment}
          showBottomAudioOverlay={showBottomAudioOverlay}
          activeVisualCaptions={activeVisualCaptions}
          onUpdateVisualCaptionPosition={(segmentId, position) =>
            onUpdateSegment(segmentId, { position })
          }
          resolvedOverlay={resolvedOverlay}
          pagedOverlay={pagedOverlay}
          srtStylingConfig={srtStylingConfig}
          videoDimensions={videoDimensions}
          onVideoDimensionsChange={setVideoDimensions}
          previewRatioSelection={previewRatioSelection}
          detectedAspectPreset={detectedAspectPreset}
          activeAspectPreset={activeAspectPreset}
          autoFitByRatioEnabled={autoFitByRatioEnabled}
          onSelectPreviewRatio={handleSelectPreviewRatio}
          onApplyRatioAutoFix={applyRatioAutoFix}
          leftSlideOpen={leftSlideOpen}
          onToggleSlide={handleToggleSlide}
          isCinemaMode={isCinemaMode}
          onToggleCinemaMode={() => setIsCinemaMode((prev) => !prev)}
          onOpenRenderMp4={onOpenRenderMp4}
          onDownloadPrimarySrt={onDownloadPrimarySrt}
          subtitlesCount={segments.length}
          previewSourceMode={previewSourceMode}
          hasRenderedRecapOutput={hasRenderedRecapOutput}
          onChangePreviewSourceMode={onChangePreviewSourceMode}
          visualOcrCount={allVisualOcrSegments.length}
          cachedUnmergedOcrCount={cachedUnmergedOcrCount}
          onJumpToNextVisualOcr={handleJumpToNextVisualOcr}
          onSyncCachedVisualOcr={onSyncCachedVisualOcr}
          recapBurnedInSubtitles={recapBurnedInSubtitles}
          recapSubtitleTrackView={recapSubtitleTrackView}
          hasRemappedOriginalRecapTrack={hasRemappedOriginalRecapTrack}
          onChangeRecapSubtitleTrackView={onChangeRecapSubtitleTrackView}
        />

        {/* Interactive Subtitle Table (fills remaining desktop viewport height) */}
        {!isCinemaMode && (
          <SubtitleTable
            uiLanguage={uiLanguage}
            segments={segments}
            selectedSegmentId={selectedSegmentId}
            activeTimedSegmentId={activeTimedSegment?.id ?? null}
            slangMode={slangMode}
            episodeSourceLang={episodeSourceLang}
            isEnglishSource={isEnglishSource}
            secondaryShortLabelEn={secondaryShortLabelEn}
            maxCharsPerScreen={maxCharsPerScreen}
            longSegmentsCount={longSegmentsCount}
            isProcessing={isProcessing}
            onRowSelectAndSeek={handleRowSelectAndSeek}
            onSelectSegmentId={setSelectedSegmentId}
            onUpdateSegment={onUpdateSegment}
            onDeleteSegment={onDeleteSegment}
            onAddSegment={onAddSegment}
            onRetranslateLine={onRetranslateLine}
            onAutoSplitLongSegments={onAutoSplitLongSegments}
            onSplitSingleSegment={onSplitSingleSegment}
            onMergeSegmentWithNext={onMergeSegmentWithNext}
            onFindAndReplaceAll={onFindAndReplaceAll}
            undoCount={undoCount}
            onUndo={onUndo}
            onShiftAllTimestamps={onShiftAllTimestamps}
            onDownloadPrimarySrt={onDownloadPrimarySrt}
          />
        )}
      </div>

      {/* ===================================================================== */}
      {/* ANDROID APK / MOBILE BOTTOM NAVIGATION BAR (CLEAN 4-TAB BAR)          */}
      {/* Preview | Studio | Style | Glossary                                   */}
      {/* ===================================================================== */}
      <nav
        aria-label="Mobile Studio Bottom Navigation Bar"
        className={
          isForcedAndroidApk
            ? 'fixed bottom-0 left-1/2 -translate-x-1/2 w-full max-w-[520px] z-40 bg-slate-950/95 backdrop-blur-md border-t border-indigo-500/40 px-2 py-1.5 shadow-2xl'
            : isForcedDesktopApp
            ? 'hidden'
            : 'fixed bottom-0 inset-x-0 z-40 lg:hidden bg-slate-950/95 backdrop-blur-md border-t border-slate-800/90 px-2 py-1.5 shadow-2xl'
        }
      >
        <div className="grid grid-cols-4 gap-1">
          {/* Tab 0: Video Preview & Subtitles */}
          <button
            type="button"
            onClick={() => {
              if (leftSlideOpen) {
                handleToggleSlide();
              }
              setIsCinemaMode(false);
            }}
            className={`min-h-[46px] flex flex-col items-center justify-center gap-0.5 rounded-lg px-1.5 py-1 text-[11px] font-medium transition-colors cursor-pointer font-myanmar ${
              !leftSlideOpen
                ? 'bg-emerald-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
            }`}
          >
            <ListVideo className="w-4 h-4 shrink-0" />
            <span className="truncate max-w-full">
              {uiLanguage === 'my' ? 'Preview' : 'Preview'}
            </span>
          </button>

          {/* Tabs 1..3: Studio | Style | Glossary */}
          {leftSlideTabs.map((tab) => {
            const isTabActive = leftSlideOpen && currentLeftTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => handleOpenLeftTab(tab.id)}
                className={`min-h-[46px] flex flex-col items-center justify-center gap-0.5 rounded-lg px-1.5 py-1 text-[11px] font-medium transition-colors cursor-pointer font-myanmar ${
                  isTabActive
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
                }`}
              >
                {tab.icon}
                <span className="truncate max-w-full">
                  {uiLanguage === 'my' ? tab.labelMy : tab.labelEn}
                </span>
              </button>
            );
          })}
        </div>

        {/* Quick Mode Switcher Strip when in forced Android APK mode */}
        {isForcedAndroidApk && onChangePlatformLayout && (
          <div className="mt-1 pt-1 border-t border-slate-800/80 flex items-center justify-between px-2 text-[10px] text-slate-400 font-myanmar">
            <span className="inline-flex items-center gap-1 text-indigo-300 font-semibold">
              <Smartphone className="w-3 h-3 text-indigo-400" />
              <span>Android APK Mobile UI</span>
            </span>
            <button
              type="button"
              onClick={() => onChangePlatformLayout('desktop_app')}
              className="inline-flex items-center gap-1 text-emerald-300 hover:text-emerald-200 underline cursor-pointer"
            >
              <Monitor className="w-3 h-3" />
              <span>{uiLanguage === 'my' ? 'Desktop UI သို့ပြောင်းရန်' : 'Switch to Desktop UI'}</span>
            </button>
          </div>
        )}
      </nav>
    </section>
  );
};
