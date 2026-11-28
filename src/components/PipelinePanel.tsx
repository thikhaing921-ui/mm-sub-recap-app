import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cookie,
  Copy,
  Download,
  ExternalLink,
  FileAudio,
  FileText,
  FileVideo,
  FolderOpen,
  Info,
  KeyRound,
  Laptop,
  Layout,
  Link2,
  Loader2,
  Monitor,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  ScanEye,
  Search,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Subtitles,
  Terminal,
  Timer,
  Trash2,
  Upload,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import {
  AppSettings,
  GeminiModelOption,
  LogEntry,
  PipelineCheckpoint,
  PipelineProgress,
  TargetLanguageMode,
  UILanguage,
  WhisperModelOption,
} from '../types/subtitle';
import type { PlatformLayoutMode } from './SubtitleEditor';
import {
  BrowserCookieSource,
  LocalCompanionStatus,
  UrlFetchMode,
  UrlInspectResult,
  UrlPreferredResolution,
  YouTubeBrowserMeta,
  detectLocalCompanionStatus,
  extractYouTubeVideoId,
  fetchYouTubeOEmbedFromBrowser,
  inspectRemoteVideoUrl,
  loadSavedUrlCookies,
  sanitizeTitleForFileName,
  saveUrlCookiesToStorage,
} from '../services/urlMediaService';
import { UI_TEXT } from '../utils/i18n';
import { classifyPipelineStopReason } from '../utils/errorClassifier';
import {
  TRANSLATION_STYLE_PRESETS,
  TranslationStylePresetId,
  applyTranslationStylePreset,
  resolveTranslationStylePreset,
} from '../utils/translationStyle';
import type { ApiKeysModalTab } from './ApiKeysModal';
import type { BatchQueueItem } from '../hooks/useSubtitlePipeline';
import type { AutoBlurDetectionResult } from '../utils/autoBlurDetector';

interface PipelinePanelProps {
  uiLanguage: UILanguage;
  selectedFile: File | null;
  onSelectMediaFile: (
    file: File,
    options?: {
      autoStart?: boolean;
      customTitle?: string;
      preserveExistingSubtitles?: boolean;
    }
  ) => void;
  onAttachPreviewMediaFile?: (file: File) => void;
  onImportSrtFile: (
    file: File,
    options?: {
      autoStartGemini?: boolean;
      customTitle?: string;
    }
  ) => void;
  onFetchFromUrl: (
    url: string,
    fetchMode: UrlFetchMode,
    preferredResolution: UrlPreferredResolution,
    cookiesText: string,
    bilibiliSessdata: string,
    cookiesFromBrowser?: BrowserCookieSource
  ) => Promise<void>;
  onStartFullPipeline: () => void;
  onResumePipeline: () => void;
  onPausePipeline: () => void;
  onRunGeminiOnly: (onlyUntranslated: boolean) => void;
  onClearSavedSession: () => void;
  isProcessing: boolean;
  progress: PipelineProgress;
  checkpoint: PipelineCheckpoint;
  canResume: boolean;
  resumeSummaryText: string;
  logs: LogEntry[];
  onClearLogs: () => void;
  hasUntranslatedSegments: boolean;
  translatedSegmentsCount: number;
  totalSegmentsCount: number;
  settings?: AppSettings;
  onSaveSettings?: (newSettings: AppSettings) => void;
  sourceLang?: 'zh' | 'en';
  onSelectMyanmarStyle?: (useSlang: boolean) => void;
  onConvertAllLinesStyle?: (useSlang: boolean) => void;
  onRunVisionOcrOnly?: () => void;
  batchQueue?: BatchQueueItem[];
  isBatchRunning?: boolean;
  onEnqueueBatchFiles?: (files: File[]) => void;
  onRemoveBatchQueueItem?: (id: string) => void;
  onClearCompletedBatchItems?: () => void;
  autoBlurResult?: AutoBlurDetectionResult | null;
  isDetectingAutoBlur?: boolean;
  onRunAutoBlurDetection?: () => void;
  onOpenApiKeysModal?: (tab?: ApiKeysModalTab) => void;
  onDismissError?: () => void;
  onDownloadPrimarySrt?: () => void;
  onOpenExportSubtitles?: () => void;
  onOpenPromoStudio?: () => void;
  platformLayout?: PlatformLayoutMode;
  onChangePlatformLayout?: (mode: PlatformLayoutMode) => void;
  hasMasterCacheReady?: boolean;
}

const GEMINI_MODEL_OPTIONS: { value: GeminiModelOption; label: string }[] = [
  { value: 'gemini-4-hydrogen', label: 'gemini-4-hydrogen (Tier 1 · Flagship)' },
  { value: 'gemini-3.8-flash', label: 'gemini-3.8-flash (Tier 2 · Quality)' },
];

const WHISPER_MODEL_OPTIONS: { value: WhisperModelOption; label: string }[] = [
  { value: 'whisper-large-v3', label: 'whisper-large-v3 (Primary · Accuracy)' },
  { value: 'whisper-large-v3-turbo', label: 'whisper-large-v3-turbo (Fallback · Fast)' },
];

type LinkToolsTab = 'companion' | 'hybrid' | 'cookies';

