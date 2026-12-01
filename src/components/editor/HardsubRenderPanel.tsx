import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clapperboard,
  Download,
  EyeOff,
  FileText,
  Film,
  ImagePlus,
  Play,
  Square,
  Subtitles,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  LogLevel,
  LogoCornerPosition,
  OverlayDisplayMode,
  OverlayStyleConfig,
  PreviewSourceMode,
  RenderTextSourceMode,
  SrtStylingConfig,
  SubtitleSegment,
  UILanguage,
  VideoExportProgress,
  VideoExportQuality,
  VideoExportResolution,
} from '../../types/subtitle';
import {
  clampVideoZoom,
  resolveOverlayMaskCover,
} from '../../utils/videoRatioPreset';
import {
  clampLogoOpacity,
  clampLogoScalePct,
  compressLogoImageToDataUrl,
  resolveChannelBranding,
  sanitizeChannelHandle,
} from '../../utils/channelBranding';
import {
  renderHardsubVideoMp4,
  renderHardsubVideoViaNativeFfmpeg,
  triggerMp4Download,
} from '../../services/videoRenderService';

export interface LiveHardsubRenderStatus {
  isRendering: boolean;
  percent: number;
  hasFinishedVideo: boolean;
  filename?: string;
}

export interface HardsubRenderPanelProps {
  uiLanguage: UILanguage;
  mediaFile: File | null;
  isAudioOnlyMedia: boolean;
  segments: SubtitleSegment[];
  subtitleSegments?: SubtitleSegment[];
  recapSegments?: SubtitleSegment[];
  previewSourceMode?: PreviewSourceMode;
  selectedSegment: SubtitleSegment | null;
  overlayMode: OverlayDisplayMode;
  slangMode: boolean;
  overlayStyle: OverlayStyleConfig;
  onUpdateOverlayStyle?: (partial: Partial<OverlayStyleConfig>) => void;
  isEnglishSource: boolean;
  baseFileName: string;
  srtStylingConfig?: SrtStylingConfig;
  isProcessing: boolean;
  onPauseVideo: () => void;
  onRequestSelectVideo: () => void;
  onAppendLog?: (stage: string, message: string, level?: LogLevel) => void;
  onRenderStateChange?: (status: LiveHardsubRenderStatus) => void;
}