export const PipelinePanel: React.FC<PipelinePanelProps> = ({
  uiLanguage,
  selectedFile,
  onSelectMediaFile,
  onAttachPreviewMediaFile,
  onImportSrtFile,
  onFetchFromUrl,
  onStartFullPipeline,
  onResumePipeline,
  onPausePipeline,
  onRunGeminiOnly,
  onClearSavedSession,
  isProcessing,
  progress,
  checkpoint,
  canResume,
  resumeSummaryText,
  logs,
  onClearLogs,
  hasUntranslatedSegments,
  translatedSegmentsCount,
  totalSegmentsCount,
  settings,
  onSaveSettings,
  sourceLang = 'zh',
  onSelectMyanmarStyle,
  onConvertAllLinesStyle,
  onRunVisionOcrOnly,
  batchQueue = [],
  isBatchRunning = false,
  onEnqueueBatchFiles,
  onRemoveBatchQueueItem,
  onClearCompletedBatchItems,
  autoBlurResult,
  isDetectingAutoBlur = false,
  onRunAutoBlurDetection,
  onOpenApiKeysModal,
  onDismissError,
  onDownloadPrimarySrt,
  onOpenExportSubtitles,
  onOpenPromoStudio,
  platformLayout = 'auto',
  onChangePlatformLayout,
  hasMasterCacheReady = false,
}) => {
  const [isDragging, setIsDragging] = useState(false);
  const [showLogsDrawer, setShowLogsDrawer] = useState(false);
  const [showErrorDetails, setShowErrorDetails] = useState(false);
  const [showAdvancedEngine, setShowAdvancedEngine] = useState(false);

  const mediaInputRef = useRef<HTMLInputElement | null>(null);
  const previewOnlyInputRef = useRef<HTMLInputElement | null>(null);
  const srtInputRef = useRef<HTMLInputElement | null>(null);
  const batchQueueInputRef = useRef<HTMLInputElement | null>(null);
  const hybridMediaInputRef = useRef<HTMLInputElement | null>(null);
  const hybridSrtInputRef = useRef<HTMLInputElement | null>(null);
  const cookieFileInputRef = useRef<HTMLInputElement | null>(null);

  // URL Fetcher + Collapsed Link Tools (Companion / Hybrid Device IP / Cookies)
  const [videoUrl, setVideoUrl] = useState('');
  const [urlFetchMode, setUrlFetchMode] = useState<UrlFetchMode>('smart_auto');
  const [urlResolution, setUrlResolution] = useState<UrlPreferredResolution>('720p');
  const [showLinkTools, setShowLinkTools] = useState(false);
  const [linkToolsTab, setLinkToolsTab] = useState<LinkToolsTab>('companion');

  const [cookiesText, setCookiesText] = useState('');
  const [bilibiliSessdata, setBilibiliSessdata] = useState('');
  const [cookieSavedBadge, setCookieSavedBadge] = useState(false);
  const [isInspectingUrl, setIsInspectingUrl] = useState(false);
  const [inspectedInfo, setInspectedInfo] = useState<UrlInspectResult | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);

  // Local Companion & Browser Cookies
  const [cookiesFromBrowser, setCookiesFromBrowser] = useState<BrowserCookieSource>('chrome');
  const [companionStatus, setCompanionStatus] = useState<LocalCompanionStatus | null>(null);
  const [isCheckingCompanion, setIsCheckingCompanion] = useState(false);

  // Hybrid Device/Phone IP YouTube State
  const [hybridAutoStart, setHybridAutoStart] = useState(true);
  const [ytBrowserMeta, setYtBrowserMeta] = useState<YouTubeBrowserMeta | null>(null);
  const [copiedType, setCopiedType] = useState<
    'url' | 'cmd' | 'companion_cmd' | 'local_cmd' | null
  >(null);

  const refreshCompanionStatus = async () => {
    setIsCheckingCompanion(true);
    try {
      const saved = loadSavedUrlCookies();
      const status = await detectLocalCompanionStatus(saved.companionUrl);
      setCompanionStatus(status);
    } finally {
      setIsCheckingCompanion(false);
    }
  };

  useEffect(() => {
    const saved = loadSavedUrlCookies();
    setCookiesText(saved.cookiesText);
    setBilibiliSessdata(saved.bilibiliSessdata);
    setCookiesFromBrowser(saved.cookiesFromBrowser || 'chrome');
    void refreshCompanionStatus();
  }, []);

  // Automatically resolve YouTube oEmbed metadata from browser IP when a YouTube URL is pasted
  useEffect(() => {
    const clean = videoUrl.trim();
    const vid = extractYouTubeVideoId(clean);
    if (!vid) {
      setYtBrowserMeta(null);
      return;
    }

    let cancelled = false;
    fetchYouTubeOEmbedFromBrowser(clean).then((meta) => {
      if (!cancelled && meta) {
        setYtBrowserMeta(meta);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [videoUrl]);

  // Reset error detail expansion whenever error state changes
  useEffect(() => {
    if (progress.stage !== 'error') {
      setShowErrorDetails(false);
    }
  }, [progress.stage, progress.errorDetail]);

  const detectedYtVideoId =
    extractYouTubeVideoId(videoUrl) ||
    inspectedInfo?.youtubeVideoId ||
    ytBrowserMeta?.videoId ||
    null;
  const canonicalYtWatchUrl = detectedYtVideoId
    ? `https://www.youtube.com/watch?v=${detectedYtVideoId}`
    : videoUrl.trim();
  const resolvedYtTitle =
    ytBrowserMeta?.title ||
    inspectedInfo?.title ||
    (detectedYtVideoId ? `YouTube_${detectedYtVideoId}` : '');

  const handleCopyText = async (
    text: string,
    type: 'url' | 'cmd' | 'companion_cmd' | 'local_cmd'
  ) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedType(type);
      setTimeout(() => setCopiedType(null), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleSaveCookies = (
    nextCookiesText: string,
    nextSessdata: string,
    nextBrowser: BrowserCookieSource = cookiesFromBrowser
  ) => {
    setCookiesText(nextCookiesText);
    setBilibiliSessdata(nextSessdata);
    setCookiesFromBrowser(nextBrowser);
    saveUrlCookiesToStorage(nextCookiesText, nextSessdata, nextBrowser);
    setCookieSavedBadge(true);
    setTimeout(() => setCookieSavedBadge(false), 2000);
  };

  const handleSelectBrowserCookieSource = (nextBrowser: BrowserCookieSource) => {
    setCookiesFromBrowser(nextBrowser);
    saveUrlCookiesToStorage(cookiesText, bilibiliSessdata, nextBrowser);
    setCookieSavedBadge(true);
    setTimeout(() => setCookieSavedBadge(false), 2000);
  };

  const handleCookieTxtFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      handleSaveCookies(content, bilibiliSessdata, cookiesFromBrowser);
    } catch {
      // ignore
    }
  };

  const handleInspectUrl = async () => {
    const cleanUrl = videoUrl.trim();
    if (!cleanUrl) return;
    setIsInspectingUrl(true);
    setUrlError(null);
    setInspectedInfo(null);
    try {
      const info = await inspectRemoteVideoUrl(
        cleanUrl,
        cookiesText,
        bilibiliSessdata,
        cookiesFromBrowser
      );
      setInspectedInfo(info);
      if (info.requiresHybridDeviceIp) {
        setShowLinkTools(true);
        setLinkToolsTab('hybrid');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setUrlError(msg);
      if (extractYouTubeVideoId(cleanUrl)) {
        setShowLinkTools(true);
        setLinkToolsTab('hybrid');
      }
    } finally {
      setIsInspectingUrl(false);
    }
  };

  const handleTriggerUrlFetch = async () => {
    const cleanUrl = videoUrl.trim();
    if (!cleanUrl || isProcessing) return;
    setUrlError(null);
    try {
      await onFetchFromUrl(
        cleanUrl,
        urlFetchMode,
        urlResolution,
        cookiesText,
        bilibiliSessdata,
        cookiesFromBrowser
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setUrlError(msg);
      if (extractYouTubeVideoId(cleanUrl)) {
        setShowLinkTools(true);
        setLinkToolsTab('hybrid');
      }
    }
  };

  const t = UI_TEXT[uiLanguage];
  const isVisionOcrEnabled = Boolean(settings?.enableVisionOcr);
  const activeStylePreset: TranslationStylePresetId = settings
    ? resolveTranslationStylePreset(settings)
    : 'natural';

  const handleSelectStylePreset = (presetId: TranslationStylePresetId) => {
    if (!settings || !onSaveSettings) return;
    const next = applyTranslationStylePreset(settings, presetId);
    const slangChanged = next.slangMode !== settings.slangMode;
    onSaveSettings(next);
    if (slangChanged && onSelectMyanmarStyle) {
      onSelectMyanmarStyle(next.slangMode);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isProcessing) setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);

    const droppedFiles = Array.from(e.dataTransfer.files || []);
    if (droppedFiles.length === 0) return;

    // Multi-file drop OR dropping while pipeline is already running -> Auto-enqueue in Batch Queue!
    if ((droppedFiles.length > 1 || isProcessing || isBatchRunning) && onEnqueueBatchFiles) {
      onEnqueueBatchFiles(droppedFiles);
      return;
    }

    if (isProcessing) return;
    const file = droppedFiles[0];

    const customTitle = resolvedYtTitle ? sanitizeTitleForFileName(resolvedYtTitle) : undefined;
    if (file.name.toLowerCase().endsWith('.srt')) {
      onImportSrtFile(file, {
        autoStartGemini: Boolean(detectedYtVideoId && hybridAutoStart),
        customTitle,
      });
    } else {
      onSelectMediaFile(file, {
        autoStart: Boolean(detectedYtVideoId && hybridAutoStart),
        customTitle,
      });
    }
  };

  const handleMediaInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length > 1 && onEnqueueBatchFiles) {
      onEnqueueBatchFiles(files);
    } else if (files.length === 1) {
      onSelectMediaFile(files[0]);
    }
    e.target.value = '';
  };

  const handleBatchQueueInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length > 0 && onEnqueueBatchFiles) {
      onEnqueueBatchFiles(files);
    }
    e.target.value = '';
  };

  const handlePreviewOnlyInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      if (onAttachPreviewMediaFile) {
        onAttachPreviewMediaFile(file);
      } else {
        onSelectMediaFile(file, { preserveExistingSubtitles: true });
      }
    }
    e.target.value = '';
  };

  const handleSrtInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length > 1 && onEnqueueBatchFiles) {
      onEnqueueBatchFiles(files);
    } else if (files.length === 1) {
      onImportSrtFile(files[0]);
    }
    e.target.value = '';
  };

  const handleHybridMediaInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const customTitle = resolvedYtTitle ? sanitizeTitleForFileName(resolvedYtTitle) : undefined;
      onSelectMediaFile(file, {
        autoStart: hybridAutoStart,
        customTitle,
        preserveExistingSubtitles: false,
      });
    }
    e.target.value = '';
  };

  const handleHybridSrtInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const customTitle = resolvedYtTitle ? sanitizeTitleForFileName(resolvedYtTitle) : undefined;
      onImportSrtFile(file, {
        autoStartGemini: hybridAutoStart,
        customTitle,
      });
    }
    e.target.value = '';
  };

  const displayFileName = selectedFile?.name || checkpoint.mediaFileName;
  const displayFileSize = selectedFile?.size ?? checkpoint.mediaFileSize;
  const isVideoFile =
    displayFileName && /\.(mp4|mkv|mov|webm|avi)$/i.test(displayFileName);
  const hasConfiguredCookies = Boolean(cookiesText.trim() || bilibiliSessdata.trim());
  const untranslatedCount = Math.max(0, totalSegmentsCount - translatedSegmentsCount);

  // Compute Single State-Aware Primary CTA
  type PrimaryActionKind =
    | 'pause'
    | 'resume'
    | 'translate_remaining'
    | 'generate'
    | 'retranslate_all'
    | 'upload';

  const primaryActionKind: PrimaryActionKind = isProcessing
    ? 'pause'
    : canResume
    ? 'resume'
    : totalSegmentsCount > 0 && hasUntranslatedSegments
    ? 'translate_remaining'
    : selectedFile
    ? 'generate'
    : totalSegmentsCount > 0
    ? 'retranslate_all'
    : 'upload';

  const handlePrimaryAction = () => {
    switch (primaryActionKind) {
      case 'pause':
        onPausePipeline();
        break;
      case 'resume':
        onResumePipeline();
        break;
      case 'translate_remaining':
        onRunGeminiOnly(true);
        break;
      case 'generate':
        onStartFullPipeline();
        break;
      case 'retranslate_all':
        onRunGeminiOnly(false);
        break;
      case 'upload':
        mediaInputRef.current?.click();
        break;
    }
  };

  const outputLangOptions: { id: TargetLanguageMode; labelMy: string; labelEn: string }[] = [
    { id: 'myanmar', labelMy: 'မြန်မာသီးသန့်', labelEn: 'Myanmar' },
    { id: 'bilingual', labelMy: '၂ ဘာသာ', labelEn: 'Bilingual' },
    {
      id: 'english',
      labelMy: sourceLang === 'en' ? 'တရုတ် (CN)' : 'အင်္ဂလိပ် (EN)',
      labelEn: sourceLang === 'en' ? 'Chinese' : 'English',
    },
  ];

  const stopDiag =
    progress.stage === 'error'
      ? classifyPipelineStopReason(
          progress.errorDetail || progress.currentTask,
          progress.stageNumber || 1
        )
      : null;

  return (
    <section
      id="pipeline"
      aria-label="1-Click Subtitle Creation Studio"
      className="space-y-3"
    >
      {/* Hidden File Inputs */}
      <input
        ref={mediaInputRef}
        type="file"
        multiple
        accept=".mp4,.mkv,.mov,.webm,.avi,.mp3,.wav,.m4a,video/*,audio/*"
        onChange={handleMediaInputChange}
        className="hidden"
      />
      <input
        ref={batchQueueInputRef}
        type="file"
        multiple
        accept=".mp4,.mkv,.mov,.webm,.avi,.mp3,.wav,.m4a,.srt,video/*,audio/*"
        onChange={handleBatchQueueInputChange}
        className="hidden"
      />
      <input
        ref={previewOnlyInputRef}
        type="file"
        accept=".mp4,.mkv,.mov,.webm,.avi,video/*,audio/*"
        onChange={handlePreviewOnlyInputChange}
        className="hidden"
      />
      <input
        ref={srtInputRef}
        type="file"
        multiple
        accept=".srt"
        onChange={handleSrtInputChange}
        className="hidden"
      />
      <input
        ref={hybridMediaInputRef}
        type="file"
        accept=".mp4,.mkv,.mov,.webm,.avi,.mp3,.wav,.m4a,video/*,audio/*"
        onChange={handleHybridMediaInputChange}
        className="hidden"
      />
      <input
        ref={hybridSrtInputRef}
        type="file"
        accept=".srt"
        onChange={handleHybridSrtInputChange}
        className="hidden"
      />
      <input
        ref={cookieFileInputRef}
        type="file"
        accept=".txt"
        onChange={handleCookieTxtFileUpload}
        className="hidden"
      />

      {/* ================================================================= */}
      {/* BLOCK 1: UNIFIED MEDIA INPUT (Dropzone + Batch Queue + URL)       */}
      {/* ================================================================= */}
      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`rounded-xl border p-3 space-y-2.5 transition-colors ${
          isDragging
            ? 'border-indigo-500 bg-indigo-500/10'
            : displayFileName
            ? 'border-emerald-500/35 bg-slate-950/90'
            : 'border-slate-800/90 bg-slate-950/90'
        }`}
      >
        {/* Header Row */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <FileVideo className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
            <h2 className="text-xs font-semibold text-slate-100 truncate font-myanmar">
              {uiLanguage === 'my' ? '၁။ ဗီဒီယိုဖိုင် သို့မဟုတ် Link ထည့်ပါ' : '1. Media Source'}
            </h2>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {onEnqueueBatchFiles && (
              <button
                type="button"
                onClick={() => batchQueueInputRef.current?.click()}
                title={
                  uiLanguage === 'my'
                    ? 'ဇာတ်လမ်းတွဲ အပိုင်းများစွာ (ဗီဒီယို သို့မဟုတ် .SRT ဖိုင်များ) တစ်ပြိုင်နက် ရွေးချယ်၍ အလိုအလျောက် တန်းစီဘာသာပြန်ရန်'
                    : 'Select multiple video or .SRT files for automated Multi-Episode Batch Queue'
                }
                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold rounded-md bg-indigo-600/20 hover:bg-indigo-600/35 text-indigo-200 border border-indigo-500/40 transition-colors whitespace-nowrap cursor-pointer font-myanmar"
              >
                <Sparkles className="w-3 h-3 text-indigo-300" />
                <span>{uiLanguage === 'my' ? '+ အပိုင်းများ တန်းစီရန်' : '+ Batch Queue'}</span>
              </button>
            )}
            <button
              type="button"
              disabled={isProcessing && !onEnqueueBatchFiles}
              onClick={() => srtInputRef.current?.click()}
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-800 transition-colors whitespace-nowrap disabled:opacity-50 cursor-pointer font-myanmar"
            >
              <FileText className="w-3 h-3 text-indigo-400" />
              <span>{uiLanguage === 'my' ? '.SRT တင်ရန်' : '.SRT'}</span>
            </button>
            {totalSegmentsCount > 0 && (
              <button
                type="button"
                disabled={isProcessing}
                onClick={() => previewOnlyInputRef.current?.click()}
                title={
                  uiLanguage === 'my'
                    ? 'လက်ရှိ စာတန်းထိုးများ မဖျက်ဘဲ Video Preview တွဲချိတ်ရန်'
                    : 'Attach video file for Preview Player without clearing subtitles'
                }
                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-800 transition-colors whitespace-nowrap disabled:opacity-50 cursor-pointer font-myanmar"
              >
                <FolderOpen className="w-3 h-3 text-emerald-400" />
                <span>{uiLanguage === 'my' ? 'Preview' : 'Preview'}</span>
              </button>
            )}
          </div>
        </div>

        {/* Compact Loaded File Row OR Clean Dropzone */}
        {displayFileName ? (
          <div className="flex items-center justify-between gap-2 bg-slate-900/90 border border-slate-800 rounded-lg px-2.5 py-2">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <div className="w-7 h-7 rounded-md bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center shrink-0">
                {isVideoFile ? (
                  <FileVideo className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <FileAudio className="w-3.5 h-3.5 text-emerald-400" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-slate-100 truncate">{displayFileName}</p>
                <p className="text-[10px] text-slate-400 font-mono-tabular">
                  {displayFileSize ? `${(displayFileSize / (1024 * 1024)).toFixed(1)} MB · ` : ''}
                  {selectedFile
                    ? uiLanguage === 'my'
                      ? 'အသင့်ရှိသည်'
                      : 'Ready'
                    : uiLanguage === 'my'
                    ? 'မှတ်တမ်းမှ ပြန်ယူထားသည်'
                    : 'Restored session'}
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={isProcessing}
              onClick={() => mediaInputRef.current?.click()}
              className="px-2 py-1 text-[11px] font-medium rounded-md bg-slate-950 hover:bg-slate-800 text-slate-200 border border-slate-700 transition-colors shrink-0 disabled:opacity-50 cursor-pointer font-myanmar"
            >
              {uiLanguage === 'my' ? 'ဖိုင်လဲရန်' : 'Replace'}
            </button>
          </div>
        ) : (
          <button
            type="button"
            disabled={isProcessing && !onEnqueueBatchFiles}
            onClick={() => mediaInputRef.current?.click()}
            className="w-full rounded-lg border border-dashed border-slate-700 hover:border-indigo-500/70 bg-slate-900/50 hover:bg-slate-900/90 px-3 py-3 text-center transition-colors cursor-pointer disabled:opacity-50"
          >
            <div className="flex items-center justify-center gap-2 text-xs font-semibold text-slate-100 font-myanmar">
              <Upload className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
              <span>
                {uiLanguage === 'my'
                  ? 'ဗီဒီယို / အသံ / .SRT ဖိုင် (၁ ဖိုင် သို့မဟုတ် အပိုင်းများစွာ) ဆွဲထည့်ပါ'
                  : 'Click or Drop 1 or Multiple Video / Audio / .SRT Files'}
              </span>
            </div>
            <p className="text-[10px] text-slate-500 mt-1 font-mono-tabular">
              MP4 · MKV · MOV · WEBM · MP3 · WAV · SRT (Multi-Episode Auto-Queue)
            </p>
          </button>
        )}

        {/* Recommendation #1: Multi-Episode Batch Queue Live Card */}
        {batchQueue.length > 0 && (
          <div className="rounded-lg border border-indigo-500/40 bg-indigo-950/25 p-2.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                {isBatchRunning ? (
                  <Loader2 className="w-3.5 h-3.5 text-indigo-400 animate-spin shrink-0" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                )}
                <span className="text-[11px] font-semibold text-indigo-100 font-myanmar truncate">
                  {uiLanguage === 'my'
                    ? `အပိုင်းများစွာ အလိုအလျောက် တန်းစီစနစ် (${
                        batchQueue.filter((i) => i.status === 'completed').length
                      }/${batchQueue.length} ပြီးစီး)`
                    : `Multi-Episode Auto-Queue (${
                        batchQueue.filter((i) => i.status === 'completed').length
                      }/${batchQueue.length} Done)`}
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => batchQueueInputRef.current?.click()}
                  className="px-2 py-0.5 rounded bg-indigo-600/30 hover:bg-indigo-600/45 text-indigo-100 border border-indigo-500/40 text-[10px] font-semibold cursor-pointer font-myanmar"
                >
                  {uiLanguage === 'my' ? '+ အပိုင်းထပ်ထည့်' : '+ Add More'}
                </button>
                {batchQueue.some((i) => i.status === 'completed' || i.status === 'error') &&
                  onClearCompletedBatchItems && (
                    <button
                      type="button"
                      onClick={onClearCompletedBatchItems}
                      className="px-2 py-0.5 rounded bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-700 text-[10px] cursor-pointer font-myanmar"
                    >
                      {uiLanguage === 'my' ? 'ရှင်းမည်' : 'Clear Done'}
                    </button>
                  )}
              </div>
            </div>

            <div className="max-h-36 overflow-y-auto space-y-1 pr-0.5">
              {batchQueue.map((item, idx) => (
                <div
                  key={item.id}
                  className={`flex items-center justify-between gap-2 px-2 py-1 rounded border text-[11px] ${
                    item.status === 'processing'
                      ? 'bg-indigo-500/20 border-indigo-400/60 text-indigo-100'
                      : item.status === 'completed'
                      ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-200'
                      : item.status === 'error'
                      ? 'bg-rose-950/40 border-rose-500/40 text-rose-200'
                      : 'bg-slate-900/80 border-slate-800 text-slate-300'
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0 flex-1">
                    <span className="font-mono-tabular text-[10px] text-slate-400 shrink-0">
                      #{idx + 1}
                    </span>
                    <span className="truncate font-medium">{item.episodeName}</span>
                    <span className="text-[9px] uppercase px-1 py-0.2 rounded bg-slate-950/70 text-slate-400 border border-slate-800 shrink-0">
                      {item.fileType === 'srt' ? 'SRT' : 'Video'}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {item.status === 'processing' && (
                      <span className="inline-flex items-center gap-1 text-[10px] text-indigo-200 font-myanmar">
                        <Loader2 className="w-3 h-3 animate-spin text-indigo-400" />
                        <span>{uiLanguage === 'my' ? 'လုပ်ဆောင်နေသည်' : 'Running'}</span>
                      </span>
                    )}
                    {item.status === 'completed' && (
                      <span className="inline-flex items-center gap-1 text-[10px] text-emerald-300 font-myanmar">
                        <Check className="w-3 h-3 text-emerald-400" />
                        <span>
                          {uiLanguage === 'my'
                            ? `ပြီးစီး (${item.segmentCount ?? 0} ကြောင်း · SRT ထုတ်ပြီး)`
                            : `Done (${item.segmentCount ?? 0} lines · Auto-SRT)`}
                        </span>
                      </span>
                    )}
                    {item.status === 'error' && (
                      <span
                        className="text-[10px] text-rose-300 font-myanmar truncate max-w-[120px]"
                        title={item.error}
                      >
                        {uiLanguage === 'my' ? 'အမှားရှိသည်' : 'Failed'}
                      </span>
                    )}
                    {item.status === 'queued' && (
                      <>
                        <span className="text-[10px] text-slate-400 font-myanmar">
                          {uiLanguage === 'my' ? 'စောင့်ဆိုင်းဆဲ' : 'Queued'}
                        </span>
                        {onRemoveBatchQueueItem && (
                          <button
                            type="button"
                            onClick={() => onRemoveBatchQueueItem(item.id)}
                            className="p-0.5 rounded hover:bg-slate-800 text-slate-400 hover:text-rose-300 cursor-pointer"
                            title={uiLanguage === 'my' ? 'တန်းစီထဲမှ ဖယ်ရန်' : 'Remove from queue'}
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Inline Paste Video URL Bar */}
        <div className="pt-2 border-t border-slate-800/80 space-y-1.5">
          <div className="flex items-center gap-1.5">
            <div className="relative flex-1 min-w-0">
              <Link2 className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="url"
                value={videoUrl}
                onChange={(e) => setVideoUrl(e.target.value)}
                disabled={isProcessing}
                placeholder={
                  uiLanguage === 'my'
                    ? 'YouTube, Bilibili, TikTok, Douyin Link...'
                    : 'Paste YouTube, Bilibili, TikTok, Douyin URL...'
                }
                className="w-full bg-slate-900 border border-slate-800 focus:border-indigo-500 rounded-lg pl-8 pr-2.5 py-1.5 text-xs text-slate-100 placeholder-slate-500 outline-none font-mono-tabular"
              />
            </div>

            <button
              type="button"
              disabled={!videoUrl.trim() || isInspectingUrl || isProcessing}
              onClick={() => void handleInspectUrl()}
              title={uiLanguage === 'my' ? 'Link နှင့် CC စစ်ဆေးရန်' : 'Inspect link & CC'}
              className="inline-flex items-center justify-center px-2 py-1.5 text-xs font-medium rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-800 transition-colors disabled:opacity-40 cursor-pointer shrink-0"
            >
              {isInspectingUrl ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-400" />
              ) : (
                <Search className="w-3.5 h-3.5 text-slate-300" />
              )}
            </button>

            <button
              type="button"
              disabled={!videoUrl.trim() || isProcessing}
              onClick={() => void handleTriggerUrlFetch()}
              className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg bg-slate-800 hover:bg-indigo-600 text-slate-100 border border-slate-700 hover:border-indigo-500 transition-colors disabled:opacity-40 cursor-pointer shrink-0 font-myanmar"
            >
              <span>{uiLanguage === 'my' ? 'ဆွဲမည်' : 'Fetch'}</span>
            </button>
          </div>

          {/* Compact YouTube oEmbed Chip (when YT link pasted and Link Tools is closed) */}
          {detectedYtVideoId && !showLinkTools && (
            <div className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-md bg-slate-900/90 border border-slate-800 text-[11px]">
              <div className="flex items-center gap-2 min-w-0">
                {ytBrowserMeta?.thumbnail && (
                  <img
                    src={ytBrowserMeta.thumbnail}
                    alt={resolvedYtTitle || 'YouTube'}
                    className="w-9 h-6 object-cover rounded shrink-0 border border-slate-800"
                  />
                )}
                <span className="text-slate-200 truncate">{resolvedYtTitle}</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowLinkTools(true);
                  setLinkToolsTab('hybrid');
                }}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/35 text-[10px] font-semibold shrink-0 cursor-pointer font-myanmar"
              >
                <Zap className="w-2.5 h-2.5" />
                <span>Hybrid IP</span>
              </button>
            </div>
          )}

          {/* Inspected Info / URL Error */}
          {inspectedInfo && (
            <div className="bg-slate-900/90 border border-slate-800 rounded-md px-2.5 py-1.5 text-[11px] space-y-0.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-slate-100 truncate">{inspectedInfo.title}</span>
                <span className="font-mono-tabular text-[10px] text-indigo-300 shrink-0">
                  {inspectedInfo.extractor}
                </span>
              </div>
              <div className="flex items-center gap-1 text-[10px]">
                <Subtitles className="w-3 h-3 text-emerald-400 shrink-0" />
                {inspectedInfo.availableSubtitles.length > 0 ? (
                  <span className="text-emerald-300 font-myanmar truncate">
                    {uiLanguage === 'my'
                      ? `CC တွေ့သည် (${inspectedInfo.availableSubtitles.map((s) => s.label).join(', ')})`
                      : `CC Found (${inspectedInfo.availableSubtitles.map((s) => s.label).join(', ')})`}
                  </span>
                ) : inspectedInfo.requiresHybridDeviceIp ? (
                  <span className="text-amber-300 font-myanmar">
                    {uiLanguage === 'my'
                      ? 'YouTube Bot-Check ကင်းလွတ်ရန် အောက်ရှိ Hybrid IP ကိုသုံးပါ'
                      : 'Use Hybrid IP below to bypass cloud bot-check'}
                  </span>
                ) : (
                  <span className="text-slate-400 font-myanmar">
                    {uiLanguage === 'my'
                      ? 'CC မပါပါ — အသံမှ အလိုအလျောက် စာသားဖမ်းပေးမည်'
                      : 'No CC — will auto-transcribe audio'}
                  </span>
                )}
              </div>
            </div>
          )}

          {urlError && (
            <div className="bg-red-950/40 border border-red-500/40 rounded-md px-2.5 py-1.5 text-[11px] text-red-300 font-myanmar">
              {urlError}
            </div>
          )}

          {/* Collapsible Link Tools Toggle (Default Closed) */}
          <div className="flex items-center justify-between pt-0.5">
            <button
              type="button"
              onClick={() => setShowLinkTools((prev) => !prev)}
              className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-400 hover:text-slate-200 transition-colors cursor-pointer font-myanmar"
            >
              <Wrench className="w-3 h-3 text-slate-500" />
              <span>
                {uiLanguage === 'my'
                  ? 'Link Tools (Companion · Hybrid IP · Cookies)'
                  : 'Link Tools (Companion · Hybrid IP · Cookies)'}
              </span>
              {showLinkTools ? (
                <ChevronUp className="w-3 h-3" />
              ) : (
                <ChevronDown className="w-3 h-3" />
              )}
            </button>

            <div className="flex items-center gap-1.5 text-[10px] font-mono-tabular">
              {companionStatus?.connected && (
                <span className="text-emerald-400">Companion</span>
              )}
              {hasConfiguredCookies && <span className="text-indigo-300">Cookies</span>}
            </div>
          </div>

          {/* Expanded Link Tools Drawer */}
          {showLinkTools && (
            <div className="bg-slate-900/80 border border-slate-800 rounded-lg p-2.5 space-y-2.5">
              {/* Fetch Mode & Resolution */}
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex items-center gap-1">
                  {(
                    [
                      { id: 'smart_auto' as UrlFetchMode, labelMy: 'Smart', labelEn: 'Smart' },
                      {
                        id: 'subtitles_only' as UrlFetchMode,
                        labelMy: 'CC/အသံ',
                        labelEn: 'CC/Audio',
                      },
                      {
                        id: 'full_video' as UrlFetchMode,
                        labelMy: 'ဗီဒီယို',
                        labelEn: 'Video',
                      },
                    ] as const
                  ).map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      disabled={isProcessing}
                      onClick={() => setUrlFetchMode(mode.id)}
                      className={`px-2 py-0.5 text-[10px] font-medium rounded border transition-colors cursor-pointer font-myanmar ${
                        urlFetchMode === mode.id
                          ? 'bg-indigo-600/25 border-indigo-500/60 text-indigo-200'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {uiLanguage === 'my' ? mode.labelMy : mode.labelEn}
                    </button>
                  ))}
                </div>

                {urlFetchMode !== 'subtitles_only' && (
                  <div className="flex items-center gap-1 text-[10px]">
                    {(['720p', '1080p', '480p'] as UrlPreferredResolution[]).map((res) => (
                      <button
                        key={res}
                        type="button"
                        disabled={isProcessing}
                        onClick={() => setUrlResolution(res)}
                        className={`px-1.5 py-0.5 rounded border font-mono-tabular transition-colors cursor-pointer ${
                          urlResolution === res
                            ? 'bg-emerald-600/25 border-emerald-500/50 text-emerald-300 font-semibold'
                            : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {res}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Link Tools Sub-Tab Switcher */}
              <div className="grid grid-cols-3 gap-1 p-0.5 bg-slate-950 border border-slate-800 rounded-md">
                {(
                  [
                    {
                      id: 'companion' as LinkToolsTab,
                      icon: <Laptop className="w-3 h-3" />,
                      label: uiLanguage === 'my' ? 'Local/Comp' : 'Companion',
                    },
                    {
                      id: 'hybrid' as LinkToolsTab,
                      icon: <Smartphone className="w-3 h-3" />,
                      label: 'Hybrid IP',
                    },
                    {
                      id: 'cookies' as LinkToolsTab,
                      icon: <Cookie className="w-3 h-3" />,
                      label: 'Cookies',
                    },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setLinkToolsTab(tab.id)}
                    className={`inline-flex items-center justify-center gap-1 py-1 text-[10px] font-semibold rounded transition-colors cursor-pointer font-myanmar ${
                      linkToolsTab === tab.id
                        ? 'bg-slate-800 text-slate-100'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {tab.icon}
                    <span>{tab.label}</span>
                  </button>
                ))}
              </div>

              {/* Sub-tab 1: Local Mode & Browser Companion */}
              {linkToolsTab === 'companion' && (
                <div className="space-y-2 text-[11px]">
                  <div className="flex items-center justify-between gap-2 bg-slate-950 border border-slate-800 rounded-md px-2 py-1.5">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          companionStatus?.connected ? 'bg-emerald-400' : 'bg-slate-600'
                        }`}
                      />
                      <span className="text-slate-300 truncate font-myanmar">
                        {companionStatus?.connected
                          ? companionStatus.mode === 'local_companion'
                            ? 'Companion 127.0.0.1:48765'
                            : 'Localhost Mode'
                          : uiLanguage === 'my'
                          ? 'Cloud Mode (Companion မဖွင့်ထားပါ)'
                          : 'Cloud Mode (No local companion)'}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={isCheckingCompanion}
                      onClick={() => void refreshCompanionStatus()}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] rounded bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-800 cursor-pointer shrink-0 font-myanmar"
                    >
                      <RotateCw
                        className={`w-2.5 h-2.5 text-emerald-400 ${
                          isCheckingCompanion ? 'animate-spin' : ''
                        }`}
                      />
                      <span>{uiLanguage === 'my' ? 'စစ်ရန်' : 'Check'}</span>
                    </button>
                  </div>

                  {/* --cookies-from-browser */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[10px]">
                      <span className="text-slate-400 font-myanmar">
                        {uiLanguage === 'my' ? 'Browser Cookie:' : 'Browser Cookies:'}
                      </span>
                      <span className="font-mono-tabular text-emerald-400">
                        {cookiesFromBrowser !== 'none' ? cookiesFromBrowser : 'Off'}
                      </span>
                    </div>
                    <div className="grid grid-cols-6 gap-1">
                      {(
                        [
                          { id: 'chrome', label: 'Chrome' },
                          { id: 'edge', label: 'Edge' },
                          { id: 'brave', label: 'Brave' },
                          { id: 'firefox', label: 'Firefox' },
                          { id: 'safari', label: 'Safari' },
                          { id: 'none', label: 'Off' },
                        ] as { id: BrowserCookieSource; label: string }[]
                      ).map((b) => (
                        <button
                          key={b.id}
                          type="button"
                          onClick={() => handleSelectBrowserCookieSource(b.id)}
                          className={`py-1 rounded text-[10px] font-medium border transition-colors cursor-pointer text-center ${
                            cookiesFromBrowser === b.id
                              ? 'bg-emerald-600/25 border-emerald-500/60 text-emerald-200'
                              : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {b.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5 pt-1 border-t border-slate-800">
                    <a
                      href="/api/companion/download-script"
                      download="mm-subtitle-companion.mjs"
                      className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-[11px] font-semibold rounded-md bg-emerald-600 hover:bg-emerald-500 text-white transition-colors font-myanmar"
                    >
                      <Download className="w-3 h-3 shrink-0" />
                      <span>
                        {uiLanguage === 'my'
                          ? 'Browser Companion (.mjs) ဒေါင်းရန်'
                          : 'Download Companion (.mjs)'}
                      </span>
                    </a>
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopyText('node mm-subtitle-companion.mjs', 'companion_cmd')
                        }
                        className="inline-flex items-center justify-between gap-1 px-2 py-1 text-[10px] font-mono-tabular rounded bg-slate-950 hover:bg-slate-800 text-slate-300 border border-slate-800 cursor-pointer"
                      >
                        <span className="truncate">node mm-subtitle-companion.mjs</span>
                        {copiedType === 'companion_cmd' ? (
                          <Check className="w-3 h-3 text-emerald-400 shrink-0" />
                        ) : (
                          <Copy className="w-3 h-3 text-slate-400 shrink-0" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopyText('npm install && npm run dev', 'local_cmd')
                        }
                        className="inline-flex items-center justify-between gap-1 px-2 py-1 text-[10px] font-mono-tabular rounded bg-slate-950 hover:bg-slate-800 text-slate-300 border border-slate-800 cursor-pointer"
                      >
                        <span className="truncate">npm run dev</span>
                        {copiedType === 'local_cmd' ? (
                          <Check className="w-3 h-3 text-emerald-400 shrink-0" />
                        ) : (
                          <Copy className="w-3 h-3 text-slate-400 shrink-0" />
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* Sub-tab 2: Hybrid Device/Phone IP Workflow */}
              {linkToolsTab === 'hybrid' && (
                <div className="space-y-2 text-[11px]">
                  {(ytBrowserMeta || inspectedInfo) && (
                    <div className="flex items-center gap-2 bg-slate-950 border border-slate-800 rounded-md p-1.5">
                      {(ytBrowserMeta?.thumbnail || inspectedInfo?.thumbnail) && (
                        <img
                          src={ytBrowserMeta?.thumbnail || inspectedInfo?.thumbnail}
                          alt={resolvedYtTitle || 'YouTube'}
                          className="w-12 h-8 object-cover rounded border border-slate-800 shrink-0"
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <p className="text-[11px] font-semibold text-slate-100 truncate">
                          {resolvedYtTitle}
                        </p>
                        <p className="text-[10px] text-emerald-400 truncate font-myanmar">
                          {ytBrowserMeta?.authorName ? `${ytBrowserMeta.authorName} · ` : ''}
                          {uiLanguage === 'my' ? 'မိမိစက် IP အသင့်' : 'Device IP Ready'}
                        </p>
                      </div>
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-1.5">
                    <a
                      href={
                        detectedYtVideoId
                          ? `https://downsub.com/?url=${encodeURIComponent(canonicalYtWatchUrl)}`
                          : 'https://downsub.com/'
                      }
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-semibold rounded-md bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-200 border border-indigo-500/40 transition-colors font-myanmar"
                    >
                      <Subtitles className="w-3 h-3 shrink-0" />
                      <span className="truncate">
                        {uiLanguage === 'my' ? 'CC (.srt) ဆွဲရန်' : 'Get CC (.srt)'}
                      </span>
                      <ExternalLink className="w-2.5 h-2.5 shrink-0" />
                    </a>
                    <a
                      href={
                        detectedYtVideoId
                          ? `https://www.ssyoutube.com/watch?v=${detectedYtVideoId}`
                          : 'https://en.savefrom.net/'
                      }
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-semibold rounded-md bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-200 border border-emerald-500/40 transition-colors font-myanmar"
                    >
                      <FileVideo className="w-3 h-3 shrink-0" />
                      <span className="truncate">
                        {uiLanguage === 'my' ? 'MP4 ဆွဲရန်' : 'Get MP4'}
                      </span>
                      <ExternalLink className="w-2.5 h-2.5 shrink-0" />
                    </a>
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    <a
                      href="https://cobalt.tools/"
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => {
                        if (canonicalYtWatchUrl) {
                          void handleCopyText(canonicalYtWatchUrl, 'url');
                        }
                      }}
                      className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1 text-[10px] rounded bg-slate-950 hover:bg-slate-800 text-slate-300 border border-slate-800 font-myanmar"
                    >
                      <span>Cobalt.tools</span>
                      <ExternalLink className="w-2.5 h-2.5" />
                    </a>
                    {canonicalYtWatchUrl && (
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopyText(
                            `yt-dlp -f "bv*[height<=720][vcodec^=avc1]+ba[acodec^=mp4a]/b[height<=720]/b" --merge-output-format mp4 "${canonicalYtWatchUrl}"`,
                            'cmd'
                          )
                        }
                        className="inline-flex items-center gap-1 px-2 py-1 text-[10px] rounded bg-slate-950 hover:bg-slate-800 text-slate-300 border border-slate-800 cursor-pointer font-mono-tabular"
                      >
                        {copiedType === 'cmd' ? (
                          <Check className="w-2.5 h-2.5 text-emerald-400" />
                        ) : (
                          <Terminal className="w-2.5 h-2.5 text-indigo-400" />
                        )}
                        <span>{copiedType === 'cmd' ? 'Copied' : 'yt-dlp'}</span>
                      </button>
                    )}
                  </div>

                  <div className="pt-1.5 border-t border-slate-800 space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] text-slate-400 font-myanmar">
                        {uiLanguage === 'my'
                          ? 'ဆွဲချပြီးဖိုင် တင်၍ တန်းပြန်ရန်'
                          : 'Upload downloaded file & run'}
                      </span>
                      <label className="inline-flex items-center gap-1 text-[10px] text-amber-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={hybridAutoStart}
                          onChange={(e) => setHybridAutoStart(e.target.checked)}
                          className="rounded border-slate-700 bg-slate-950 text-amber-500"
                        />
                        <span>Auto-Start</span>
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        disabled={isProcessing}
                        onClick={() => hybridSrtInputRef.current?.click()}
                        className="inline-flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-semibold rounded-md bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50 cursor-pointer font-myanmar"
                      >
                        <FileText className="w-3 h-3 shrink-0" />
                        <span className="truncate">
                          {uiLanguage === 'my' ? 'CC (.srt) တင်မည်' : 'Upload .SRT'}
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={isProcessing}
                        onClick={() => hybridMediaInputRef.current?.click()}
                        className="inline-flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-semibold rounded-md bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 cursor-pointer font-myanmar"
                      >
                        <Upload className="w-3 h-3 shrink-0" />
                        <span className="truncate">
                          {uiLanguage === 'my' ? 'MP4 တင်မည်' : 'Upload MP4'}
                        </span>
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* Sub-tab 3: Bilibili SESSDATA & cookies.txt */}
              {linkToolsTab === 'cookies' && (
                <div className="space-y-2 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-slate-300 font-myanmar">
                      Bilibili SESSDATA & cookies.txt
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => cookieFileInputRef.current?.click()}
                        className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-[10px] cursor-pointer font-myanmar"
                      >
                        {uiLanguage === 'my' ? '.txt တင်ရန်' : 'Upload .txt'}
                      </button>
                      {(cookiesText || bilibiliSessdata) && (
                        <button
                          type="button"
                          onClick={() => handleSaveCookies('', '')}
                          className="text-[10px] text-rose-400 hover:text-rose-300 cursor-pointer font-myanmar"
                        >
                          {uiLanguage === 'my' ? 'ရှင်းမည်' : 'Clear'}
                        </button>
                      )}
                    </div>
                  </div>

                  <input
                    type="password"
                    value={bilibiliSessdata}
                    onChange={(e) => handleSaveCookies(cookiesText, e.target.value)}
                    placeholder="Bilibili SESSDATA..."
                    className="w-full bg-slate-950 border border-slate-800 focus:border-indigo-500 rounded px-2 py-1 text-xs text-slate-200 font-mono-tabular outline-none"
                  />

                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[10px]">
                      <span className="text-slate-400">cookies.txt / Cookie Header</span>
                      {cookieSavedBadge && (
                        <span className="inline-flex items-center gap-0.5 text-emerald-400 font-myanmar">
                          <Check className="w-3 h-3" />
                          {uiLanguage === 'my' ? 'သိမ်းပြီး' : 'Saved'}
                        </span>
                      )}
                    </div>
                    <textarea
                      rows={2}
                      value={cookiesText}
                      onChange={(e) => handleSaveCookies(e.target.value, bilibiliSessdata)}
                      placeholder="# Netscape HTTP Cookie File..."
                      className="w-full bg-slate-950 border border-slate-800 focus:border-indigo-500 rounded px-2 py-1 text-[11px] text-slate-200 font-mono-tabular outline-none"
                    />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* ================================================================= */}
      {/* BLOCK 2: 3 CREATIVE CONTROLS ONLY                                 */}
      {/* (Output Language · Unified Translation Style · Vision OCR Toggle) */}
      {/* ================================================================= */}
      {settings && onSaveSettings && (
        <div className="rounded-xl border border-slate-800/90 bg-slate-950/90 p-3 space-y-3">
          {/* 1. Output Language */}
          <div className="space-y-1.5">
            <span className="block text-[11px] font-semibold text-slate-300 font-myanmar">
              {uiLanguage === 'my' ? '၂။ ထွက်ရှိမည့် ဘာသာစကား' : '2. Output Language'}
            </span>
            <div className="grid grid-cols-3 gap-1 p-0.5 bg-slate-900 border border-slate-800 rounded-lg">
              {outputLangOptions.map((opt) => {
                const active = settings.targetLanguage === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={isProcessing}
                    onClick={() =>
                      onSaveSettings({
                        ...settings,
                        targetLanguage: opt.id,
                      })
                    }
                    className={`py-1.5 px-1.5 text-[11px] font-semibold rounded-md transition-colors cursor-pointer disabled:opacity-50 font-myanmar truncate ${
                      active
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {uiLanguage === 'my' ? opt.labelMy : opt.labelEn}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 2. Unified 4-Preset Translation Style */}
          <div className="space-y-1.5">
            <span className="block text-[11px] font-semibold text-slate-300 font-myanmar">
              {uiLanguage === 'my' ? 'ဘာသာပြန် စတိုင် (Translation Style)' : 'Translation Style'}
            </span>
            <div className="grid grid-cols-2 gap-1.5">
              {TRANSLATION_STYLE_PRESETS.map((preset) => {
                const isSelected = activeStylePreset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    disabled={isProcessing}
                    onClick={() => handleSelectStylePreset(preset.id)}
                    className={`text-left px-2.5 py-2 rounded-lg border transition-colors cursor-pointer disabled:opacity-50 ${
                      isSelected
                        ? preset.id === 'slang'
                          ? 'bg-amber-500/15 border-amber-500/60 text-amber-100'
                          : 'bg-indigo-600/20 border-indigo-500/60 text-indigo-100'
                        : 'bg-slate-900/70 border-slate-800 text-slate-300 hover:border-slate-700'
                    }`}
                  >
                    <p className="text-[11px] font-semibold leading-tight font-myanmar truncate">
                      {uiLanguage === 'my' ? preset.labelMy : preset.labelEn}
                    </p>
                    <p className="text-[10px] text-slate-400 mt-0.5 leading-snug font-myanmar line-clamp-1">
                      {uiLanguage === 'my' ? preset.descMy : preset.descEn}
                    </p>
                  </button>
                );
              })}
            </div>
            {totalSegmentsCount > 0 && onConvertAllLinesStyle && (
              <div className="pt-1 flex items-center justify-between gap-2">
                <span className="text-[10px] text-slate-400 font-myanmar truncate">
                  {uiLanguage === 'my'
                    ? `လက်ရှိ စာကြောင်း ${totalSegmentsCount} ကြောင်းကို ရွေးထားသည့် စတိုင်ဖြင့် အားလုံးပြောင်းရန်`
                    : `Convert all ${totalSegmentsCount} loaded lines to selected style`}
                </span>
                <button
                  type="button"
                  disabled={isProcessing}
                  onClick={() => onConvertAllLinesStyle(Boolean(settings.slangMode))}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[10px] font-semibold rounded-md bg-indigo-600/25 hover:bg-indigo-600/40 text-indigo-200 border border-indigo-500/40 transition-colors cursor-pointer disabled:opacity-50 shrink-0 font-myanmar"
                >
                  <Sparkles className="w-3 h-3 text-indigo-300" />
                  <span>
                    {uiLanguage === 'my'
                      ? settings.slangMode
                        ? 'ဗန်းစကား (Slang) အားလုံးပြောင်းမည်'
                        : 'သဘာဝမြန်မာစာ အားလုံးပြောင်းမည်'
                      : settings.slangMode
                      ? 'Convert All to Slang MY'
                      : 'Convert All to Natural MY'}
                  </span>
                </button>
              </div>
            )}
          </div>

          {/* 3. On-Screen Captions (Vision OCR) Switch + Standalone 1-Click OCR Pass */}
          <div
            className={`px-2.5 py-2 rounded-lg border transition-colors space-y-2 ${
              isVisionOcrEnabled
                ? 'bg-cyan-950/30 border-cyan-500/45'
                : 'bg-slate-900/60 border-slate-800/90'
            }`}
          >
            <div className="flex items-center justify-between gap-2.5">
              <div className="flex items-start gap-2 min-w-0">
                <ScanEye
                  className={`w-4 h-4 shrink-0 mt-0.5 ${
                    isVisionOcrEnabled ? 'text-cyan-400' : 'text-slate-400'
                  }`}
                />
                <div className="min-w-0">
                  <p className="text-[11px] font-semibold text-slate-100 font-myanmar leading-snug">
                    {uiLanguage === 'my'
                      ? 'ဖန်သားပြင်ပေါ်က စာတန်းများ ဖတ်မည် (Vision OCR)'
                      : 'On-Screen Captions (Vision OCR)'}
                  </p>
                  <p className="text-[10px] text-slate-400 font-myanmar leading-snug mt-0.5">
                    {isVisionOcrEnabled
                      ? uiLanguage === 'my'
                        ? 'Gemini Vision (3.6-flash / 3.5-lite) ➔ Groq Qwen Vision · စာတန်းမူရင်းနေရာအနီးတွင် ဖော်ပြပေးမည်'
                        : 'Gemini Vision (3.6-flash / 3.5-lite) -> Groq Qwen Vision · floating captions near on-screen text'
                      : uiLanguage === 'my'
                      ? 'ပုံမှန် Off (Quota အပို 0) — တိရစ္ဆာန်/အသံတိတ် စာတန်းများအတွက် ဖွင့်ပါ'
                      : 'Default Off (0 extra quota) — enable for animal/silent on-screen text'}
                  </p>
                </div>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={isVisionOcrEnabled}
                aria-label={
                  uiLanguage === 'my'
                    ? 'ဖန်သားပြင်ပေါ်က စာတန်းများ ဖတ်မည် (Vision OCR)'
                    : 'On-Screen Captions (Vision OCR)'
                }
                disabled={isProcessing}
                onClick={() =>
                  onSaveSettings({
                    ...settings,
                    enableVisionOcr: !isVisionOcrEnabled,
                  })
                }
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 ${
                  isVisionOcrEnabled
                    ? 'bg-cyan-500 border-cyan-400'
                    : 'bg-slate-800 border-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                    isVisionOcrEnabled ? 'translate-x-4' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>

            {onRunVisionOcrOnly && selectedFile && (
              <div className="pt-1.5 border-t border-slate-800/80 flex items-center justify-between gap-2">
                <span className="text-[10px] text-slate-400 font-myanmar truncate">
                  {uiLanguage === 'my'
                    ? 'အသံပြန်မဖတ်ဘဲ ဗီဒီယိုပေါ်က OCR စာတန်းသီးသန့်ဖတ်ရန်'
                    : 'Scan & translate on-screen OCR without re-running audio STT'}
                </span>
                <button
                  type="button"
                  disabled={isProcessing}
                  onClick={onRunVisionOcrOnly}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[10px] font-semibold rounded-md bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-200 border border-cyan-500/40 transition-colors cursor-pointer disabled:opacity-50 shrink-0 font-myanmar"
                >
                  <ScanEye className="w-3 h-3 text-cyan-300" />
                  <span>
                    {uiLanguage === 'my'
                      ? 'OCR သီးသန့်ဖတ်၍ ပေါင်းထည့်ရန်'
                      : 'Scan On-Screen OCR Only'}
                  </span>
                </button>
              </div>
            )}
          </div>

          {/* 4. Zero-Click Automation Engine Status (Auto-Glossary + AI Smart Auto-Blur) */}
          <div className="px-2.5 py-2 rounded-lg border border-emerald-500/30 bg-emerald-950/20 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <Zap className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span className="text-[11px] font-semibold text-emerald-200 font-myanmar truncate">
                  {uiLanguage === 'my'
                    ? 'အလိုအလျောက် စနစ်များ ဖွင့်ထားသည် (Full Automation)'
                    : 'Zero-Click Automation Active'}
                </span>
              </div>
              {onRunAutoBlurDetection && selectedFile && isVideoFile && (
                <button
                  type="button"
                  disabled={isDetectingAutoBlur || isProcessing}
                  onClick={onRunAutoBlurDetection}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 border border-emerald-500/40 transition-colors cursor-pointer disabled:opacity-50 shrink-0 font-myanmar"
                >
                  {isDetectingAutoBlur ? (
                    <Loader2 className="w-2.5 h-2.5 animate-spin text-emerald-300" />
                  ) : (
                    <Sparkles className="w-2.5 h-2.5 text-emerald-300" />
                  )}
                  <span>
                    {uiLanguage === 'my' ? 'AI Auto-Blur ပြန်ချိန်ရန်' : 'Re-Scan Auto-Blur'}
                  </span>
                </button>
              )}
            </div>
            <p className="text-[10px] text-slate-300 font-myanmar leading-snug">
              {uiLanguage === 'my'
                ? '• Auto-Glossary: ဘာသာမပြန်မီ ဇာတ်ကောင်အမည်နှင့် နာမ်စားများကို AI ဖြင့် အလိုအလျောက် စစ်ထုတ်ပေးသည်\n• AI Auto-Blur: ဗီဒီယိုပေါ်ရှိ မူရင်းစာတန်းနေရာကို အလိုအလျောက် ရှာဖွေ၍ Blur ဖုံးပေးသည်'
                : '• Auto-Glossary: Extracts character names & pronouns automatically before Stage 3\n• AI Auto-Blur: Automatically detects burned-in subtitle coordinates & aligns Blur Box'}
            </p>
            {autoBlurResult && (
              <p className="text-[10px] text-emerald-300/90 font-myanmar truncate pt-0.5 border-t border-emerald-500/20">
                ✓ {uiLanguage === 'my' ? autoBlurResult.summaryMy : autoBlurResult.summaryEn}
              </p>
            )}
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* BLOCK 3: CONTEXTUAL STATUS STRIP + SINGLE PRIMARY CTA + FOOTER    */}
      {/* ================================================================= */}
      <div className="rounded-xl border border-slate-800/90 bg-slate-950/90 p-3 space-y-2.5">
        {/* Single Contextual Status Strip */}
        {isProcessing && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1.5 font-medium text-indigo-200 truncate font-myanmar">
                <Loader2 className="w-3.5 h-3.5 text-indigo-400 animate-spin shrink-0" />
                <span className="truncate">
                  {progress.stageNumber > 0 ? `[${progress.stageNumber}/4] ` : ''}
                  {progress.currentTask}
                </span>
              </span>
              <span className="font-mono-tabular text-indigo-300 font-semibold shrink-0">
                {progress.percent}%
              </span>
            </div>
            <progress
              value={Math.max(0, Math.min(100, progress.percent))}
              max={100}
              aria-label="Pipeline progress"
              className="w-full h-1.5 rounded-full overflow-hidden border border-slate-800 bg-slate-900 [&::-webkit-progress-bar]:bg-slate-900 [&::-webkit-progress-value]:bg-indigo-500 [&::-webkit-progress-value]:transition-all [&::-moz-progress-bar]:bg-indigo-500"
            />
            {progress.subProgressText && (
              <p className="text-[10px] text-slate-400 font-mono-tabular truncate">
                {progress.subProgressText}
              </p>
            )}
          </div>
        )}

        {!isProcessing && progress.stage === 'error' && stopDiag && (() => {
          const isPauseInfo =
            stopDiag.category === 'paused_by_user' ||
            stopDiag.category === 'paused_rate_limit_checkpoint';
          return (
            <div
              role="alert"
              className={`rounded-lg border p-2.5 space-y-2 ${
                isPauseInfo
                  ? 'bg-amber-950/35 border-amber-500/45 text-amber-100'
                  : 'bg-red-950/40 border-red-500/50 text-red-100'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2 min-w-0 flex-1">
                  {isPauseInfo ? (
                    <Info className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                  ) : (
                    <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5 mb-0.5">
                      <span className="text-[10px] font-bold uppercase tracking-wide font-myanmar">
                        {uiLanguage === 'my' ? stopDiag.badgeMy : stopDiag.badgeEn}
                      </span>
                      <span className="text-[10px] text-slate-400 font-myanmar">
                        · {uiLanguage === 'my' ? stopDiag.stageLabelMy : stopDiag.stageLabelEn}
                      </span>
                    </div>
                    <p className="text-xs font-semibold text-white font-myanmar leading-snug">
                      {uiLanguage === 'my' ? stopDiag.titleMy : stopDiag.titleEn}
                    </p>
                  </div>
                </div>

                {onDismissError && (
                  <button
                    type="button"
                    onClick={onDismissError}
                    title={uiLanguage === 'my' ? 'ပိတ်မည်' : 'Dismiss'}
                    className="p-0.5 rounded text-slate-400 hover:text-white cursor-pointer shrink-0"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {showErrorDetails && (
                <div className="space-y-1.5 text-[11px] font-myanmar leading-relaxed pt-1 border-t border-slate-800/70">
                  <p className="text-slate-200">
                    <span className="text-amber-300 font-semibold">
                      {uiLanguage === 'my' ? 'အကြောင်းအရင်း: ' : 'Cause: '}
                    </span>
                    {uiLanguage === 'my' ? stopDiag.reasonMy : stopDiag.reasonEn}
                  </p>
                  <p className="text-slate-200">
                    <span className="text-emerald-300 font-semibold">
                      {uiLanguage === 'my' ? 'ဖြေရှင်းနည်း: ' : 'Fix: '}
                    </span>
                    {uiLanguage === 'my' ? stopDiag.solutionMy : stopDiag.solutionEn}
                  </p>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowErrorDetails((prev) => !prev)}
                  className="inline-flex items-center gap-1 text-[10px] font-medium text-slate-300 hover:text-white cursor-pointer font-myanmar"
                >
                  {showErrorDetails ? (
                    <ChevronUp className="w-3 h-3" />
                  ) : (
                    <ChevronDown className="w-3 h-3" />
                  )}
                  <span>
                    {showErrorDetails
                      ? uiLanguage === 'my'
                        ? 'အသေးစိတ် ပိတ်ရန်'
                        : 'Hide details'
                      : uiLanguage === 'my'
                      ? 'အသေးစိတ် ကြည့်ရန်'
                      : 'Show why & fix'}
                  </span>
                </button>

                <div className="flex items-center gap-1.5">
                  {!isProcessing && canResume && (
                    <button
                      type="button"
                      onClick={onResumePipeline}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-[10px] font-bold transition-colors cursor-pointer font-myanmar"
                    >
                      <RotateCw className="w-3 h-3" />
                      <span>
                        {uiLanguage === 'my' ? 'Resume ပြန်ဆက်မည်' : 'Resume'}
                      </span>
                    </button>
                  )}

                  {stopDiag.needsKeyAction && onOpenApiKeysModal && (
                    <button
                      type="button"
                      onClick={() => onOpenApiKeysModal('keys')}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-[10px] font-semibold transition-colors cursor-pointer font-myanmar"
                    >
                      <KeyRound className="w-3 h-3" />
                      <span>
                        {uiLanguage === 'my' ? 'API Keys ဖွင့်ရန်' : 'Open API Keys'}
                      </span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })()}

        {!isProcessing && canResume && progress.stage !== 'error' && (
          <div className="flex items-center gap-2 px-2.5 py-2 rounded-lg bg-amber-950/30 border border-amber-500/40 text-[11px] text-amber-200 font-myanmar">
            <RotateCw className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span className="truncate">{resumeSummaryText}</span>
          </div>
        )}

        {!isProcessing &&
          !canResume &&
          progress.stage !== 'error' &&
          totalSegmentsCount > 0 && (
            <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-emerald-950/25 border border-emerald-500/30 text-[11px]">
              <span className="inline-flex items-center gap-1.5 text-emerald-300 font-medium font-myanmar truncate">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {hasUntranslatedSegments
                    ? uiLanguage === 'my'
                      ? `ဘာသာပြန်ရန် ${untranslatedCount} ကြောင်း ကျန်ရှိသည်`
                      : `${untranslatedCount} lines awaiting translation`
                    : uiLanguage === 'my'
                    ? 'စာတန်းထိုး အဆင်သင့်ဖြစ်ပါပြီ'
                    : 'Subtitles ready'}
                </span>
              </span>
              <span className="font-mono-tabular text-[11px] text-emerald-200 shrink-0">
                {translatedSegmentsCount}/{totalSegmentsCount}
              </span>
            </div>
          )}

        {!isProcessing && totalSegmentsCount > 0 && onDownloadPrimarySrt && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onDownloadPrimarySrt}
              title={
                uiLanguage === 'my'
                  ? 'လက်ရှိ စာတန်းထိုးများကို .SRT ဖိုင်အဖြစ် တိုက်ရိုက်ဒေါင်းမည်'
                  : 'Download subtitles directly as UTF-8 .SRT file'
              }
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-bold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white transition-colors cursor-pointer font-myanmar shadow-sm"
            >
              <Download className="w-3.5 h-3.5 shrink-0" />
              <span>{uiLanguage === 'my' ? '.SRT ဒေါင်းမည်' : 'Download .SRT'}</span>
            </button>
            {onOpenExportSubtitles && (
              <button
                type="button"
                onClick={onOpenExportSubtitles}
                title={
                  uiLanguage === 'my'
                    ? 'Perfect MY / Slang / Bilingual / Styled .SRT / .ASS ရွေးထုတ်ရန်'
                    : 'Choose Track (Perfect MY / Slang / Bilingual / Styled .SRT / .ASS)'
                }
                className="inline-flex items-center gap-1 px-2.5 py-2 text-[11px] font-semibold rounded-lg bg-slate-900 hover:bg-slate-800 text-emerald-300 border border-emerald-500/35 transition-colors cursor-pointer font-myanmar shrink-0"
              >
                <FileText className="w-3.5 h-3.5 shrink-0" />
                <span>SRT/ASS</span>
              </button>
            )}
          </div>
        )}

        {!isProcessing && onOpenPromoStudio && (
          <button
            type="button"
            onClick={onOpenPromoStudio}
            className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-fuchsia-950/40 hover:bg-fuchsia-900/50 text-fuchsia-200 border border-fuchsia-500/35 transition-colors cursor-pointer font-myanmar"
          >
            <Sparkles className="w-3.5 h-3.5 shrink-0" />
            <span>{uiLanguage === 'my' ? 'Promo & Cover Studio' : 'Promo & Cover Studio'}</span>
          </button>
        )}

        {/* Slice 4: Master Cache Micro-Hint above Primary CTA */}
        {!isProcessing &&
          hasMasterCacheReady &&
          (primaryActionKind === 'generate' ||
            primaryActionKind === 'translate_remaining' ||
            primaryActionKind === 'retranslate_all') && (
            <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-950/35 border border-emerald-500/30 text-[10px] text-emerald-300 font-myanmar">
              <Zap className="w-3 h-3 text-emerald-400 shrink-0" />
              <span className="truncate">
                {uiLanguage === 'my'
                  ? 'Master Cache အသင့်ရှိသည် — အသံနှင့် OCR ဖတ်ပြီးသားဖြစ်၍ မြန်မာဘာသာပြန်သို့ တိုက်ရိုက်သွားမည်'
                  : 'Master Cache ready — jumps straight to Burmese translation'}
              </span>
            </div>
          )}

        {/* Single State-Aware Primary CTA Button */}
        <button
          type="button"
          onClick={handlePrimaryAction}
          className={`w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-bold rounded-lg transition-colors cursor-pointer font-myanmar ${
            primaryActionKind === 'pause'
              ? 'bg-amber-600 hover:bg-amber-500 text-white'
              : primaryActionKind === 'resume'
              ? 'bg-amber-500 hover:bg-amber-400 text-slate-950'
              : primaryActionKind === 'upload'
              ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
              : 'bg-indigo-600 hover:bg-indigo-500 text-white'
          }`}
        >
          {primaryActionKind === 'pause' && (
            <>
              <Pause className="w-4 h-4 shrink-0" />
              <span>{t.pausePipelineBtn}</span>
            </>
          )}
          {primaryActionKind === 'resume' && (
            <>
              <RotateCw className="w-4 h-4 shrink-0" />
              <span>
                {uiLanguage === 'my' ? 'ရပ်ထားရာမှ ဆက်လုပ်မည် (Resume)' : 'Resume Pipeline'}
              </span>
            </>
          )}
          {primaryActionKind === 'translate_remaining' && (
            <>
              <Sparkles className="w-4 h-4 shrink-0" />
              <span>
                {uiLanguage === 'my'
                  ? `ကျန် (${untranslatedCount}) ကြောင်း ဘာသာပြန်မည်`
                  : `Translate Remaining (${untranslatedCount})`}
              </span>
            </>
          )}
          {primaryActionKind === 'generate' && (
            <>
              <Play className="w-4 h-4 fill-current shrink-0" />
              <span>
                {uiLanguage === 'my' ? 'စာတန်းထိုး ဖန်တီးမည် (Generate)' : 'Generate Subtitles'}
              </span>
            </>
          )}
          {primaryActionKind === 'retranslate_all' && (
            <>
              <Sparkles className="w-4 h-4 shrink-0" />
              <span>
                {uiLanguage === 'my' ? 'အားလုံး ပြန်လည်ဘာသာပြန်မည်' : 'Re-translate All'}
              </span>
            </>
          )}
          {primaryActionKind === 'upload' && (
            <>
              <Upload className="w-4 h-4 shrink-0" />
              <span>
                {uiLanguage === 'my' ? 'ဗီဒီယိုဖိုင် တင်၍ စတင်ပါ' : 'Upload Video to Start'}
              </span>
            </>
          )}
        </button>

        {/* Unobtrusive Secondary Footer Row */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-slate-400">
          <div className="flex items-center gap-2.5">
            {!isProcessing && primaryActionKind !== 'generate' && selectedFile && (
              <button
                type="button"
                onClick={onStartFullPipeline}
                className="hover:text-indigo-300 transition-colors cursor-pointer font-myanmar"
              >
                {uiLanguage === 'my' ? 'အစမှ ပြန်လုပ်ရန်' : 'Re-run Full'}
              </button>
            )}
            {!isProcessing &&
              primaryActionKind !== 'retranslate_all' &&
              totalSegmentsCount > 0 && (
                <button
                  type="button"
                  onClick={() => onRunGeminiOnly(false)}
                  className="hover:text-indigo-300 transition-colors cursor-pointer font-myanmar"
                >
                  {uiLanguage === 'my' ? 'အားလုံးပြန်ဘာသာပြန်' : 'Re-translate All'}
                </button>
              )}
          </div>

          <div className="flex items-center gap-2.5 ml-auto">
            <button
              type="button"
              onClick={() => setShowLogsDrawer((prev) => !prev)}
              className="inline-flex items-center gap-1 hover:text-slate-200 transition-colors cursor-pointer font-myanmar"
            >
              <Terminal className="w-3 h-3 text-slate-500" />
              <span>
                {uiLanguage === 'my' ? 'Logs' : 'Logs'} ({logs.length})
              </span>
            </button>

            {!isProcessing && (displayFileName || totalSegmentsCount > 0) && (
              <button
                type="button"
                onClick={onClearSavedSession}
                title={t.resetSessionBtn}
                className="inline-flex items-center gap-1 hover:text-rose-400 transition-colors cursor-pointer font-myanmar"
              >
                <Trash2 className="w-3 h-3" />
                <span>{uiLanguage === 'my' ? 'ရှင်းမည်' : 'Reset'}</span>
              </button>
            )}
          </div>
        </div>

        {/* Collapsible Logs Drawer (Hidden by default) */}
        {showLogsDrawer && (
          <div className="pt-2 border-t border-slate-800 space-y-1.5">
            <div className="flex items-center justify-between text-[10px] text-slate-400">
              <span className="font-semibold font-myanmar">{t.logsHeader}</span>
              {logs.length > 0 && (
                <button
                  type="button"
                  onClick={onClearLogs}
                  className="hover:text-slate-200 cursor-pointer font-myanmar"
                >
                  {t.clearLogsBtn}
                </button>
              )}
            </div>
            <div className="max-h-40 overflow-y-auto bg-slate-900/90 border border-slate-800 rounded-md p-2 font-mono-tabular text-[10px] space-y-1">
              {logs.length === 0 ? (
                <p className="text-slate-500 py-2 text-center font-myanmar">{t.logsEmpty}</p>
              ) : (
                logs.map((entry) => (
                  <div key={entry.id} className="leading-snug break-words">
                    <span className="text-slate-500">[{entry.timestamp}]</span>{' '}
                    <span className="text-slate-400">[{entry.stage}]</span>{' '}
                    <span
                      className={
                        entry.level === 'error'
                          ? 'text-red-400'
                          : entry.level === 'warn'
                          ? 'text-amber-300'
                          : entry.level === 'success'
                          ? 'text-emerald-400'
                          : 'text-slate-200'
                      }
                    >
                      {entry.message}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>

      {/* ================================================================= */}
      {/* COLLAPSED ADVANCED ENGINE ACCORDION (Default Closed)              */}
      {/* ================================================================= */}
      {settings && onSaveSettings && (() => {
        const isMy = uiLanguage === 'my';
        const leadInMs = settings.subtitleLeadInMs ?? 50;
        const lingerMs = settings.subtitleLingerMs ?? 450;
        const updatePartial = (partial: Partial<AppSettings>) =>
          onSaveSettings({ ...settings, ...partial });

        return (
          <div className="rounded-xl border border-slate-800/90 bg-slate-950/90 overflow-hidden">
            <button
              type="button"
              onClick={() => setShowAdvancedEngine((prev) => !prev)}
              aria-expanded={showAdvancedEngine}
              className="w-full px-3 py-2.5 flex items-center justify-between gap-2 bg-slate-900/50 hover:bg-slate-900 transition-colors cursor-pointer text-left"
            >
              <div className="flex items-center gap-2 min-w-0">
                <SlidersHorizontal className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-slate-200 font-myanmar truncate">
                    {isMy ? 'အဆင့်မြင့် Engine ချိန်ညှိမှု (Advanced)' : 'Advanced Engine'}
                  </p>
                  <p className="text-[10px] text-slate-400 font-mono-tabular truncate">
                    Auto · {settings.geminiModel} · {settings.geminiBatchSize ?? 20}L · {leadInMs}/
                    {lingerMs}ms
                  </p>
                </div>
              </div>
              {showAdvancedEngine ? (
                <ChevronUp className="w-4 h-4 text-slate-400 shrink-0" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
              )}
            </button>

            {showAdvancedEngine && (
              <div className="p-3 border-t border-slate-800/90 space-y-3">
                {/* Reset Auto */}
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="text-slate-400 font-myanmar">
                    {isMy ? 'Quality-First အလိုအလျောက် စံနှုန်း' : 'Auto-tuned Quality-First'}
                  </span>
                  <button
                    type="button"
                    disabled={isProcessing}
                    onClick={() =>
                      updatePartial({
                        geminiModel: 'gemini-4-hydrogen',
                        whisperModel: 'whisper-large-v3',
                        chunkCooldownSeconds: 12,
                        geminiBatchSize: 20,
                        groqChunkMinutes: 5,
                        subtitleLeadInMs: 50,
                        subtitleLingerMs: 450,
                      })
                    }
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-700 text-[10px] font-medium cursor-pointer disabled:opacity-50 font-myanmar shrink-0"
                  >
                    <RotateCcw className="w-3 h-3 text-amber-400" />
                    <span>{isMy ? 'Auto ပြန်ထား' : 'Reset Auto'}</span>
                  </button>
                </div>

                {/* Gemini & Whisper Models */}
                <div className="space-y-2">
                  <div className="space-y-1">
                    <label className="block text-[11px] font-medium text-slate-400 font-myanmar">
                      {t.geminiModelLabel}
                    </label>
                    <select
                      value={settings.geminiModel}
                      disabled={isProcessing}
                      onChange={(e) =>
                        updatePartial({ geminiModel: e.target.value as GeminiModelOption })
                      }
                      className="w-full bg-slate-900 border border-slate-800 focus:border-indigo-500 rounded-md px-2 py-1.5 text-xs text-slate-200 font-mono-tabular outline-none disabled:opacity-50"
                    >
                      {GEMINI_MODEL_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <label className="block text-[11px] font-medium text-slate-400 font-myanmar">
                      {t.whisperModelLabel}
                    </label>
                    <select
                      value={settings.whisperModel}
                      disabled={isProcessing}
                      onChange={(e) =>
                        updatePartial({ whisperModel: e.target.value as WhisperModelOption })
                      }
                      className="w-full bg-slate-900 border border-slate-800 focus:border-indigo-500 rounded-md px-2 py-1.5 text-xs text-slate-200 font-mono-tabular outline-none disabled:opacity-50"
                    >
                      {WHISPER_MODEL_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Chunk & Cooldown Controls */}
                <div className="pt-2 border-t border-slate-800/80 space-y-2">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-300 font-myanmar">
                    <Timer className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span>{isMy ? 'Chunk & Cooldown ချိန်ညှိမှု' : 'Batch Size & Pacing'}</span>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    <label className="space-y-1">
                      <span className="block text-[10px] text-slate-400">Cooldown</span>
                      <select
                        value={settings.chunkCooldownSeconds ?? 12}
                        disabled={isProcessing}
                        onChange={(e) =>
                          updatePartial({ chunkCooldownSeconds: Number(e.target.value) })
                        }
                        className="w-full bg-slate-900 border border-slate-800 rounded px-1.5 py-1 text-[11px] text-slate-200 font-mono-tabular"
                      >
                        {[15, 12, 10, 20, 5, 3, 0].map((sec) => (
                          <option key={sec} value={sec}>
                            {sec === 0 ? '0s' : `${sec}s`}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="space-y-1">
                      <span className="block text-[10px] text-slate-400">Batch</span>
                      <select
                        value={settings.geminiBatchSize ?? 20}
                        disabled={isProcessing}
                        onChange={(e) =>
                          updatePartial({ geminiBatchSize: Number(e.target.value) })
                        }
                        className="w-full bg-slate-900 border border-slate-800 rounded px-1.5 py-1 text-[11px] text-slate-200 font-mono-tabular"
                      >
                        {[15, 20, 30, 35, 45].map((n) => (
                          <option key={n} value={n}>
                            {n}L
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="space-y-1">
                      <span className="block text-[10px] text-slate-400">Audio</span>
                      <select
                        value={settings.groqChunkMinutes ?? 5}
                        disabled={isProcessing}
                        onChange={(e) =>
                          updatePartial({ groqChunkMinutes: Number(e.target.value) })
                        }
                        className="w-full bg-slate-900 border border-slate-800 rounded px-1.5 py-1 text-[11px] text-slate-200 font-mono-tabular"
                      >
                        {[2, 3, 5, 10, 15].map((m) => (
                          <option key={m} value={m}>
                            {m}m
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                </div>

                {/* Subtitle Timing Sync (Lead-In & Linger) */}
                <div className="pt-2 border-t border-slate-800/80 space-y-2">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-semibold text-slate-300 font-myanmar">
                      {isMy ? 'စာတန်းအချိန်ကိုက် (Lead-In & Linger)' : 'Timing Sync (Pre/Post-Roll)'}
                    </span>
                    <button
                      type="button"
                      disabled={isProcessing}
                      onClick={() =>
                        updatePartial({ subtitleLeadInMs: 50, subtitleLingerMs: 450 })
                      }
                      className="text-[10px] text-indigo-400 hover:text-indigo-300 cursor-pointer font-mono-tabular"
                    >
                      50/450ms
                    </button>
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[10px]">
                      <span className="text-slate-400 font-myanmar">
                        {isMy ? 'Lead-In (ကြိုပေါ်ချိန်)' : 'Pre-Roll (Lead-In)'}
                      </span>
                      <span className="font-mono-tabular text-indigo-300 font-semibold">
                        {leadInMs}ms
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={300}
                      step={10}
                      value={leadInMs}
                      disabled={isProcessing}
                      onChange={(e) =>
                        updatePartial({ subtitleLeadInMs: parseInt(e.target.value, 10) })
                      }
                      className="w-full accent-indigo-500 h-1.5 bg-slate-800 rounded-lg cursor-pointer"
                    />
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[10px]">
                      <span className="text-slate-400 font-myanmar">
                        {isMy ? 'Linger (ဆက်ပေါ်ချိန်)' : 'Post-Roll (Linger)'}
                      </span>
                      <span className="font-mono-tabular text-emerald-300 font-semibold">
                        {lingerMs}ms
                      </span>
                    </div>
                    <input
                      type="range"
                      min={100}
                      max={1200}
                      step={50}
                      value={lingerMs}
                      disabled={isProcessing}
                      onChange={(e) =>
                        updatePartial({ subtitleLingerMs: parseInt(e.target.value, 10) })
                      }
                      className="w-full accent-emerald-500 h-1.5 bg-slate-800 rounded-lg cursor-pointer"
                    />
                  </div>
                </div>

                {/* UI Layout Mode (Moved cleanly out of Header) */}
                {onChangePlatformLayout && (
                  <div className="pt-2 border-t border-slate-800/80 space-y-1.5">
                    <span className="block text-[11px] font-medium text-slate-400 font-myanmar">
                      {isMy ? 'မျက်နှာပြင် UI ပုံစံ (Viewport Mode)' : 'Studio Viewport Mode'}
                    </span>
                    <div className="grid grid-cols-3 gap-1">
                      {(
                        [
                          { id: 'auto' as PlatformLayoutMode, label: 'Auto', icon: <Layout className="w-3 h-3" /> },
                          { id: 'android_apk' as PlatformLayoutMode, label: 'Mobile', icon: <Smartphone className="w-3 h-3" /> },
                          { id: 'desktop_app' as PlatformLayoutMode, label: 'Desktop', icon: <Monitor className="w-3 h-3" /> },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => onChangePlatformLayout(opt.id)}
                          className={`inline-flex items-center justify-center gap-1 py-1 px-2 rounded-md text-[10px] font-semibold border transition-colors cursor-pointer ${
                            platformLayout === opt.id
                              ? 'bg-indigo-600/25 border-indigo-500/70 text-indigo-200'
                              : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {opt.icon}
                          <span>{opt.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })()}
    </section>
  );
};