export const HardsubRenderPanel: React.FC<HardsubRenderPanelProps> = ({
  uiLanguage,
  mediaFile,
  isAudioOnlyMedia,
  segments,
  subtitleSegments,
  recapSegments,
  previewSourceMode = 'original',
  selectedSegment,
  overlayMode,
  slangMode,
  overlayStyle,
  onUpdateOverlayStyle,
  isEnglishSource,
  baseFileName,
  srtStylingConfig,
  isProcessing,
  onPauseVideo,
  onRequestSelectVideo,
  onAppendLog,
  onRenderStateChange,
}) => {
  const renderAbortRef = useRef<boolean>(false);
  const renderAbortControllerRef = useRef<AbortController | null>(null);
  const logoFileInputRef = useRef<HTMLInputElement | null>(null);
  const [brandingSectionOpen, setBrandingSectionOpen] = useState<boolean>(() =>
    Boolean(overlayStyle.enableChannelBranding)
  );
  const [logoUploadError, setLogoUploadError] = useState<string | null>(null);

  const resolvedSubtitleSegments = useMemo(
    () => subtitleSegments ?? (previewSourceMode === 'original' ? segments : []),
    [subtitleSegments, previewSourceMode, segments]
  );
  const resolvedRecapSegments = useMemo(
    () => recapSegments ?? (previewSourceMode === 'recap' ? segments : []),
    [recapSegments, previewSourceMode, segments]
  );

  // User-selectable text track for MP4 Render: Subtitle Text vs Recap Script Text vs Hide Text (Blur Only)
  const [textSourceMode, setTextSourceMode] = useState<RenderTextSourceMode>(() => {
    if (overlayStyle.hideSubtitleText) return 'none';
    if (previewSourceMode === 'recap' && resolvedRecapSegments.length > 0) return 'recap';
    if (resolvedSubtitleSegments.length > 0) return 'subtitles';
    if (resolvedRecapSegments.length > 0) return 'recap';
    return 'none';
  });

  // Keep default selection sensible when tracks become available or preview Hide-Text changes
  useEffect(() => {
    if (overlayStyle.hideSubtitleText) {
      setTextSourceMode('none');
      return;
    }
    setTextSourceMode((prev) => {
      if (prev === 'subtitles' && resolvedSubtitleSegments.length > 0) return 'subtitles';
      if (prev === 'recap' && resolvedRecapSegments.length > 0) return 'recap';
      if (prev === 'none') return 'none';
      if (previewSourceMode === 'recap' && resolvedRecapSegments.length > 0) return 'recap';
      if (resolvedSubtitleSegments.length > 0) return 'subtitles';
      if (resolvedRecapSegments.length > 0) return 'recap';
      return 'none';
    });
  }, [
    overlayStyle.hideSubtitleText,
    previewSourceMode,
    resolvedSubtitleSegments.length,
    resolvedRecapSegments.length,
  ]);

  const activeRenderSegments = useMemo(() => {
    if (textSourceMode === 'none') return [];
    if (textSourceMode === 'recap') return resolvedRecapSegments;
    return resolvedSubtitleSegments;
  }, [textSourceMode, resolvedRecapSegments, resolvedSubtitleSegments]);

  const hideTextInRender = textSourceMode === 'none';

  // Hardsub Video Render (.mp4) State
  const [renderEngine, setRenderEngine] = useState<'native_ffmpeg' | 'browser_webcodecs'>(
    'native_ffmpeg'
  );
  const [exportResolution, setExportResolution] = useState<VideoExportResolution>('720p');
  const [exportFps, setExportFps] = useState<24 | 30>(24);
  const [exportQuality, setExportQuality] = useState<VideoExportQuality>('balanced');
  const [includeAudioInExport, setIncludeAudioInExport] = useState<boolean>(true);
  const [isRenderingVideo, setIsRenderingVideo] = useState<boolean>(false);
  const [renderProgress, setRenderProgress] = useState<VideoExportProgress | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [lastRenderedVideo, setLastRenderedVideo] = useState<{
    blob: Blob;
    filename: string;
    width: number;
    height: number;
    duration: number;
    averageFps?: number;
    rendererUsed?: string;
  } | null>(null);

  // Reset rendered artifact state whenever mediaFile changes
  useEffect(() => {
    setLastRenderedVideo(null);
    setRenderProgress(null);
    setRenderError(null);
  }, [mediaFile]);

  // Notify parent header/modal of live render status so background rendering stays visible
  useEffect(() => {
    onRenderStateChange?.({
      isRendering: isRenderingVideo,
      percent: renderProgress?.percent ?? 0,
      hasFinishedVideo: Boolean(lastRenderedVideo && !isRenderingVideo),
      filename: lastRenderedVideo?.filename,
    });
  }, [isRenderingVideo, renderProgress?.percent, lastRenderedVideo, onRenderStateChange]);

  const canRenderVideo = Boolean(
    mediaFile &&
      !isAudioOnlyMedia &&
      !isProcessing &&
      (hideTextInRender || activeRenderSegments.length > 0)
  );

  const handleStartHardsubRender = async (isSampleClip: boolean) => {
    if (!canRenderVideo || !mediaFile || isRenderingVideo) return;

    onPauseVideo();

    renderAbortRef.current = false;
    renderAbortControllerRef.current = new AbortController();
    const renderSignal = renderAbortControllerRef.current.signal;
    setIsRenderingVideo(true);
    setRenderError(null);

    const sampleStart = isSampleClip
      ? Math.max(0, (selectedSegment?.startTime ?? activeRenderSegments[0]?.startTime ?? 0) - 0.3)
      : 0;

    // Pass explicit overlayStyle copy with hideSubtitleText matched to the selected Render Text Source
    const effectiveOverlayStyle: OverlayStyleConfig = {
      ...overlayStyle,
      hideSubtitleText: hideTextInRender,
    };

    const renderOpts = {
      resolution: exportResolution,
      fps: exportFps,
      quality: exportQuality,
      includeAudio: includeAudioInExport,
      startTimeSeconds: sampleStart,
      maxDurationSeconds: isSampleClip ? 5 : undefined,
      srtStylingConfig,
      hideText: hideTextInRender,
    };

    try {
      let result;
      if (renderEngine === 'native_ffmpeg') {
        try {
          result = await renderHardsubVideoViaNativeFfmpeg(
            mediaFile,
            activeRenderSegments,
            overlayMode,
            slangMode,
            effectiveOverlayStyle,
            renderOpts,
            (progressUpdate) => {
              setRenderProgress(progressUpdate);
            },
            (msg, lvl) => {
              onAppendLog?.('Native FFmpeg Render', msg, lvl);
            },
            renderSignal
          );
        } catch (nativeErr) {
          if (renderAbortRef.current || renderSignal.aborted) {
            throw nativeErr;
          }
          const errMsg = nativeErr instanceof Error ? nativeErr.message : String(nativeErr);
          onAppendLog?.(
            'Native FFmpeg Render',
            `Native FFmpeg unavailable (${errMsg}). Falling back to Browser WebCodecs (2.3x)...`,
            'warn'
          );
          result = await renderHardsubVideoMp4(
            mediaFile,
            activeRenderSegments,
            overlayMode,
            slangMode,
            effectiveOverlayStyle,
            renderOpts,
            (progressUpdate) => {
              setRenderProgress(progressUpdate);
            },
            (msg, lvl) => {
              onAppendLog?.('Video Render', msg, lvl);
            },
            () => renderAbortRef.current
          );
        }
      } else {
        result = await renderHardsubVideoMp4(
          mediaFile,
          activeRenderSegments,
          overlayMode,
          slangMode,
          effectiveOverlayStyle,
          renderOpts,
          (progressUpdate) => {
            setRenderProgress(progressUpdate);
          },
          (msg, lvl) => {
            onAppendLog?.('Video Render', msg, lvl);
          },
          () => renderAbortRef.current
        );
      }

      const secCode = isEnglishSource ? 'zh' : 'en';
      const styleSuffix =
        textSourceMode === 'none'
          ? 'blur-only'
          : textSourceMode === 'recap'
          ? 'recap-my'
          : overlayMode === 'bilingual'
          ? slangMode
            ? `slang-my-${secCode}`
            : `my-${secCode}`
          : overlayMode === 'english'
          ? secCode
          : slangMode
          ? 'slang-my'
          : 'my';

      const clipTag = isSampleClip ? '.sample5s' : '';
      const outFilename = `${baseFileName || 'subtitled_video'}.${styleSuffix}${clipTag}.mp4`;

      setLastRenderedVideo({
        blob: result.blob,
        filename: outFilename,
        width: result.width,
        height: result.height,
        duration: result.duration,
        averageFps: result.averageFps,
        rendererUsed: result.rendererUsed,
      });

      triggerMp4Download(result.blob, outFilename);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const wasAborted =
        renderAbortRef.current ||
        renderAbortControllerRef.current?.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError');
      if (wasAborted) {
        setRenderProgress({
          stage: 'cancelled',
          percent: 0,
          currentFrame: 0,
          totalFrames: 0,
          statusText:
            uiLanguage === 'my'
              ? 'ဗီဒီယို Render ပြုလုပ်ခြင်းကို ရပ်တန့်လိုက်ပါပြီ'
              : 'Video render cancelled',
        });
      } else {
        setRenderError(msg);
        onAppendLog?.('Video Render', `Render failed: ${msg}`, 'error');
      }
    } finally {
      renderAbortControllerRef.current = null;
      setIsRenderingVideo(false);
    }
  };

  const handleCancelHardsubRender = () => {
    renderAbortRef.current = true;
    renderAbortControllerRef.current?.abort();
  };

  return (
    <div className="bg-slate-950/90 border border-slate-800/90 rounded-lg p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-slate-100 font-myanmar flex items-center gap-1.5">
          <Clapperboard className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span>
            {uiLanguage === 'my'
              ? 'Hardsub ဗီဒီယို (.mp4) Render ထုတ်ရန်'
              : 'Hardsub MP4 Video Render'}
          </span>
        </span>
      </div>

      {/* Render Text Source Selector: Subtitles vs Recap Script vs Hide All Text (Blur Only) */}
      <div className="space-y-1.5 bg-slate-900/70 border border-slate-800 rounded-md p-2">
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-slate-300 font-semibold font-myanmar">
            {uiLanguage === 'my'
              ? 'ဗီဒီယိုပေါ် ထည့်မည့် စာသား ရွေးချယ်ရန်'
              : 'Select Text Track to Burn In'}
          </span>
          <span className="text-[10px] text-emerald-400 font-myanmar">
            {uiLanguage === 'my' ? 'Blur အမြဲဖုံးပါမည်' : 'Always-On Blur'}
          </span>
        </div>

        <div className="grid grid-cols-3 gap-1.5">
          <button
            type="button"
            disabled={isRenderingVideo || resolvedSubtitleSegments.length === 0}
            onClick={() => setTextSourceMode('subtitles')}
            className={`px-2 py-1.5 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer disabled:opacity-40 font-myanmar flex flex-col items-center justify-center gap-0.5 ${
              textSourceMode === 'subtitles'
                ? 'bg-indigo-600/30 border-indigo-500/80 text-indigo-100'
                : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            <Subtitles className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
            <span className="truncate max-w-full">
              {uiLanguage === 'my' ? 'စာတန်းထိုး' : 'Subtitles'}
            </span>
            <span className="text-[9.5px] font-mono-tabular opacity-75">
              {resolvedSubtitleSegments.length}
            </span>
          </button>

          <button
            type="button"
            disabled={isRenderingVideo || resolvedRecapSegments.length === 0}
            onClick={() => setTextSourceMode('recap')}
            className={`px-2 py-1.5 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer disabled:opacity-40 font-myanmar flex flex-col items-center justify-center gap-0.5 ${
              textSourceMode === 'recap'
                ? 'bg-emerald-600/30 border-emerald-500/80 text-emerald-100'
                : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            <FileText className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span className="truncate max-w-full">
              {uiLanguage === 'my' ? 'Recap Script' : 'Recap Script'}
            </span>
            <span className="text-[9.5px] font-mono-tabular opacity-75">
              {resolvedRecapSegments.length}
            </span>
          </button>

          <button
            type="button"
            disabled={isRenderingVideo}
            onClick={() => setTextSourceMode('none')}
            className={`px-2 py-1.5 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer disabled:opacity-40 font-myanmar flex flex-col items-center justify-center gap-0.5 ${
              textSourceMode === 'none'
                ? 'bg-amber-600/25 border-amber-500/80 text-amber-100'
                : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            <EyeOff className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span className="truncate max-w-full">
              {uiLanguage === 'my' ? 'စာသားဖျောက်' : 'Hide Text'}
            </span>
            <span className="text-[9.5px] opacity-75">
              {uiLanguage === 'my' ? 'Blur သီးသန့်' : 'Blur Only'}
            </span>
          </button>
        </div>
      </div>

      {/* Native FFmpeg (Ultrafast) vs Browser WebCodecs (2.3x) Engine Selector */}
      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          disabled={isRenderingVideo}
          onClick={() => setRenderEngine('native_ffmpeg')}
          className={`px-2 py-1.5 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer font-myanmar flex items-center justify-center gap-1 ${
            renderEngine === 'native_ffmpeg'
              ? 'bg-emerald-600/25 border-emerald-500/70 text-emerald-200'
              : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
          }`}
          title={
            uiLanguage === 'my'
              ? 'Native FFmpeg Ultrafast (libx264/libass) ဖြင့် အမြန်ဆုံး Render ထုတ်မည်'
              : 'Ultra-fast Native FFmpeg (libx264 ultrafast / libass) Hardsub Render'
          }
        >
          <Zap className="w-3 h-3 text-amber-400 shrink-0" />
          <span className="truncate">
            {uiLanguage === 'my'
              ? 'Native FFmpeg (Ultrafast)'
              : 'Native FFmpeg (Ultrafast)'}
          </span>
        </button>

        <button
          type="button"
          disabled={isRenderingVideo}
          onClick={() => setRenderEngine('browser_webcodecs')}
          className={`px-2 py-1.5 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer font-myanmar flex items-center justify-center gap-1 ${
            renderEngine === 'browser_webcodecs'
              ? 'bg-indigo-600/25 border-indigo-500/70 text-indigo-200'
              : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
          }`}
          title={
            uiLanguage === 'my'
              ? 'Browser WebCodecs GPU ဖြင့် Render ထုတ်မည်'
              : 'Browser WebCodecs GPU Hardsub Render'
          }
        >
          <Film className="w-3 h-3 text-indigo-400 shrink-0" />
          <span className="truncate">
            {uiLanguage === 'my'
              ? 'Browser GPU (2.3x)'
              : 'Browser GPU (2.3x)'}
          </span>
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <label className="bg-slate-900 border border-slate-800 rounded-md px-2.5 py-1.5 text-[11px] flex items-center justify-between gap-1">
          <span className="text-slate-400">Res:</span>
          <select
            value={exportResolution}
            disabled={isRenderingVideo}
            onChange={(e) => setExportResolution(e.target.value as VideoExportResolution)}
            className="bg-transparent text-slate-100 font-mono-tabular focus:outline-none"
          >
            <option value="original" className="bg-slate-950">Original</option>
            <option value="1080p" className="bg-slate-950">1080p</option>
            <option value="720p" className="bg-slate-950">720p</option>
            <option value="480p" className="bg-slate-950">480p</option>
          </select>
        </label>

        <label className="bg-slate-900 border border-slate-800 rounded-md px-2.5 py-1.5 text-[11px] flex items-center justify-between gap-1">
          <span className="text-slate-400">FPS:</span>
          <select
            value={exportFps}
            disabled={isRenderingVideo}
            onChange={(e) => setExportFps(Number(e.target.value) === 24 ? 24 : 30)}
            className="bg-transparent text-slate-100 font-mono-tabular focus:outline-none"
          >
            <option value={30} className="bg-slate-950">30 fps</option>
            <option value={24} className="bg-slate-950">24 fps</option>
          </select>
        </label>

        <label className="bg-slate-900 border border-slate-800 rounded-md px-2.5 py-1.5 text-[11px] flex items-center justify-between gap-1">
          <span className="text-slate-400">Quality:</span>
          <select
            value={exportQuality}
            disabled={isRenderingVideo}
            onChange={(e) => setExportQuality(e.target.value as VideoExportQuality)}
            className="bg-transparent text-slate-100 font-mono-tabular focus:outline-none"
          >
            <option value="high" className="bg-slate-950">High</option>
            <option value="balanced" className="bg-slate-950">Balanced</option>
            <option value="compact" className="bg-slate-950">Compact</option>
          </select>
        </label>

        <label className="bg-slate-900 border border-slate-800 rounded-md px-2.5 py-1.5 text-[11px] flex items-center justify-between gap-1 cursor-pointer">
          <span className="text-slate-300 font-myanmar">
            {uiLanguage === 'my' ? 'မူရင်းအသံပါ' : 'Audio'}
          </span>
          <input
            type="checkbox"
            checked={includeAudioInExport}
            disabled={isRenderingVideo}
            onChange={(e) => setIncludeAudioInExport(e.target.checked)}
            className="w-3.5 h-3.5 accent-emerald-500 cursor-pointer"
          />
        </label>
      </div>

      {/* Video Transform Controls (Mirror Flip + Centered Crop Zoom) synced 1:1 with Preview */}
      {(() => {
        const currentZoom = clampVideoZoom(overlayStyle.videoZoom);
        const isMirrored = Boolean(overlayStyle.mirrorVideo);
        const maskCover = resolveOverlayMaskCover(overlayStyle);
        return (
          <div className="bg-slate-900/90 border border-slate-800 rounded-md px-2.5 py-2 space-y-2">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-slate-300 font-medium font-myanmar">
                {uiLanguage === 'my'
                  ? 'ဗီဒီယို Mirror / Zoom ချိန်ညှိမှု'
                  : 'Video Mirror & Zoom'}
              </span>
              <span className="font-mono-tabular text-[10px] text-slate-400">
                {maskCover.isSolidBar
                  ? `Solid Bar ${Math.round(maskCover.effectiveBgOpacity * 100)}%`
                  : `Blur + ${maskCover.darkOpacityPct}% Dark`}
              </span>
            </div>

            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                disabled={isRenderingVideo || !onUpdateOverlayStyle}
                onClick={() => onUpdateOverlayStyle?.({ mirrorVideo: !isMirrored })}
                className={`px-2.5 py-1 rounded text-[11px] font-medium border transition-colors cursor-pointer disabled:opacity-50 font-myanmar ${
                  isMirrored
                    ? 'bg-indigo-600/30 border-indigo-500/70 text-indigo-200'
                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                {uiLanguage === 'my'
                  ? isMirrored
                    ? '⇄ Mirror ဖွင့်ထားသည်'
                    : '⇄ Mirror Flip ပိတ်'
                  : isMirrored
                  ? '⇄ Mirror: ON'
                  : '⇄ Mirror: OFF'}
              </button>

              <div className="flex-1 flex items-center gap-2 min-w-0">
                <span className="text-[10.5px] text-slate-400 shrink-0">Zoom:</span>
                <input
                  type="range"
                  min={1.0}
                  max={1.5}
                  step={0.05}
                  disabled={isRenderingVideo || !onUpdateOverlayStyle}
                  value={currentZoom}
                  onChange={(e) =>
                    onUpdateOverlayStyle?.({
                      videoZoom: clampVideoZoom(parseFloat(e.target.value)),
                    })
                  }
                  className="w-full accent-indigo-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg disabled:opacity-50"
                />
                <span className="font-mono-tabular text-[11px] text-indigo-300 font-semibold min-w-[38px] text-right">
                  {Math.round(currentZoom * 100)}%
                </span>
              </div>
            </div>
          </div>
        );
      })()}

      {(() => {
        const branding = resolveChannelBranding(overlayStyle);
        const corners: Array<{ id: LogoCornerPosition; label: string }> = [
          { id: 'top-left', label: uiLanguage === 'my' ? '↖ ဘယ်အပေါ်' : '↖ Top-Left' },
          { id: 'top-right', label: uiLanguage === 'my' ? '↗ ညာအပေါ်' : '↗ Top-Right' },
          { id: 'bottom-left', label: uiLanguage === 'my' ? '↙ ဘယ်အောက်' : '↙ Bottom-Left' },
          { id: 'bottom-right', label: uiLanguage === 'my' ? '↘ ညာအောက်' : '↘ Bottom-Right' },
        ];

        const handleLogoFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (!file || !onUpdateOverlayStyle) return;
          setLogoUploadError(null);
          try {
            const compressed = await compressLogoImageToDataUrl(file);
            onUpdateOverlayStyle({
              logoDataUrl: compressed,
              enableChannelBranding: true,
            });
          } catch (err) {
            setLogoUploadError(
              err instanceof Error ? err.message : 'Failed to process logo image.'
            );
          }
        };

        return (
          <div className="bg-slate-900/90 border border-slate-800 rounded-md overflow-hidden">
            <button
              type="button"
              onClick={() => setBrandingSectionOpen((prev) => !prev)}
              className="w-full px-2.5 py-2 flex items-center justify-between gap-2 text-left hover:bg-slate-800/40 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[11px] font-medium text-slate-200 font-myanmar truncate">
                  {uiLanguage === 'my'
                    ? 'Channel Logo နှင့် နာမည် Overlay'
                    : 'Channel Logo & Name Overlay'}
                </span>
                <span
                  className={`px-1.5 py-0.5 rounded text-[9.5px] font-mono-tabular border ${
                    branding.enabled
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                      : 'bg-slate-950 border-slate-800 text-slate-500'
                  }`}
                >
                  {branding.enabled ? 'ON' : 'OFF'}
                </span>
              </div>
              {brandingSectionOpen ? (
                <ChevronUp className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              )}
            </button>

            {brandingSectionOpen && (
              <div className="px-2.5 pb-2.5 pt-1 border-t border-slate-800/80 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    disabled={isRenderingVideo || !onUpdateOverlayStyle}
                    onClick={() =>
                      onUpdateOverlayStyle?.({ enableChannelBranding: !branding.enabled })
                    }
                    className={`px-2.5 py-1 rounded text-[11px] font-medium border transition-colors cursor-pointer disabled:opacity-50 font-myanmar ${
                      branding.enabled
                        ? 'bg-emerald-600/25 border-emerald-500/60 text-emerald-200'
                        : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {uiLanguage === 'my'
                      ? branding.enabled
                        ? 'Branding ဖွင့်ထားသည်'
                        : 'Branding ပိတ်ထားသည်'
                      : branding.enabled
                      ? 'Branding: ON'
                      : 'Branding: OFF'}
                  </button>

                  <div className="flex items-center gap-1.5">
                    <input
                      ref={logoFileInputRef}
                      type="file"
                      accept="image/png,image/webp"
                      className="hidden"
                      onChange={(e) => void handleLogoFileSelected(e)}
                    />
                    <button
                      type="button"
                      disabled={isRenderingVideo || !onUpdateOverlayStyle}
                      onClick={() => logoFileInputRef.current?.click()}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded text-[10.5px] font-medium bg-indigo-600/25 hover:bg-indigo-600/35 border border-indigo-500/50 text-indigo-200 cursor-pointer disabled:opacity-50 font-myanmar"
                    >
                      <ImagePlus className="w-3 h-3" />
                      <span>
                        {branding.hasLogo
                          ? uiLanguage === 'my'
                            ? 'Logo ပြောင်းရန်'
                            : 'Change Logo'
                          : uiLanguage === 'my'
                          ? 'Logo PNG တင်ရန်'
                          : 'Upload PNG/WebP'}
                      </span>
                    </button>
                    {branding.hasLogo && (
                      <button
                        type="button"
                        disabled={isRenderingVideo || !onUpdateOverlayStyle}
                        onClick={() => {
                          setLogoUploadError(null);
                          onUpdateOverlayStyle?.({ logoDataUrl: null });
                        }}
                        title={uiLanguage === 'my' ? 'Logo ဖယ်ရှားရန်' : 'Clear Logo'}
                        className="p-1 rounded bg-slate-950 hover:bg-red-950/60 border border-slate-800 hover:border-red-700/60 text-slate-400 hover:text-red-300 cursor-pointer disabled:opacity-50"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>

                {branding.logoDataUrl && (
                  <div className="flex items-center gap-2 px-2 py-1.5 rounded bg-slate-950/80 border border-slate-800">
                    <img
                      src={branding.logoDataUrl}
                      alt="Channel logo preview"
                      className="w-8 h-8 object-contain rounded bg-slate-900 border border-slate-800 shrink-0"
                    />
                    <span className="text-[10.5px] text-slate-400 font-myanmar truncate">
                      {uiLanguage === 'my'
                        ? 'Logo PNG သိမ်းဆည်းပြီး (Refresh လုပ်လည်း မပျောက်ပါ)'
                        : 'Logo saved (persisted across refreshes)'}
                    </span>
                  </div>
                )}

                {logoUploadError && (
                  <p className="text-[10.5px] text-red-300 bg-red-950/40 border border-red-900/50 rounded px-2 py-1">
                    {logoUploadError}
                  </p>
                )}

                <div className="space-y-1">
                  <label className="block text-[10.5px] text-slate-400 font-myanmar">
                    {uiLanguage === 'my'
                      ? 'Channel နာမည် (English / မြန်မာ)'
                      : 'Channel Name (English / Myanmar Unicode)'}
                  </label>
                  <input
                    type="text"
                    disabled={isRenderingVideo || !onUpdateOverlayStyle}
                    value={overlayStyle.channelHandle ?? ''}
                    maxLength={80}
                    onChange={(e) =>
                      onUpdateOverlayStyle?.({
                        channelHandle: sanitizeChannelHandle(e.target.value),
                      })
                    }
                    placeholder={
                      uiLanguage === 'my'
                        ? 'ဥပမာ - @MyChannelMM သို့မဟုတ် မြန်မာနာမည်'
                        : 'e.g. @MyChannelMM or မြန်မာချန်နယ်'
                    }
                    className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-800 text-[11px] text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-indigo-500 disabled:opacity-50 font-myanmar"
                  />
                </div>

                <div className="grid grid-cols-2 gap-1.5">
                  {corners.map((corner) => (
                    <button
                      key={corner.id}
                      type="button"
                      disabled={isRenderingVideo || !onUpdateOverlayStyle}
                      onClick={() => onUpdateOverlayStyle?.({ logoPosition: corner.id })}
                      className={`px-2 py-1 rounded text-[10.5px] font-medium border transition-colors cursor-pointer disabled:opacity-50 font-myanmar ${
                        branding.logoPosition === corner.id
                          ? 'bg-indigo-600/30 border-indigo-500/70 text-indigo-200'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {corner.label}
                    </button>
                  ))}
                </div>

                <div className="space-y-1.5 pt-0.5">
                  <div className="flex items-center gap-2">
                    <span className="text-[10.5px] text-slate-400 w-16 shrink-0 font-myanmar">
                      {uiLanguage === 'my' ? 'Logo အရွယ်:' : 'Scale:'}
                    </span>
                    <input
                      type="range"
                      min={6}
                      max={25}
                      step={1}
                      disabled={isRenderingVideo || !onUpdateOverlayStyle}
                      value={branding.logoScalePct}
                      onChange={(e) =>
                        onUpdateOverlayStyle?.({
                          logoScalePct: clampLogoScalePct(parseInt(e.target.value, 10)),
                        })
                      }
                      className="w-full accent-indigo-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg disabled:opacity-50"
                    />
                    <span className="font-mono-tabular text-[10.5px] text-indigo-300 font-semibold min-w-[36px] text-right">
                      {branding.logoScalePct}%
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    <span className="text-[10.5px] text-slate-400 w-16 shrink-0 font-myanmar">
                      {uiLanguage === 'my' ? 'အလင်းဖောက်:' : 'Opacity:'}
                    </span>
                    <input
                      type="range"
                      min={0.2}
                      max={1.0}
                      step={0.05}
                      disabled={isRenderingVideo || !onUpdateOverlayStyle}
                      value={branding.logoOpacity}
                      onChange={(e) =>
                        onUpdateOverlayStyle?.({
                          logoOpacity: clampLogoOpacity(parseFloat(e.target.value)),
                        })
                      }
                      className="w-full accent-indigo-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg disabled:opacity-50"
                    />
                    <span className="font-mono-tabular text-[10.5px] text-indigo-300 font-semibold min-w-[36px] text-right">
                      {Math.round(branding.logoOpacity * 100)}%
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {(!mediaFile || isAudioOnlyMedia) && (
        <div className="flex items-center justify-between gap-2 text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/25 rounded-md px-2.5 py-1.5 font-myanmar">
          <span>
            {uiLanguage === 'my'
              ? 'Render ထုတ်ရန် ဗီဒီယိုဖိုင် ရွေးပေးပါ'
              : 'Select a video file to render MP4'}
          </span>
          <button
            type="button"
            onClick={onRequestSelectVideo}
            className="px-2 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 font-medium whitespace-nowrap shrink-0 cursor-pointer"
          >
            {uiLanguage === 'my' ? 'ဖိုင်ရွေးရန်' : 'Select'}
          </button>
        </div>
      )}

      <div className="space-y-1.5">
        {isRenderingVideo ? (
          <button
            type="button"
            onClick={handleCancelHardsubRender}
            className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-red-600/20 hover:bg-red-600/30 text-red-300 border border-red-500/40 transition-colors cursor-pointer font-myanmar"
          >
            <Square className="w-3.5 h-3.5 fill-current" />
            <span>{uiLanguage === 'my' ? 'Render ရပ်တန့်မည်' : 'Cancel Render'}</span>
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled={!canRenderVideo}
              onClick={() => void handleStartHardsubRender(false)}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white transition-colors disabled:opacity-50 cursor-pointer font-myanmar"
            >
              <Clapperboard className="w-3.5 h-3.5" />
              <span>
                {hideTextInRender
                  ? uiLanguage === 'my'
                    ? 'စာသားမပါ Blur သီးသန့် ဗီဒီယို (.mp4) ထုတ်မည်'
                    : 'Render & Download Blur-Only Video (.mp4)'
                  : textSourceMode === 'recap'
                  ? uiLanguage === 'my'
                    ? 'Recap Script စာသားဖြင့် .mp4 Render ထုတ်မည်'
                    : 'Render & Download with Recap Script (.mp4)'
                  : uiLanguage === 'my'
                  ? 'ဗီဒီယိုအပြည့် Render ထုတ်၍ .mp4 ဒေါင်းမည်'
                  : 'Render & Download Full Video (.mp4)'}
              </span>
            </button>

            <button
              type="button"
              disabled={!canRenderVideo}
              onClick={() => void handleStartHardsubRender(true)}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-700 transition-colors disabled:opacity-50 cursor-pointer font-myanmar"
            >
              <Play className="w-3 h-3 text-indigo-400" />
              <span>
                {uiLanguage === 'my'
                  ? '5 စက္ကန့် နမူနာ .mp4 စမ်းထုတ်ရန်'
                  : 'Render 5s Test Clip (.mp4)'}
              </span>
            </button>
          </>
        )}
      </div>

      {renderProgress && (isRenderingVideo || renderProgress.stage === 'cancelled') && (
        <div className="bg-slate-900 border border-slate-800 rounded-md p-2.5 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] gap-2">
            <span className="text-slate-200 truncate font-myanmar">
              {renderProgress.statusText}
            </span>
            <span className="text-emerald-400 font-mono-tabular font-semibold shrink-0">
              {renderProgress.percent}%
            </span>
          </div>
          <div className="flex items-center justify-between text-[10px] font-mono-tabular text-slate-400">
            {typeof renderProgress.renderFps === 'number' && renderProgress.renderFps > 0 ? (
              <span className="text-amber-300">
                {renderProgress.renderFps} fps
                {typeof renderProgress.speedMultiplier === 'number'
                  ? ` (${renderProgress.speedMultiplier}x)`
                  : ''}
              </span>
            ) : (
              <span>Rendering...</span>
            )}
            {typeof renderProgress.estimatedSecondsLeft === 'number' && isRenderingVideo && (
              <span>ETA ~{renderProgress.estimatedSecondsLeft}s</span>
            )}
          </div>
          <progress
            value={Math.max(2, renderProgress.percent)}
            max={100}
            aria-label="Video render progress"
            className="w-full h-1.5 rounded-full overflow-hidden border border-slate-800 bg-slate-950 [&::-webkit-progress-bar]:bg-slate-950 [&::-webkit-progress-value]:bg-emerald-500 [&::-moz-progress-bar]:bg-emerald-500"
          />
        </div>
      )}

      {renderError && (
        <div className="flex items-center gap-1.5 text-[11px] text-red-300 bg-red-950/40 border border-red-900/60 rounded-md p-2 font-myanmar">
          <AlertCircle className="w-3.5 h-3.5 text-red-400 shrink-0" />
          <span>{renderError}</span>
        </div>
      )}

      {lastRenderedVideo && !isRenderingVideo && (
        <div className="bg-emerald-950/30 border border-emerald-800/60 rounded-md p-2.5 space-y-1.5">
          <div className="flex items-center gap-1.5 text-[11px] text-emerald-200 font-myanmar">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span className="truncate">{lastRenderedVideo.filename}</span>
          </div>
          <button
            type="button"
            onClick={() =>
              triggerMp4Download(lastRenderedVideo.blob, lastRenderedVideo.filename)
            }
            className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition-colors cursor-pointer font-myanmar"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{uiLanguage === 'my' ? '.mp4 ထပ်မံ ဒေါင်းလုဒ်လုပ်ရန်' : 'Download .mp4 Again'}</span>
          </button>
        </div>
      )}
    </div>
  );
};
