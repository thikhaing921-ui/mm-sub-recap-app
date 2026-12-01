import React, { useState, useRef, useMemo, useEffect } from 'react';
import {
  Clapperboard,
  Sparkles,
  Play,
  Square,
  Download,
  Copy,
  Check,
  FileText,
  ArrowRightLeft,
  Clock,
  Trash2,
  Plus,
  Subtitles,
  AlertCircle,
  Loader2,
  CheckCircle2,
  RotateCcw,
  Zap,
  Eye,
  Volume2,
  Mic,
  Scissors,
  Gauge,
  ChevronDown,
  ChevronUp,
  Layers,
  RefreshCw,
  Music,
  Image as ImageIcon,
  X,
  Smartphone,
  Monitor,
} from 'lucide-react';
import type {
  RecapAspectTemplate,
  RecapDeliveryStyle,
  RecapLogoPosition,
  RecapRenderStreamEvent,
  RecapRenderSubtitleMode,
  RecapSegment,
  RecapStreamEvent,
  RecapVisionSceneLogEntry,
  RecapVisualAnalysisMode,
  RecapVoiceId,
} from '../../types/recap';
import {
  getVideoFingerprint,
  type GlossaryEntry,
  type MasterAnalysisCache,
  type OverlayDisplayMode,
  type OverlayStyleConfig,
  type PreviewSourceMode,
  type SubtitleSegment,
  type UILanguage,
} from '../../types/subtitle';
import type { EpisodeRenderPreset } from '../../types/episode';
import {
  generateRecapScriptStream,
  buildRecapSrt,
  buildRecapPlainText,
  mapRecapToSubtitleSegments,
  previewRecapVoice,
  renderRecapVideoStream,
  getCachedVisionSceneLogs,
  clearCachedVisionSceneLogs,
} from '../../services/recapService';
import {
  getRecapStorageKey,
  LEGACY_RECAP_STORAGE_KEY,
  RECAP_PROJECT_STORAGE_PREFIX,
} from '../../utils/recapProjectStorage';

interface PersistedRecapState {
  segments: RecapSegment[];
  completedChunks: number;
  totalChunks: number;
  characterNames: string[];
  lastModelUsed: string | null;
  visualAnalysisMode?: RecapVisualAnalysisMode;
  voice?: RecapVoiceId;
  speed?: number;
  deliveryStyle?: RecapDeliveryStyle;
  bgmVolume?: number;
  aspectTemplate?: RecapAspectTemplate;
  logoPosition?: RecapLogoPosition;
  logoScalePct?: number;
  logoOpacity?: number;
  channelHandle?: string;
  topTitleText?: string;
  bottomTagText?: string;
  updatedAt: string;
}

function loadPersistedRecapState(projectId?: string): PersistedRecapState | null {
  try {
    const projectKey = getRecapStorageKey(projectId);
    let raw = localStorage.getItem(projectKey);
    // One-time migration fallback from legacy global v1 key only if no v2 keys exist yet
    if (!raw && projectId) {
      const hasAnyV2Key = Object.keys(localStorage).some((k) =>
        k.startsWith(RECAP_PROJECT_STORAGE_PREFIX)
      );
      if (!hasAnyV2Key) {
        raw = localStorage.getItem(LEGACY_RECAP_STORAGE_KEY);
      }
    }
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.segments)) {
      const mode: RecapVisualAnalysisMode =
        parsed.visualAnalysisMode === 'srt_only'
          ? 'srt_only'
          : 'dense_storyboard';
      const validPositions: RecapLogoPosition[] = [
        'top-right',
        'top-left',
        'bottom-right',
        'bottom-left',
      ];
      return {
        segments: parsed.segments,
        completedChunks: Number(parsed.completedChunks) || 0,
        totalChunks: Number(parsed.totalChunks) || 0,
        characterNames: Array.isArray(parsed.characterNames)
          ? parsed.characterNames
          : [],
        lastModelUsed: parsed.lastModelUsed || null,
        visualAnalysisMode: mode,
        voice:
          parsed.voice === 'my-MM-NilarNeural'
            ? 'my-MM-NilarNeural'
            : 'my-MM-ThihaNeural',
        speed:
          typeof parsed.speed === 'number' &&
          parsed.speed >= 1.1 &&
          parsed.speed <= 1.5
            ? parsed.speed
            : 1.3,
        deliveryStyle:
          parsed.deliveryStyle === 'natural' ? 'natural' : 'energetic',
        bgmVolume:
          typeof parsed.bgmVolume === 'number' &&
          parsed.bgmVolume >= 0.02 &&
          parsed.bgmVolume <= 0.45
            ? parsed.bgmVolume
            : 0.12,
        aspectTemplate:
          parsed.aspectTemplate === 'tiktok_9_16' ? 'tiktok_9_16' : 'original',
        logoPosition: validPositions.includes(parsed.logoPosition)
          ? parsed.logoPosition
          : 'top-right',
        logoScalePct:
          typeof parsed.logoScalePct === 'number' &&
          parsed.logoScalePct >= 5 &&
          parsed.logoScalePct <= 25
            ? parsed.logoScalePct
            : 11,
        logoOpacity:
          typeof parsed.logoOpacity === 'number' &&
          parsed.logoOpacity >= 0.15 &&
          parsed.logoOpacity <= 1
            ? parsed.logoOpacity
            : 0.78,
        channelHandle:
          typeof parsed.channelHandle === 'string' ? parsed.channelHandle : '',
        topTitleText:
          typeof parsed.topTitleText === 'string' ? parsed.topTitleText : '',
        bottomTagText:
          typeof parsed.bottomTagText === 'string' ? parsed.bottomTagText : '',
        updatedAt: parsed.updatedAt || '',
      };
    }
  } catch {
    // Ignore storage read errors
  }
  return null;
}

export interface MovieRecapPanelProps {
  projectId?: string;
  uiLanguage: UILanguage;
  selectedFile: File | null;
  workspaceSegments: SubtitleSegment[];
  masterAnalysisCache?: MasterAnalysisCache | null;
  onUpdateMasterCache?: (
    patch: Partial<MasterAnalysisCache>,
    explicitFile?: File | null
  ) => void;
  onSyncWorkspaceSourceSegments?: (segments: SubtitleSegment[]) => void;
  geminiApiKey: string;
  geminiApiKeyPool: string[];
  groqApiKey?: string;
  groqApiKeyPool?: string[];
  preferredModel: string;
  glossaryTerms: GlossaryEntry[];
  overlayStyle?: OverlayStyleConfig;
  overlayMode?: OverlayDisplayMode;
  slangMode?: boolean;
  previewSourceMode?: PreviewSourceMode;
  onSwitchToOriginalPreview?: () => void;
  onApplyToMainTimeline: (newSegments: SubtitleSegment[]) => void;
  onRecapRendered?: (
    renderedMp4File: File,
    syncedSegments: RecapSegment[],
    meta?: {
      remappedOriginalSegments: SubtitleSegment[];
      subtitleModeUsed: RecapRenderSubtitleMode;
      burnedInSubtitles: boolean;
    }
  ) => void;
  onClearRecapOutputs?: () => void;
  onSeekVideo?: (timeSec: number) => void;
  onBusyStateChange?: (isBusy: boolean) => void;
  onRecapSegmentsChange?: (segments: RecapSegment[]) => void;
  onRenderPresetChange?: (preset: EpisodeRenderPreset) => void;
}

function formatTimeDisplay(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

const SPEED_PRESETS = [1.1, 1.2, 1.3, 1.4, 1.5] as const;

export const MovieRecapPanel: React.FC<MovieRecapPanelProps> = ({
  projectId,
  uiLanguage,
  selectedFile,
  workspaceSegments,
  masterAnalysisCache,
  onUpdateMasterCache,
  onSyncWorkspaceSourceSegments,
  geminiApiKey,
  geminiApiKeyPool,
  groqApiKey,
  groqApiKeyPool,
  preferredModel,
  glossaryTerms,
  overlayStyle,
  overlayMode = 'myanmar',
  slangMode = false,
  previewSourceMode = 'original',
  onSwitchToOriginalPreview,
  onApplyToMainTimeline,
  onRecapRendered,
  onClearRecapOutputs,
  onSeekVideo,
  onBusyStateChange,
  onRecapSegmentsChange,
  onRenderPresetChange,
}) => {
  const isMy = uiLanguage === 'my';

  const initialSaved = useMemo(
    () => loadPersistedRecapState(projectId),
    // Initial mount load only; project switches are handled explicitly below
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  const loadedProjectIdRef = useRef<string | undefined>(projectId);

  const [recapSegments, setRecapSegments] = useState<RecapSegment[]>(
    () => initialSaved?.segments ?? []
  );
  const translatedWorkspaceCount = useMemo(
    () =>
      workspaceSegments.filter((s) =>
        Boolean(
          s.burmeseText?.trim() ||
            s.perfectBurmeseText?.trim() ||
            s.slangBurmeseText?.trim()
        )
      ).length,
    [workspaceSegments]
  );
  const [recapRenderSubtitleMode, setRecapRenderSubtitleMode] =
    useState<RecapRenderSubtitleMode>(() =>
      workspaceSegments.some((s) =>
        Boolean(
          s.burmeseText?.trim() ||
            s.perfectBurmeseText?.trim() ||
            s.slangBurmeseText?.trim()
        )
      )
        ? 'original_translated'
        : 'none'
    );
  const [recapApplyPermanentBlur, setRecapApplyPermanentBlur] = useState<boolean>(
    () =>
      Boolean(
        !overlayStyle ||
          overlayStyle.blurStep > 0 ||
          overlayStyle.bgOpacityStep > 0
      )
  );
  const [useWorkspaceSubtitles, setUseWorkspaceSubtitles] =
    useState<boolean>(true);

  // Visual Analysis Mode + Master Vision Cache
  const [visualAnalysisMode, setVisualAnalysisMode] =
    useState<RecapVisualAnalysisMode>(
      () => initialSaved?.visualAnalysisMode ?? 'dense_storyboard'
    );
  const [visionSceneLogs, setVisionSceneLogs] = useState<
    RecapVisionSceneLogEntry[]
  >([]);
  const [showVisionLogViewer, setShowVisionLogViewer] =
    useState<boolean>(false);

  const [customSrtText, setCustomSrtText] = useState<string>('');
  const [showCustomSrtInput, setShowCustomSrtInput] = useState<boolean>(false);

  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [progressPct, setProgressPct] = useState<number>(() => {
    if (
      initialSaved &&
      initialSaved.totalChunks > 0 &&
      initialSaved.completedChunks > 0
    ) {
      return Math.min(
        100,
        Math.round(
          (initialSaved.completedChunks / initialSaved.totalChunks) * 100
        )
      );
    }
    return 0;
  });
  const [progressMsg, setProgressMsg] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastModelUsed, setLastModelUsed] = useState<string | null>(
    () => initialSaved?.lastModelUsed ?? null
  );
  const [completedChunksInfo, setCompletedChunksInfo] = useState<{
    done: number;
    total: number;
  } | null>(() =>
    initialSaved && initialSaved.totalChunks > 0
      ? {
          done: initialSaved.completedChunks,
          total: initialSaved.totalChunks,
        }
      : null
  );
  const [savedCharacterNames, setSavedCharacterNames] = useState<string[]>(
    () => initialSaved?.characterNames ?? []
  );

  // Slice 2: Edge-TTS Voiceover & Dynamic Shot FFmpeg Render state
  const [voice, setVoice] = useState<RecapVoiceId>(
    () => initialSaved?.voice ?? 'my-MM-ThihaNeural'
  );
  const [speed, setSpeed] = useState<number>(
    () => initialSaved?.speed ?? 1.3
  );
  const [deliveryStyle, setDeliveryStyle] = useState<RecapDeliveryStyle>(
    () => initialSaved?.deliveryStyle ?? 'energetic'
  );
  const [isPreviewingVoice, setIsPreviewingVoice] = useState<boolean>(false);
  const [isPlayingPreview, setIsPlayingPreview] = useState<boolean>(false);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewAudioUrlRef = useRef<string | null>(null);

  const [isRenderingVideo, setIsRenderingVideo] = useState<boolean>(false);
  const [renderProgressPct, setRenderProgressPct] = useState<number>(0);
  const [renderProgressMsg, setRenderProgressMsg] = useState<string>('');
  const [renderErrorMsg, setRenderErrorMsg] = useState<string | null>(null);
  const [renderedRecapFile, setRenderedRecapFile] = useState<File | null>(null);
  const [renderedTotalDurationSec, setRenderedTotalDurationSec] =
    useState<number>(0);
  const renderAbortRef = useRef<AbortController | null>(null);

  // Custom BGM Audio Track (0% Original Video Audio; optional user music mixed under Edge-TTS)
  const [bgmFile, setBgmFile] = useState<File | null>(null);
  const [bgmVolume, setBgmVolume] = useState<number>(
    () => initialSaved?.bgmVolume ?? 0.12
  );
  const bgmInputRef = useRef<HTMLInputElement | null>(null);

  // 1-Pass Channel Branding (Logo Image, Channel Handle, 9:16 TikTok/Reels Title Template)
  const [showBrandingPanel, setShowBrandingPanel] = useState<boolean>(true);
  const [aspectTemplate, setAspectTemplate] = useState<RecapAspectTemplate>(
    () => initialSaved?.aspectTemplate ?? 'original'
  );
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [logoPreviewUrl, setLogoPreviewUrl] = useState<string | null>(null);
  const [logoPosition, setLogoPosition] = useState<RecapLogoPosition>(
    () => initialSaved?.logoPosition ?? 'top-right'
  );
  const [logoScalePct, setLogoScalePct] = useState<number>(
    () => initialSaved?.logoScalePct ?? 11
  );
  const [logoOpacity, setLogoOpacity] = useState<number>(
    () => initialSaved?.logoOpacity ?? 0.78
  );
  const [channelHandle, setChannelHandle] = useState<string>(
    () => initialSaved?.channelHandle ?? ''
  );
  const [topTitleText, setTopTitleText] = useState<string>(
    () => initialSaved?.topTitleText ?? ''
  );
  const [bottomTagText, setBottomTagText] = useState<string>(
    () => initialSaved?.bottomTagText ?? ''
  );
  const logoInputRef = useRef<HTMLInputElement | null>(null);

  // Manage preview ObjectURL lifecycle for uploaded Channel Logo
  useEffect(() => {
    if (!logoFile) {
      setLogoPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(logoFile);
    setLogoPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [logoFile]);

  const [copiedAll, setCopiedAll] = useState<boolean>(false);
  const [appliedToast, setAppliedToast] = useState<boolean>(false);

  const abortControllerRef = useRef<AbortController | null>(null);

  // Slice 4: Report active generation/rendering state to StudioHubPanel
  useEffect(() => {
    onBusyStateChange?.(isGenerating || isRenderingVideo);
  }, [isGenerating, isRenderingVideo, onBusyStateChange]);

  // Keep parent App.tsx aware of live Recap Script beats so Hardsub MP4 Render can select Recap Script text anytime
  useEffect(() => {
    onRecapSegmentsChange?.(recapSegments);
  }, [recapSegments, onRecapSegmentsChange]);

  // Keep Smart 10-Minute Episode Mode synced with user's active Voice, BGM, Blur, Subtitle & Branding presets
  useEffect(() => {
    onRenderPresetChange?.({
      visualAnalysisMode,
      voice,
      speed,
      deliveryStyle,
      subtitleMode: recapRenderSubtitleMode,
      applyPermanentBlur: recapApplyPermanentBlur,
      bgmFile,
      bgmVolume,
      branding: {
        aspectTemplate,
        logoFile,
        logoPosition,
        logoScalePct,
        logoOpacity,
        channelHandle,
        topTitleText,
        bottomTagText,
      },
    });
  }, [
    visualAnalysisMode,
    voice,
    speed,
    deliveryStyle,
    recapRenderSubtitleMode,
    recapApplyPermanentBlur,
    bgmFile,
    bgmVolume,
    aspectTemplate,
    logoFile,
    logoPosition,
    logoScalePct,
    logoOpacity,
    channelHandle,
    topTitleText,
    bottomTagText,
    onRenderPresetChange,
  ]);

  // Slice 3: Check if masterAnalysisCache matches the current selectedFile
  const activeMasterCache = useMemo<MasterAnalysisCache | null>(() => {
    if (!selectedFile || !masterAnalysisCache) return null;
    const fp = getVideoFingerprint(selectedFile);
    return masterAnalysisCache.videoFingerprint === fp
      ? masterAnalysisCache
      : null;
  }, [selectedFile, masterAnalysisCache]);

  // Sync cached Vision Scene Logs whenever videoFile, visualAnalysisMode, or activeMasterCache changes
  useEffect(() => {
    if (!selectedFile || visualAnalysisMode === 'srt_only') {
      setVisionSceneLogs([]);
      return;
    }
    const cached = getCachedVisionSceneLogs(
      selectedFile,
      visualAnalysisMode
    );
    if (cached.length > 0) {
      setVisionSceneLogs(cached);
      return;
    }
    if (
      activeMasterCache?.visualSceneLog &&
      activeMasterCache.visualSceneLog.trim().length > 0
    ) {
      setVisionSceneLogs([
        {
          chunkIndex: 0,
          chunkStart: 0,
          chunkEnd: 120,
          sceneLogText: activeMasterCache.visualSceneLog,
          modelUsed:
            activeMasterCache.visualSceneLogMode === 'unified_ocr_2x2' ||
            activeMasterCache.visualSceneLogMode === 'unified_ocr_6panel' ||
            activeMasterCache.visualSceneLogMode === 'unified_master_6panel'
              ? 'gemini-vision-unified'
              : 'master-cache',
          mode: visualAnalysisMode,
          fromCache: true,
        },
      ]);
      return;
    }
    setVisionSceneLogs([]);
  }, [selectedFile, visualAnalysisMode, activeMasterCache]);

  // Clean up preview audio on unmount
  useEffect(() => {
    return () => {
      renderAbortRef.current?.abort();
      if (previewAudioRef.current) {
        previewAudioRef.current.pause();
        previewAudioRef.current = null;
      }
      if (previewAudioUrlRef.current) {
        URL.revokeObjectURL(previewAudioUrlRef.current);
        previewAudioUrlRef.current = null;
      }
    };
  }, []);

  // Per-project Recap Studio hydration whenever activeProjectId switches in ProjectSwitcher
  useEffect(() => {
    if (renderAbortRef.current) {
      renderAbortRef.current.abort();
      renderAbortRef.current = null;
    }
    setIsRenderingVideo(false);

    if (loadedProjectIdRef.current === projectId) return;
    loadedProjectIdRef.current = projectId;
    const saved = loadPersistedRecapState(projectId);
    setRecapSegments(saved?.segments ?? []);
    setCompletedChunksInfo(
      saved && saved.totalChunks > 0
        ? { done: saved.completedChunks, total: saved.totalChunks }
        : null
    );
    setSavedCharacterNames(saved?.characterNames ?? []);
    setLastModelUsed(saved?.lastModelUsed ?? null);
    setVisualAnalysisMode(saved?.visualAnalysisMode ?? 'dense_storyboard');
    setVoice(saved?.voice ?? 'my-MM-ThihaNeural');
    setSpeed(saved?.speed ?? 1.3);
    setDeliveryStyle(saved?.deliveryStyle ?? 'energetic');
    setBgmVolume(saved?.bgmVolume ?? 0.12);
    setAspectTemplate(saved?.aspectTemplate ?? 'original');
    setLogoPosition(saved?.logoPosition ?? 'top-right');
    setLogoScalePct(saved?.logoScalePct ?? 11);
    setLogoOpacity(saved?.logoOpacity ?? 0.78);
    setChannelHandle(saved?.channelHandle ?? '');
    setTopTitleText(saved?.topTitleText ?? '');
    setBottomTagText(saved?.bottomTagText ?? '');
    setRenderedRecapFile(null);
    setProgressPct(
      saved && saved.totalChunks > 0 && saved.completedChunks > 0
        ? Math.min(100, Math.round((saved.completedChunks / saved.totalChunks) * 100))
        : 0
    );
    setProgressMsg('');
    setErrorMsg(null);
    setRenderErrorMsg(null);
  }, [projectId]);

  // Auto-save recap segments, settings & chunk checkpoint scoped to active projectId
  useEffect(() => {
    if (loadedProjectIdRef.current !== projectId) return;
    try {
      const payload: PersistedRecapState = {
        segments: recapSegments,
        completedChunks: completedChunksInfo?.done ?? 0,
        totalChunks: completedChunksInfo?.total ?? 0,
        characterNames: savedCharacterNames,
        lastModelUsed,
        visualAnalysisMode,
        voice,
        speed,
        deliveryStyle,
        bgmVolume,
        aspectTemplate,
        logoPosition,
        logoScalePct,
        logoOpacity,
        channelHandle,
        topTitleText,
        bottomTagText,
        updatedAt: new Date().toISOString(),
      };
      localStorage.setItem(
        getRecapStorageKey(projectId),
        JSON.stringify(payload)
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [
    projectId,
    recapSegments,
    completedChunksInfo,
    savedCharacterNames,
    lastModelUsed,
    visualAnalysisMode,
    voice,
    speed,
    deliveryStyle,
    bgmVolume,
    aspectTemplate,
    logoPosition,
    logoScalePct,
    logoOpacity,
    channelHandle,
    topTitleText,
    bottomTagText,
  ]);

  // Analyze how many Audio STT vs Stage 2B Vision OCR lines exist in workspaceSegments + activeMasterCache
  const workspaceStats = useMemo(() => {
    let audioCount = 0;
    let ocrCount = 0;
    for (const seg of workspaceSegments) {
      if (seg.isVisualOcr || seg.source === 'visual_ocr') {
        ocrCount++;
      } else {
        audioCount++;
      }
    }
    const cachedAudioCount = activeMasterCache?.audioSegments?.length ?? 0;
    const cachedOcrCount = activeMasterCache?.visualOcrSegments?.length ?? 0;
    const effectiveAudioCount = Math.max(audioCount, cachedAudioCount);
    const effectiveOcrCount = Math.max(ocrCount, cachedOcrCount);
    return {
      total: Math.max(
        workspaceSegments.length,
        effectiveAudioCount + effectiveOcrCount
      ),
      audioCount: effectiveAudioCount,
      ocrCount: effectiveOcrCount,
      hasMasterAudioCache: cachedAudioCount > 0,
      hasMasterOcrCache: Boolean(activeMasterCache?.visualOcrScanned),
      hasMasterSceneLogCache: Boolean(
        activeMasterCache?.visualOcrScanned &&
          activeMasterCache?.visualSceneLog &&
          activeMasterCache.visualSceneLog.trim().length > 0
      ),
    };
  }, [workspaceSegments, activeMasterCache]);

  // Compute total Burmese word count & average words per atomic beat
  const scriptWordStats = useMemo(() => {
    if (recapSegments.length === 0) {
      return { totalWords: 0, avgWordsPerBeat: 0 };
    }
    let totalWords = 0;
    for (const seg of recapSegments) {
      const words = seg.text
        .trim()
        .split(/\s+/)
        .filter(Boolean).length;
      totalWords += words;
    }
    return {
      totalWords,
      avgWordsPerBeat: Math.round(totalWords / recapSegments.length),
    };
  }, [recapSegments]);

  const hasSubtitlesInput =
    (useWorkspaceSubtitles && workspaceStats.total > 0) ||
    (showCustomSrtInput && customSrtText.trim().length > 0);
  const canGenerateRecap = Boolean(selectedFile) || hasSubtitlesInput;

  const effectiveVisualMode: RecapVisualAnalysisMode = !selectedFile
    ? 'srt_only'
    : visualAnalysisMode;

  const hasVisionCacheReady =
    Boolean(selectedFile) &&
    effectiveVisualMode !== 'srt_only' &&
    (visionSceneLogs.length > 0 || workspaceStats.hasMasterSceneLogCache);

  const partialVisionScannedSec =
    activeMasterCache &&
    !activeMasterCache.visualOcrScanned &&
    typeof activeMasterCache.visualLastScannedSec === 'number' &&
    activeMasterCache.visualLastScannedSec > 0
      ? activeMasterCache.visualLastScannedSec
      : 0;

  const hasPartialVisionResume =
    !isGenerating &&
    Boolean(selectedFile) &&
    effectiveVisualMode !== 'srt_only' &&
    partialVisionScannedSec > 0 &&
    canGenerateRecap;

  const canResumeRecap =
    !isGenerating &&
    completedChunksInfo !== null &&
    completedChunksInfo.done > 0 &&
    completedChunksInfo.done < completedChunksInfo.total &&
    recapSegments.length > 0 &&
    canGenerateRecap;

  const glossaryContextString = useMemo(() => {
    if (!glossaryTerms || glossaryTerms.length === 0) return '';
    return glossaryTerms
      .map(
        (g) =>
          `${g.originalTerm} = ${g.myanmarTranslation}${
            g.pronounNote ? ` (${g.pronounNote})` : ''
          }`
      )
      .join('\n');
  }, [glossaryTerms]);

  const runRecapGeneration = async (
    isResume: boolean,
    forceRefreshVisionCache = false
  ) => {
    if (!canGenerateRecap) {
      setErrorMsg(
        isMy
          ? 'ကျေးဇူးပြု၍ ဗီဒီယိုဖိုင် ရွေးချယ်ပါ သို့မဟုတ် စာတန်းထိုး (.SRT) ထည့်သွင်းပါ။'
          : 'Please select a video file or provide subtitles (.SRT) first.'
      );
      return;
    }

    const startChunkIdx =
      isResume && completedChunksInfo ? completedChunksInfo.done : 0;
    const baseSegments = isResume ? recapSegments : [];
    const baseChars = isResume ? savedCharacterNames : [];

    setErrorMsg(null);
    setIsGenerating(true);

    if (!isResume) {
      setRecapSegments([]);
      setCompletedChunksInfo(null);
      setSavedCharacterNames([]);
      setLastModelUsed(null);
      setRenderedRecapFile(null);
      setProgressPct(2);
      if (forceRefreshVisionCache) {
        clearCachedVisionSceneLogs(selectedFile);
        setVisionSceneLogs([]);
      }
    }

    if (hasVisionCacheReady && !forceRefreshVisionCache) {
      setProgressMsg(
        isMy
          ? `⚡ Master Analysis Cache (${workspaceStats.audioCount} Audio + ${workspaceStats.ocrCount} OCR + Scene Log) ကို တိုက်ရိုက်သုံး၍ V2 Atomic Beats ရေးသားနေပါသည်...`
          : `⚡ Reusing Master Analysis Cache (${workspaceStats.audioCount} Audio + ${workspaceStats.ocrCount} OCR + Scene Log) to write V2 Atomic Beats...`
      );
    } else if (effectiveVisualMode === 'dense_storyboard') {
      setProgressMsg(
        isMy
          ? `🖼️ [1-Pass Master Vision] 6-Panel Unified Vision (Spatial OCR + Visual Scene Log) ထုတ်ယူပြီး V2 Recap Script ရေးသားနေပါသည်...`
          : `🖼️ [1-Pass Master Vision] Extracting 6-Panel Unified Vision (Spatial OCR + Scene Log) -> V2 Atomic Recap Script...`
      );
    } else {
      setProgressMsg(
        isMy
          ? `✍️ [SRT Only] အသင့်ရှိပြီးသား စာတန်းထိုး (${workspaceStats.audioCount} Audio + ${workspaceStats.ocrCount} Vision OCR) မှ V2 Atomic Recap Script ရေးသားနေပါသည်...`
          : `✍️ [SRT Only] Writing V2 Atomic Recap Script from ${workspaceStats.audioCount} Audio + ${workspaceStats.ocrCount} Vision OCR lines...`
      );
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const result = await generateRecapScriptStream({
        videoFile: selectedFile,
        workspaceSegments: useWorkspaceSubtitles ? workspaceSegments : [],
        customSrtText: showCustomSrtInput ? customSrtText : undefined,
        masterAnalysisCache: activeMasterCache,
        onUpdateMasterCache,
        onSyncWorkspaceSourceSegments,
        visualAnalysisMode: effectiveVisualMode,
        cachedVisionSceneLogs: forceRefreshVisionCache
          ? []
          : visionSceneLogs,
        forceRefreshVisionCache,
        startFromChunkIndex: startChunkIdx,
        initialSegments: baseSegments,
        initialCharacterNames: baseChars,
        geminiApiKey,
        geminiApiKeyPool,
        groqApiKey,
        groqApiKeyPool,
        preferredModel,
        glossaryContext: glossaryContextString,
        signal: controller.signal,
        onEvent: (event: RecapStreamEvent) => {
          if (event.type === 'progress') {
            setProgressPct(event.pct);
            setProgressMsg(event.message);
          } else if (event.type === 'vision_log_done') {
            setVisionSceneLogs((prev) => {
              const filtered = prev.filter(
                (item) => item.chunkIndex !== event.entry.chunkIndex
              );
              return [...filtered, event.entry].sort(
                (a, b) => a.chunkIndex - b.chunkIndex
              );
            });
          } else if (event.type === 'chunk_done') {
            setCompletedChunksInfo({
              done: event.chunkIndex + 1,
              total: event.totalChunks,
            });
            if (event.characterNames) {
              setSavedCharacterNames(event.characterNames);
            }
            if (event.modelUsed) {
              setLastModelUsed(event.modelUsed);
            }
            setRecapSegments((prev) => [...prev, ...event.segments]);
          } else if (event.type === 'done') {
            setRecapSegments(event.segments);
            setLastModelUsed(event.modelUsed);
            setProgressPct(100);
          } else if (event.type === 'error') {
            setErrorMsg(event.message);
          }
        },
      });

      if (result.visionSceneLogs && result.visionSceneLogs.length > 0) {
        setVisionSceneLogs(result.visionSceneLogs);
      }
      if (result.segments.length > 0) {
        setRecapSegments(result.segments);
        setLastModelUsed(result.modelUsed);
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        setProgressMsg(
          isMy
            ? 'Recap ထုတ်လုပ်မှုကို ခေတ္တရပ်ထားပါသည် (Resume ဖြင့် ဆက်ထုတ်နိုင်ပါသည်)။'
            : 'Recap generation paused (Click Resume to continue).'
        );
      } else {
        setErrorMsg(
          err?.message ||
            (isMy
              ? 'Recap Script ထုတ်လုပ်ရာတွင် အမှားအယွင်း ဖြစ်ပေါ်ခဲ့ပါသည် (Resume ဖြင့် ဆက်ထုတ်နိုင်ပါသည်)။'
              : 'Failed to generate Movie Recap script (You can Resume from the last completed chunk).')
        );
      }
    } finally {
      setIsGenerating(false);
      abortControllerRef.current = null;
    }
  };

  const handleStopGenerate = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  };

  const handleClearSavedRecap = () => {
    setRecapSegments([]);
    setCompletedChunksInfo(null);
    setSavedCharacterNames([]);
    setRenderedRecapFile(null);
    setProgressPct(0);
    setProgressMsg('');
    setErrorMsg(null);
    setRenderErrorMsg(null);
    onClearRecapOutputs?.();
    try {
      localStorage.removeItem(getRecapStorageKey(projectId));
    } catch {
      // Ignore
    }
  };

  // ==========================================================================
  // SLICE 2 HANDLERS: VOICE PREVIEW & DYNAMIC SHOT FFMPEG RENDER
  // ==========================================================================

  const handlePreviewVoice = async () => {
    if (isPlayingPreview && previewAudioRef.current) {
      previewAudioRef.current.pause();
      setIsPlayingPreview(false);
      return;
    }

    setIsPreviewingVoice(true);
    setRenderErrorMsg(null);
    try {
      const sampleText =
        recapSegments.length > 0 && recapSegments[0].text.trim()
          ? recapSegments[0].text.trim().slice(0, 140)
          : undefined;

      const audioUrl = await previewRecapVoice({
        voice,
        speed,
        deliveryStyle,
        sampleText,
      });

      if (previewAudioRef.current) {
        previewAudioRef.current.pause();
      }
      if (previewAudioUrlRef.current) {
        URL.revokeObjectURL(previewAudioUrlRef.current);
      }

      previewAudioUrlRef.current = audioUrl;
      const audio = new Audio(audioUrl);
      previewAudioRef.current = audio;

      audio.onended = () => setIsPlayingPreview(false);
      audio.onerror = () => setIsPlayingPreview(false);

      setIsPlayingPreview(true);
      await audio.play();
    } catch (err: any) {
      setRenderErrorMsg(
        err?.message ||
          (isMy
            ? 'အသံစမ်းသပ်ရာတွင် အမှားအယွင်း ဖြစ်ပေါ်ခဲ့ပါသည်။'
            : 'Failed to preview Edge-TTS voice.')
      );
      setIsPlayingPreview(false);
    } finally {
      setIsPreviewingVoice(false);
    }
  };

  const handleRenderRecapVideo = async () => {
    if (!selectedFile) {
      setRenderErrorMsg(
        isMy
          ? 'Recap ဗီဒီယို (MP4) Render ထုတ်ရန် ကျေးဇူးပြု၍ မူရင်းဗီဒီယိုဖိုင်ကို အရင်ရွေးချယ်ပေးပါ။'
          : 'Please load the source video file before rendering the Recap MP4 video.'
      );
      return;
    }
    if (recapSegments.length === 0) {
      setRenderErrorMsg(
        isMy
          ? 'ကျေးဇူးပြု၍ Recap Script အရင်ထုတ်ပေးပါ။'
          : 'Please generate the Recap Script first.'
      );
      return;
    }

    const renderOwnerProjectId = projectId ?? '';

    setRenderErrorMsg(null);
    setIsRenderingVideo(true);
    setRenderedRecapFile(null);
    setRenderProgressPct(2);
    setRenderProgressMsg(
      isMy
        ? 'ဗီဒီယိုဖိုင်ကို 8 MB Chunks ဖြင့် Server သို့ တင်ပို့နေပါသည်...'
        : 'Uploading source video in 8 MB chunks...'
    );

    const controller = new AbortController();
    renderAbortRef.current = controller;

    try {
      const effectiveSubMode: RecapRenderSubtitleMode =
        recapRenderSubtitleMode === 'original_translated' &&
        workspaceSegments.length === 0
          ? 'none'
          : recapRenderSubtitleMode;

      const hasAnyBrandingConfigured = Boolean(
        logoFile ||
          channelHandle.trim() ||
          aspectTemplate === 'tiktok_9_16' ||
          topTitleText.trim()
      );

      const result = await renderRecapVideoStream({
        videoFile: selectedFile,
        segments: recapSegments,
        voice,
        speed,
        deliveryStyle,
        subtitleMode: effectiveSubMode,
        applyPermanentBlur: recapApplyPermanentBlur,
        sourceSubtitles: workspaceSegments,
        overlayStyle,
        overlayMode,
        slangMode,
        bgmFile,
        bgmVolume,
        branding: hasAnyBrandingConfigured
          ? {
              logoFile,
              logoPosition,
              logoScalePct,
              logoOpacity,
              channelHandle: channelHandle.trim() || undefined,
              aspectTemplate,
              topTitleText: topTitleText.trim() || undefined,
              bottomTagText: bottomTagText.trim() || undefined,
            }
          : undefined,
        signal: controller.signal,
        onEvent: (event: RecapRenderStreamEvent) => {
          if ((projectId ?? '') !== renderOwnerProjectId) return;
          if (event.type === 'progress') {
            setRenderProgressPct(event.pct);
            setRenderProgressMsg(event.message);
          }
        },
      });

      if ((projectId ?? '') !== renderOwnerProjectId) {
        return;
      }

      setRecapSegments(result.syncedSegments);
      setRenderedRecapFile(result.renderedFile);
      setRenderedTotalDurationSec(result.totalDurationSec);
      setRenderProgressPct(100);
      const subSummaryMy =
        result.subtitleModeUsed === 'original_translated'
          ? ` + မူရင်းဘာသာပြန်စာတန်း ${result.remappedOriginalSegments.length} ကြောင်း (1-Pass)`
          : result.subtitleModeUsed === 'recap_script'
          ? ` + Recap Script စာတန်း (1-Pass)`
          : recapApplyPermanentBlur
          ? ` + အမြဲဖုံး Blur`
          : '';
      setRenderProgressMsg(
        isMy
          ? `Recap MP4 (${result.totalDurationSec.toFixed(1)}s${subSummaryMy}) ကို Main Preview သို့ ထည့်သွင်းပြီးပါပြီ!`
          : `Rendered Recap MP4 (${result.totalDurationSec.toFixed(1)}s · ${result.subtitleModeUsed}) & auto-loaded into Main Preview!`
      );

      // Automatically load rendered Recap MP4 + exact TTS-synced & remapped original subtitles into Main Studio!
      if (onRecapRendered) {
        onRecapRendered(result.renderedFile, result.syncedSegments, {
          remappedOriginalSegments: result.remappedOriginalSegments,
          subtitleModeUsed: result.subtitleModeUsed,
          burnedInSubtitles: result.burnedInSubtitles,
        });
      } else {
        onApplyToMainTimeline(
          mapRecapToSubtitleSegments(result.syncedSegments)
        );
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        setRenderProgressMsg(
          isMy
            ? 'Recap MP4 Render ထုတ်လုပ်မှုကို ရပ်တန့်လိုက်ပါသည်။'
            : 'Recap MP4 render cancelled.'
        );
      } else {
        setRenderErrorMsg(
          err?.message ||
            (isMy
              ? 'Recap MP4 Render ထုတ်လုပ်ရာတွင် အမှားအယွင်း ဖြစ်ပေါ်ခဲ့ပါသည်။'
              : 'Failed to render Burmese Movie Recap MP4.')
        );
      }
    } finally {
      setIsRenderingVideo(false);
      renderAbortRef.current = null;
    }
  };

  const handleStopRenderVideo = () => {
    if (renderAbortRef.current) {
      renderAbortRef.current.abort();
      renderAbortRef.current = null;
    }
  };

  const handleDownloadRenderedMp4 = () => {
    if (!renderedRecapFile) return;
    const url = URL.createObjectURL(renderedRecapFile);
    const a = document.createElement('a');
    a.href = url;
    a.download = renderedRecapFile.name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleUpdateSegment = (
    id: number,
    patch: Partial<Pick<RecapSegment, 'sourceStart' | 'sourceEnd' | 'text'>>
  ) => {
    setRecapSegments((prev) =>
      prev.map((seg) => (seg.id === id ? { ...seg, ...patch } : seg))
    );
  };

  const handleDeleteSegment = (id: number) => {
    setRecapSegments((prev) => prev.filter((seg) => seg.id !== id));
  };

  const handleAddSegment = () => {
    setRecapSegments((prev) => {
      const last = prev[prev.length - 1];
      const nextId = prev.reduce((max, s) => Math.max(max, s.id), 0) + 1;
      const start = last ? Number(last.sourceEnd.toFixed(1)) : 0;
      const end = Number((start + 8).toFixed(1));
      return [
        ...prev,
        {
          id: nextId,
          sourceStart: start,
          sourceEnd: end,
          text: 'အဲဒီနောက်မှာတော့ သူတို့နှစ်ယောက်လုံး အနောက်ဘက်တံခါးဆီ အမြန်ဆုံး ထွက်ပြေးသွားခဲ့ပါတယ်။',
        },
      ];
    });
  };

  const handleCopyFullScript = async () => {
    if (recapSegments.length === 0) return;
    const text = buildRecapPlainText(recapSegments);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedAll(true);
      setTimeout(() => setCopiedAll(false), 2000);
    } catch {
      // Fallback
    }
  };

  const handleDownloadRecapSrt = () => {
    if (recapSegments.length === 0) return;
    const srtContent = buildRecapSrt(recapSegments);
    const blob = new Blob([srtContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const baseName = selectedFile
      ? selectedFile.name.replace(/\.[^/.]+$/, '')
      : 'burmese_movie_recap';
    a.href = url;
    a.download = `${baseName}_V2_Recap.srt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleDownloadRecapTxt = () => {
    if (recapSegments.length === 0) return;
    const txtContent = buildRecapPlainText(recapSegments);
    const blob = new Blob([txtContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const baseName = selectedFile
      ? selectedFile.name.replace(/\.[^/.]+$/, '')
      : 'burmese_movie_recap';
    a.href = url;
    a.download = `${baseName}_V2_Recap_Script.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleApplyToTimeline = () => {
    if (recapSegments.length === 0) return;
    const mapped = mapRecapToSubtitleSegments(recapSegments);
    onApplyToMainTimeline(mapped);
    setAppliedToast(true);
    setTimeout(() => setAppliedToast(false), 2500);
  };

  return (
    <div className="space-y-3 text-slate-100 font-myanmar">
      {/* Studio Banner */}
      <div className="rounded-xl border border-amber-500/30 bg-gradient-to-br from-amber-500/15 via-slate-900/90 to-indigo-950/60 p-3 shadow-lg">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-amber-500/20 border border-amber-400/40 flex items-center justify-center text-amber-300 shrink-0">
              <Clapperboard className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-xs font-bold text-amber-200 flex items-center gap-1.5 flex-wrap">
                <span>
                  {isMy
                    ? 'AI မြန်မာ Movie Recap စတူဒီယို V2'
                    : 'AI Burmese Movie Recap Studio V2'}
                </span>
                <span className="px-1.5 py-0.5 text-[9px] font-semibold rounded bg-emerald-500/20 text-emerald-300 border border-emerald-400/30">
                  2-Pass Vision Cache · 7s–9s Beats
                </span>
              </h3>
              <p className="text-[11px] text-slate-300/90 mt-0.5 leading-relaxed">
                {isMy
                  ? 'Pass 1 Visual Scene Log + SRT Ground Truth ပေါင်းစပ်ပြီး ၂၄-၃၂ လုံးသာပါသော 7s–9s Atomic Beats နှင့် Dynamic Shot Recap MP4 ထုတ်ပေးပါသည်။'
                  : 'Two-Pass Vision Scene Log Cache + SRT Ground Truth fusion with strict 24–32 word atomic beats & anti-loop dynamic shot cutting.'}
              </p>
            </div>
          </div>
        </div>

        {/* Visual Analysis & Ground Truth Controls (Source & Cache Header sits in StudioHubPanel above) */}
        <div className="mt-2.5 pt-2.5 border-t border-slate-800/80 space-y-2 text-[11px]">
          {/* ================================================================
              UPGRADE 1: USER-SELECTABLE VISUAL ANALYSIS MODE SELECTOR
             ================================================================ */}
          <div className="rounded-lg bg-slate-950/80 border border-slate-800 p-2 space-y-2">
            <div className="flex items-center justify-between gap-1.5">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-amber-200">
                <Eye className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span>
                  {isMy
                    ? 'Visual Analysis Mode ရွေးချယ်ရန်:'
                    : 'Visual Analysis Mode:'}
                </span>
              </span>
              {hasVisionCacheReady && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/30 text-emerald-300 text-[9px] font-semibold">
                  <Zap className="w-2.5 h-2.5" />
                  <span>
                    {isMy
                      ? `Vision Cache အသင့် (${visionSceneLogs.length} ပိုင်း)`
                      : `Vision Cache Ready (${visionSceneLogs.length})`}
                  </span>
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              {/* Mode 1: 1-Pass Unified Master Vision + Cache */}
              <button
                type="button"
                disabled={!selectedFile}
                onClick={() => setVisualAnalysisMode('dense_storyboard')}
                className={`p-1.5 rounded-lg border text-left transition-all cursor-pointer ${
                  !selectedFile
                    ? 'opacity-40 cursor-not-allowed bg-slate-900 border-slate-800 text-slate-500'
                    : effectiveVisualMode === 'dense_storyboard'
                    ? 'bg-amber-500/20 border-amber-400 text-amber-100 shadow-sm'
                    : 'bg-slate-900/80 border-slate-800 text-slate-300 hover:border-slate-700'
                }`}
              >
                <div className="text-[10px] font-bold flex items-center justify-between gap-1">
                  <span>1-Pass Unified Vision</span>
                  <span className="text-[8px] px-1 py-0.2 rounded bg-amber-500/30 text-amber-200">
                    6-Panel
                  </span>
                </div>
                <div className="text-[9px] text-slate-400 mt-0.5 leading-tight">
                  {isMy
                    ? '1.5s/2.0s OCR + Scene Cache'
                    : '1.5s/2.0s OCR + Scene Cache'}
                </div>
              </button>

              {/* Mode 2: SRT Only */}
              <button
                type="button"
                onClick={() => setVisualAnalysisMode('srt_only')}
                className={`p-1.5 rounded-lg border text-left transition-all cursor-pointer ${
                  effectiveVisualMode === 'srt_only'
                    ? 'bg-emerald-500/20 border-emerald-400 text-emerald-100 shadow-sm'
                    : 'bg-slate-900/80 border-slate-800 text-slate-300 hover:border-slate-700'
                }`}
              >
                <div className="text-[10px] font-bold flex items-center justify-between gap-1">
                  <span>SRT Only</span>
                  <span className="text-[8px] px-1 py-0.2 rounded bg-emerald-500/30 text-emerald-200">
                    0-Vision
                  </span>
                </div>
                <div className="text-[9px] text-slate-400 mt-0.5 leading-tight">
                  {isMy
                    ? 'စာတန်းထိုး + OCR သီးသန့်'
                    : 'Workspace SRT + OCR'}
                </div>
              </button>
            </div>

            {/* Cached Vision Scene Log Status & Collapsible Viewer */}
            {hasVisionCacheReady && (
              <div className="rounded-lg bg-emerald-950/40 border border-emerald-500/30 p-2 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[10px] text-emerald-300 font-medium">
                    <Layers className="w-3 h-3 text-emerald-400 shrink-0" />
                    <span>
                      {isMy
                        ? `Pass 1 Visual Scene Log သိမ်းထားပြီး (${visionSceneLogs.length} ပိုင်း) — Script ပြန်ထုတ်လျှင် ဗီဒီယိုထပ်ဖတ်ရန် မလိုပါ!`
                        : `Pass 1 Visual Scene Log Cached (${visionSceneLogs.length} chunk(s)) — Instant Script Regeneration!`}
                    </span>
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => setShowVisionLogViewer((v) => !v)}
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-slate-900/90 hover:bg-slate-800 text-emerald-200 border border-emerald-500/30 text-[9px] cursor-pointer"
                    >
                      <span>{isMy ? 'Log ကြည့်ရန်' : 'View Log'}</span>
                      {showVisionLogViewer ? (
                        <ChevronUp className="w-2.5 h-2.5" />
                      ) : (
                        <ChevronDown className="w-2.5 h-2.5" />
                      )}
                    </button>
                    {!isGenerating && (
                      <button
                        type="button"
                        onClick={() => void runRecapGeneration(false, true)}
                        title={
                          isMy
                            ? 'ဗီဒီယိုပုံရိပ် အသစ်ပြန်ဖတ်ပြီး Vision Cache အသစ်လဲရန်'
                            : 'Force re-scan video frames and refresh Vision Cache'
                        }
                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-slate-900/90 hover:bg-amber-950 text-amber-300 border border-amber-500/30 text-[9px] cursor-pointer"
                      >
                        <RefreshCw className="w-2.5 h-2.5" />
                        <span>{isMy ? 'Re-Scan' : 'Re-Scan'}</span>
                      </button>
                    )}
                  </div>
                </div>

                {showVisionLogViewer && (
                  <div className="max-h-36 overflow-y-auto rounded bg-slate-950/90 border border-slate-800 p-2 space-y-1.5 text-[10px] text-slate-300 font-mono">
                    {visionSceneLogs.map((entry) => (
                      <div
                        key={entry.chunkIndex}
                        className="border-b border-slate-800/80 pb-1.5 last:border-b-0 last:pb-0"
                      >
                        <div className="text-amber-300 font-bold mb-0.5">
                          Chunk #{entry.chunkIndex + 1} (
                          {Math.floor(entry.chunkStart)}s–
                          {Math.floor(entry.chunkEnd)}s · {entry.mode}
                          {entry.frameIntervalSec
                            ? ` · ${entry.frameIntervalSec}s/frame`
                            : ''}
                          )
                        </div>
                        <div className="whitespace-pre-wrap text-slate-300 leading-relaxed">
                          {entry.sceneLogText}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Subtitle Ground Truth Toggle */}
          <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-950/70 rounded-lg px-2.5 py-1.5 border border-slate-800">
            <label className="inline-flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={useWorkspaceSubtitles}
                onChange={(e) => setUseWorkspaceSubtitles(e.target.checked)}
                className="rounded border-slate-700 bg-slate-900 text-amber-500 focus:ring-amber-500/40"
              />
              <span className="inline-flex items-center gap-1 text-slate-200">
                <Subtitles className="w-3.5 h-3.5 text-indigo-400" />
                <span>
                  {isMy
                    ? `SRT Ground Truth (${workspaceStats.audioCount} Audio + ${workspaceStats.ocrCount} OCR) ပေါင်းစပ်သုံးမည်`
                    : `Fuse SRT Ground Truth (${workspaceStats.audioCount} Audio + ${workspaceStats.ocrCount} OCR)`}
                </span>
              </span>
            </label>

            <button
              type="button"
              onClick={() => setShowCustomSrtInput((v) => !v)}
              className="text-[10px] text-amber-300 hover:text-amber-200 underline cursor-pointer"
            >
              {showCustomSrtInput
                ? isMy
                  ? 'SRT စာသားပိတ်ရန်'
                  : 'Hide custom SRT'
                : isMy
                ? '+ ပြင်ပ SRT ထည့်ရန်'
                : '+ Paste custom SRT'}
            </button>
          </div>

          {showCustomSrtInput && (
            <textarea
              value={customSrtText}
              onChange={(e) => setCustomSrtText(e.target.value)}
              rows={3}
              placeholder={
                isMy
                  ? 'ပြင်ပ .SRT စာသား ရှိပါက ဤနေရာတွင် Paste ထည့်နိုင်ပါသည် (Plot Ground Truth အဖြစ် သုံးပါမည်)...'
                  : 'Optional: Paste raw .SRT subtitle text here (used strictly as Plot Ground Truth)...'
              }
              className="w-full rounded-lg bg-slate-950 border border-slate-800 px-2.5 py-1.5 text-[11px] text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-amber-500/60"
            />
          )}
        </div>

        {/* 1-Click Generate / Regenerate (Instant Vision Cache) / Resume / Stop Buttons */}
        <div className="mt-3 space-y-2">
          {!isGenerating &&
            workspaceStats.hasMasterAudioCache &&
            (workspaceStats.hasMasterSceneLogCache || hasVisionCacheReady) && (
              <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-950/35 border border-emerald-500/30 text-[10px] text-emerald-300 font-myanmar">
                <Zap className="w-3 h-3 text-emerald-400 shrink-0" />
                <span className="truncate">
                  {isMy
                    ? 'Master Cache အသင့်ရှိသည် — STT နှင့် Vision ကိုကျော်ပြီး Gemini Writer ဖြင့် တိုက်ရိုက်ရေးသားမည်'
                    : 'Master Cache ready — skips STT & Vision, runs Gemini Writer directly'}
                </span>
              </div>
            )}
          {!isGenerating ? (
            <div className="flex flex-col gap-1.5">
              {canResumeRecap && completedChunksInfo && (
                <button
                  type="button"
                  onClick={() => void runRecapGeneration(true, false)}
                  className="w-full py-2.5 px-3 rounded-xl font-semibold text-xs flex items-center justify-center gap-2 bg-gradient-to-r from-emerald-500 to-teal-600 hover:from-emerald-400 hover:to-teal-500 text-slate-950 shadow-md shadow-emerald-500/20 cursor-pointer transition-all font-myanmar"
                >
                  <Play className="w-4 h-4 fill-current" />
                  <span>
                    {isMy
                      ? `ရောက်သည့်နေရာမှ ဆက်ထုတ်မည် (Chunk ${
                          completedChunksInfo.done + 1
                        }/${completedChunksInfo.total} မှ Resume)`
                      : `Resume Recap from Chunk ${
                          completedChunksInfo.done + 1
                        }/${completedChunksInfo.total}`}
                  </span>
                </button>
              )}

              {!canResumeRecap && hasPartialVisionResume && (
                <button
                  type="button"
                  onClick={() => void runRecapGeneration(false, false)}
                  className="w-full py-2.5 px-3 rounded-xl font-semibold text-xs flex items-center justify-center gap-2 bg-gradient-to-r from-emerald-500 to-teal-600 hover:from-emerald-400 hover:to-teal-500 text-slate-950 shadow-md shadow-emerald-500/20 cursor-pointer transition-all font-myanmar"
                >
                  <Play className="w-4 h-4 fill-current" />
                  <span>
                    {isMy
                      ? `ရပ်ထားရာမှ ဆက်ဖတ်မည် (Vision ${Math.round(
                          partialVisionScannedSec
                        )}s မှ Resume)`
                      : `Resume Vision Scan from ${Math.round(
                          partialVisionScannedSec
                        )}s`}
                  </span>
                </button>
              )}

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void runRecapGeneration(false, false)}
                  disabled={!canGenerateRecap}
                  className={`flex-1 py-2.5 px-3 rounded-xl font-semibold text-xs flex items-center justify-center gap-2 transition-all shadow-md cursor-pointer ${
                    canGenerateRecap
                      ? 'bg-gradient-to-r from-amber-500 to-orange-600 hover:from-amber-400 hover:to-orange-500 text-slate-950 shadow-amber-500/20'
                      : 'bg-slate-800 text-slate-500 cursor-not-allowed'
                  }`}
                >
                  <Sparkles className="w-4 h-4" />
                  <span>
                    {hasVisionCacheReady && recapSegments.length > 0
                      ? isMy
                        ? '⚡ Script အသစ်ပြန်ထုတ်မည် (Cached Vision အသင့်သုံး)'
                        : '⚡ Regenerate Script (Instant Vision Cache)'
                      : canResumeRecap
                      ? isMy
                        ? 'အစမှ အသစ်ပြန်ထုတ်မည်'
                        : 'Restart Recap from Chunk 1'
                      : isMy
                      ? '1-Click မြန်မာ Movie Recap Script ထုတ်မည်'
                      : '1-Click Generate Burmese Recap Script'}
                  </span>
                </button>

                {recapSegments.length > 0 && (
                  <button
                    type="button"
                    onClick={handleClearSavedRecap}
                    title={
                      isMy
                        ? 'သိမ်းထားသော Recap ရှင်းလင်းရန်'
                        : 'Clear saved recap'
                    }
                    className="py-2.5 px-2.5 rounded-xl bg-slate-800 hover:bg-rose-950/80 text-slate-400 hover:text-rose-300 border border-slate-700 transition-colors cursor-pointer"
                  >
                    <RotateCcw className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={handleStopGenerate}
              className="w-full py-2.5 px-3 rounded-xl font-semibold text-xs flex items-center justify-center gap-2 bg-rose-600 hover:bg-rose-500 text-white transition-all shadow-md cursor-pointer"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>
                {isMy
                  ? 'Recap ထုတ်လုပ်မှု ခေတ္တရပ်မည် (Pause)'
                  : 'Pause Recap Generation'}
              </span>
            </button>
          )}
        </div>

        {/* Live Progress Bar */}
        {(isGenerating || progressPct > 0) && (
          <div className="mt-2.5 bg-slate-950/80 border border-slate-800/90 rounded-lg p-2.5 space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="inline-flex items-center gap-1.5 text-amber-300 font-medium min-w-0">
                {isGenerating ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400 shrink-0" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                )}
                <span className="truncate">
                  {progressMsg || (isMy ? 'အသင့်ရှိပါသည်' : 'Ready')}
                </span>
              </span>
              <span className="text-[10px] font-mono text-slate-400 shrink-0">
                {progressPct}%
              </span>
            </div>
            <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-amber-500 to-emerald-400 transition-all duration-300"
                style={{ width: `${Math.min(100, Math.max(2, progressPct))}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[10px] text-slate-400">
              <span>
                {completedChunksInfo
                  ? isMy
                    ? `ပြီးစီးသော ၂-မိနစ် အပိုင်း: ${completedChunksInfo.done}/${completedChunksInfo.total} (Auto-Saved)`
                    : `Completed 2-min chunks: ${completedChunksInfo.done}/${completedChunksInfo.total} (Auto-Saved)`
                  : 'V2 Two-Pass Vision Cache Engine'}
              </span>
              {lastModelUsed && (
                <span className="text-emerald-300 font-mono">
                  {lastModelUsed}
                </span>
              )}
            </div>
          </div>
        )}

        {/* Error Alert */}
        {errorMsg && (
          <div className="mt-2.5 rounded-lg bg-rose-950/70 border border-rose-500/40 px-2.5 py-2 text-[11px] text-rose-200 space-y-2">
            <div className="flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span className="leading-relaxed">{errorMsg}</span>
            </div>
            {!isGenerating && canGenerateRecap && (
              <div className="flex items-center justify-end gap-1.5 pt-1 border-t border-rose-500/25">
                <button
                  type="button"
                  onClick={() =>
                    void runRecapGeneration(Boolean(canResumeRecap), false)
                  }
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-[10px] font-bold transition-colors cursor-pointer font-myanmar"
                >
                  <Play className="w-3 h-3 fill-current" />
                  <span>
                    {canResumeRecap && completedChunksInfo
                      ? isMy
                        ? `Chunk ${completedChunksInfo.done + 1}/${completedChunksInfo.total} မှ Resume`
                        : `Resume Chunk ${completedChunksInfo.done + 1}/${completedChunksInfo.total}`
                      : hasPartialVisionResume
                      ? isMy
                        ? `Vision ${Math.round(partialVisionScannedSec)}s မှ Resume`
                        : `Resume Vision (${Math.round(partialVisionScannedSec)}s)`
                      : isMy
                      ? 'ရပ်ထားရာမှ Resume ပြန်နှိပ်မည်'
                      : 'Resume / Retry'}
                  </span>
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* ====================================================================
          SLICE 2 V2: ENERGETIC EDGE-TTS VOICEOVER & DYNAMIC SHOT RENDER CARD
         ==================================================================== */}
      {recapSegments.length > 0 && (
        <div className="rounded-xl border border-indigo-500/35 bg-gradient-to-br from-indigo-950/70 via-slate-900/95 to-slate-950 p-3 shadow-lg space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-indigo-500/20 border border-indigo-400/40 flex items-center justify-center text-indigo-300 shrink-0">
                <Mic className="w-3.5 h-3.5" />
              </div>
              <div>
                <h4 className="text-xs font-bold text-indigo-200 flex items-center gap-1.5 flex-wrap">
                  <span>
                    {isMy
                      ? 'Edge-TTS အသံသွင်း & Dynamic Shot ဗီဒီယို Render'
                      : 'Edge-TTS Voiceover & Dynamic Shot Render'}
                  </span>
                  <span className="px-1.5 py-0.5 text-[9px] font-semibold rounded bg-amber-500/20 text-amber-300 border border-amber-400/30">
                    140ms Breath · +0.45s Pad · Anti-Loop
                  </span>
                </h4>
                <p className="text-[10px] text-slate-400">
                  {isMy
                    ? '5.5s အောက် ၁-ကွက်တည်း၊ 5.5s အထက် <=5.0s Dynamic Cuts + Anti-Loop Guard နှင့် နောက်ဆုံးစကားလုံး မပြတ်စေရန် +0.55s Video Pad ပါဝင်သည်။'
                    : '<=5.5s 1 continuous shot, >5.5s <=5.0s dynamic sub-clips with monotonic Anti-Loop guard & zero final-word cutoff.'}
                </p>
              </div>
            </div>
          </div>

          {/* 1. Voice Selector (Thiha vs Nilar) + Preview Voice Button */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-slate-300 font-medium">
                {isMy ? '၁။ အသံရွေးချယ်ရန် (Voice):' : '1. Narrator Voice:'}
              </span>
              <button
                type="button"
                onClick={() => void handlePreviewVoice()}
                disabled={isPreviewingVoice}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-200 border border-indigo-400/40 text-[10px] font-semibold transition-colors cursor-pointer"
              >
                {isPreviewingVoice ? (
                  <Loader2 className="w-3 h-3 animate-spin text-indigo-300" />
                ) : isPlayingPreview ? (
                  <Square className="w-2.5 h-2.5 fill-current text-amber-300" />
                ) : (
                  <Volume2 className="w-3 h-3 text-indigo-300" />
                )}
                <span>
                  {isPreviewingVoice
                    ? isMy
                      ? 'အသံထုတ်နေသည်...'
                      : 'Loading...'
                    : isPlayingPreview
                    ? isMy
                      ? 'အသံရပ်မည်'
                      : 'Stop Preview'
                    : isMy
                    ? 'အသံစမ်းနားထောင်ရန်'
                    : 'Preview Voice'}
                </span>
              </button>
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => setVoice('my-MM-ThihaNeural')}
                className={`py-1.5 px-2.5 rounded-lg border text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                  voice === 'my-MM-ThihaNeural'
                    ? 'bg-indigo-600/30 border-indigo-400 text-indigo-100 shadow-sm'
                    : 'bg-slate-950/70 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <span>🎙️</span>
                <span>
                  {isMy ? 'သီဟ (Thiha - Male)' : 'Thiha (Male)'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setVoice('my-MM-NilarNeural')}
                className={`py-1.5 px-2.5 rounded-lg border text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                  voice === 'my-MM-NilarNeural'
                    ? 'bg-indigo-600/30 border-indigo-400 text-indigo-100 shadow-sm'
                    : 'bg-slate-950/70 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <span>🎙️</span>
                <span>
                  {isMy ? 'နီလာ (Nilar - Female)' : 'Nilar (Female)'}
                </span>
              </button>
            </div>
          </div>

          {/* 2. Delivery Style (Energetic vs Natural) */}
          <div className="space-y-1">
            <span className="block text-[11px] text-slate-300 font-medium">
              {isMy
                ? '၂။ အသံဟန်ပန် (Delivery Style):'
                : '2. Voice Delivery Style:'}
            </span>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => setDeliveryStyle('energetic')}
                className={`py-1.5 px-2.5 rounded-lg border text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                  deliveryStyle === 'energetic'
                    ? 'bg-amber-500/25 border-amber-400 text-amber-200 shadow-sm'
                    : 'bg-slate-950/70 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <Zap className="w-3.5 h-3.5 text-amber-400" />
                <span>
                  {isMy
                    ? 'Energetic (တက်ကြွ · +5Hz EQ)'
                    : 'Energetic (Upbeat + EQ)'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setDeliveryStyle('natural')}
                className={`py-1.5 px-2.5 rounded-lg border text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                  deliveryStyle === 'natural'
                    ? 'bg-emerald-500/25 border-emerald-400 text-emerald-200 shadow-sm'
                    : 'bg-slate-950/70 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                <span>✨</span>
                <span>
                  {isMy ? 'Natural (ပုံမှန် သဘာဝအသံ)' : 'Natural (Standard)'}
                </span>
              </button>
            </div>
          </div>

          {/* 3. Speech Speed (1.1x – 1.5x) Slider + Quick Presets */}
          <div className="space-y-1.5 bg-slate-950/70 border border-slate-800/90 rounded-lg p-2">
            <div className="flex items-center justify-between text-[11px]">
              <span className="inline-flex items-center gap-1 text-slate-300 font-medium">
                <Gauge className="w-3.5 h-3.5 text-amber-400" />
                <span>
                  {isMy
                    ? '၃။ အသံအမြန်နှုန်း (Speech Speed):'
                    : '3. Speech Speed (1.1x–1.5x):'}
                </span>
              </span>
              <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/40 text-amber-300 font-mono text-[11px] font-bold">
                {speed.toFixed(2).replace(/0$/, '')}x (+
                {Math.round((speed - 1) * 100)}%)
              </span>
            </div>

            <input
              type="range"
              min="1.1"
              max="1.5"
              step="0.05"
              value={speed}
              onChange={(e) => setSpeed(Number(e.target.value))}
              className="w-full accent-amber-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
            />

            <div className="grid grid-cols-5 gap-1">
              {SPEED_PRESETS.map((preset) => {
                const isActive = Math.abs(speed - preset) < 0.01;
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setSpeed(preset)}
                    className={`py-1 rounded text-[10px] font-mono font-semibold border transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-amber-500 text-slate-950 border-amber-400'
                        : 'bg-slate-900 hover:bg-slate-800 text-slate-300 border-slate-800'
                    }`}
                  >
                    {preset.toFixed(1)}x
                  </button>
                );
              })}
            </div>
          </div>

          {/* 4. 1-Pass Subtitled Recap & Permanent Blur Options (Method A: Smart Timeline Auto-Remap) */}
          <div className="space-y-2 bg-slate-950/75 border border-indigo-500/35 rounded-lg p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-indigo-200">
                {isMy
                  ? '၄။ Recap Video စာတန်းထိုး & Blur (1-Pass):'
                  : '4. Recap Video Subtitles & Blur (1-Pass):'}
              </span>
              {translatedWorkspaceCount > 0 && (
                <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-[9px] font-mono text-emerald-300">
                  {translatedWorkspaceCount} Subtitles Ready
                </span>
              )}
            </div>

            <div className="grid grid-cols-3 gap-1">
              {(
                [
                  {
                    id: 'original_translated',
                    labelMy: 'မူရင်း ဘာသာပြန် + OCR',
                    labelEn: 'Original Sub + OCR',
                    disabled: workspaceSegments.length === 0,
                  },
                  {
                    id: 'recap_script',
                    labelMy: 'Recap Script စာတန်း',
                    labelEn: 'Recap Script',
                    disabled: false,
                  },
                  {
                    id: 'none',
                    labelMy: 'စာတန်းမထည့် (Clean)',
                    labelEn: 'No Burn-In Text',
                    disabled: false,
                  },
                ] as const
              ).map((opt) => {
                const isActive = recapRenderSubtitleMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={opt.disabled}
                    onClick={() => setRecapRenderSubtitleMode(opt.id)}
                    className={`py-1.5 px-1.5 rounded-lg text-[10px] font-semibold border transition-colors text-center leading-tight cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                      isActive
                        ? opt.id === 'original_translated'
                          ? 'bg-emerald-600/30 border-emerald-400/70 text-emerald-100 shadow-sm'
                          : 'bg-indigo-600/30 border-indigo-400/70 text-indigo-100 shadow-sm'
                        : 'bg-slate-900 hover:bg-slate-800 border-slate-800 text-slate-300'
                    }`}
                  >
                    {isMy ? opt.labelMy : opt.labelEn}
                  </button>
                );
              })}
            </div>

            <label className="flex items-center justify-between gap-2 pt-0.5 cursor-pointer select-none">
              <span className="text-[10px] text-slate-300 leading-snug">
                {isMy
                  ? 'အမြဲဖုံး Blur ထည့်မည် (မူရင်းတရုတ်စာ ဖုံးထားရန် — 1-Pass)'
                  : 'Apply Always-On Permanent Blur Mask (covers original hardsubs)'}
              </span>
              <input
                type="checkbox"
                checked={recapApplyPermanentBlur}
                onChange={(e) => setRecapApplyPermanentBlur(e.target.checked)}
                className="w-3.5 h-3.5 accent-emerald-500 rounded cursor-pointer shrink-0"
              />
            </label>

            <p className="text-[10px] text-slate-400 leading-relaxed">
              {recapRenderSubtitleMode === 'original_translated'
                ? isMy
                  ? '⚡ Recap အသံပြော + Jump-Cut ဗီဒီယိုပေါ်မှာ မူရင်းဇာတ်ကောင်တွေရဲ့ ဘာသာပြန်စာတန်း (+ Vision OCR) ကို အချိန်အတိအကျ Auto-Remap လုပ်ပြီး တစ်ဆင့်တည်း ကြည်လင်စွာ Render ထုတ်ပေးပါမည်။'
                  : '⚡ Auto-remaps translated original dialogue & Vision OCR captions onto the exact Recap jump-cut shots in a single FFmpeg pass (zero quality loss).'
                : recapRenderSubtitleMode === 'recap_script'
                ? isMy
                  ? 'Recap ဇာတ်ကြောင်းပြော စာတန်းကို တစ်ခါတည်း ကြည်လင်စွာ Burn-in ထုတ်ပေးပါမည်။'
                  : 'Burns the Burmese Recap narration script directly into the MP4 in a single pass.'
                : isMy
                  ? 'စာတန်းမကပ်ဘဲ Clean Recap MP4 ထုတ်ပေးပါမည် (ပြီးမှ Main Preview / Render MP4 တွင် စိတ်ကြိုက်စာတန်းထပ်ထည့်နိုင်သည်)။'
                  : 'Renders clean video without burned-in text (you can preview or burn subtitles later).'}
            </p>
          </div>

          {/* 4B. Custom Background Music (BGM) — Zero Original Video Audio */}
          <div className="space-y-2 bg-slate-950/75 border border-slate-800/90 rounded-lg p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-amber-200">
                <Music className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span>
                  {isMy
                    ? '၅။ နောက်ခံတေးဂီတ BGM ဖိုင်ထည့်ရန် (Optional):'
                    : '5. Custom Background Music (BGM · Optional):'}
                </span>
              </span>
              <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-[9px] font-mono text-slate-400">
                {isMy ? 'မူရင်းအသံ 0%' : 'Orig Audio 0%'}
              </span>
            </div>

            <input
              ref={bgmInputRef}
              type="file"
              accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg,.flac"
              onChange={(e) => {
                const f = e.target.files?.[0] || null;
                if (f) {
                  if (f.size > 25 * 1024 * 1024) {
                    setRenderErrorMsg(
                      isMy
                        ? 'BGM အသံဖိုင်သည် 25 MB ထက် မကြီးရပါ။'
                        : 'BGM audio file must be 25 MB or smaller.'
                    );
                    return;
                  }
                  setRenderErrorMsg(null);
                  setBgmFile(f);
                }
                e.target.value = '';
              }}
              className="hidden"
            />

            {!bgmFile ? (
              <button
                type="button"
                onClick={() => bgmInputRef.current?.click()}
                className="w-full py-1.5 px-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-dashed border-slate-700 hover:border-amber-400/60 text-[11px] text-slate-300 hover:text-amber-200 flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <Music className="w-3.5 h-3.5 text-amber-400" />
                <span>
                  {isMy
                    ? 'BGM ဖိုင်ရွေးမည် (.mp3 / .wav / .m4a · Max 25 MB)'
                    : 'Upload Custom BGM (.mp3 / .wav / .m4a · Max 25 MB)'}
                </span>
              </button>
            ) : (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 bg-amber-950/35 border border-amber-500/35 rounded-lg px-2 py-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Music className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                    <span
                      className="text-[11px] font-medium text-amber-100 truncate"
                      title={bgmFile.name}
                    >
                      {bgmFile.name}
                    </span>
                    <span className="text-[9px] font-mono text-amber-300/80 shrink-0">
                      ({(bgmFile.size / (1024 * 1024)).toFixed(1)} MB)
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setBgmFile(null)}
                    title={isMy ? 'BGM ဖယ်ရှားရန်' : 'Remove BGM'}
                    className="p-0.5 rounded hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 transition-colors cursor-pointer shrink-0"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px] text-slate-300">
                    <span>
                      {isMy
                        ? 'BGM အသံအတိုးအကျယ် (Fade In/Out အလိုအလျောက်ပါဝင်သည်):'
                        : 'BGM Volume (auto loops with smooth Fade In/Out):'}
                    </span>
                    <span className="font-mono font-bold text-amber-300">
                      {Math.round(bgmVolume * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min="0.03"
                    max="0.40"
                    step="0.01"
                    value={bgmVolume}
                    onChange={(e) => setBgmVolume(Number(e.target.value))}
                    className="w-full accent-amber-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
                  />
                </div>
              </div>
            )}

            <p className="text-[10px] text-slate-400 leading-relaxed">
              {isMy
                ? 'မူရင်းဗီဒီယို၏ နောက်ခံအသံကို လုံးဝဖြုတ်ချထားပြီး၊ သင်ရွေးချယ်သော BGM ဖိုင်ကိုသာ TTS အသံအောက်တွင် ညင်သာစွာ Loop + Fade In/Out ဖြင့် ရောထည့်ပေးပါမည်။'
                : 'Original video audio is 100% muted. Only your uploaded BGM loops gently under the Burmese TTS voice with smooth fades.'}
            </p>
          </div>

          {/* 4C. Channel Branding & 9:16 Template (1-Pass) */}
          <div className="rounded-lg bg-slate-950/75 border border-slate-800/90 overflow-hidden">
            <button
              type="button"
              onClick={() => setShowBrandingPanel((v) => !v)}
              className="w-full px-2.5 py-2 flex items-center justify-between gap-2 text-left hover:bg-slate-900/70 transition-colors cursor-pointer"
            >
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-sky-200 min-w-0">
                <ImageIcon className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                <span className="truncate">
                  {isMy
                    ? '၆။ Channel Logo / Watermark & 9:16 Template (1-Pass)'
                    : '6. Channel Branding & 9:16 Template (1-Pass)'}
                </span>
              </span>
              <span className="inline-flex items-center gap-1.5 shrink-0">
                {logoFile ||
                channelHandle.trim() ||
                aspectTemplate === 'tiktok_9_16' ||
                topTitleText.trim() ? (
                  <span className="px-1.5 py-0.5 rounded bg-sky-500/20 border border-sky-400/40 text-[9px] font-mono text-sky-200">
                    {[logoFile ? 'Logo ✓' : null, channelHandle.trim() ? '@Name ✓' : null]
                      .filter(Boolean)
                      .join(' · ') || 'Active'}
                  </span>
                ) : (
                  <span className="px-1.5 py-0.5 rounded bg-slate-800/80 border border-slate-700 text-[9px] text-slate-300 font-myanmar">
                    {isMy ? 'Logo / Channel Name' : 'Logo & Channel'}
                  </span>
                )}
                {showBrandingPanel ? (
                  <ChevronUp className="w-3.5 h-3.5 text-slate-400" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
                )}
              </span>
            </button>

            {showBrandingPanel && (
              <div className="px-2.5 pb-2.5 pt-1 border-t border-slate-800/80 space-y-2.5">
                {/* Aspect Template Switcher */}
                <div className="space-y-1">
                  <span className="block text-[10px] font-medium text-slate-300">
                    {isMy ? 'ဗီဒီယို Template အချိုး:' : 'Output Frame Template:'}
                  </span>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => setAspectTemplate('original')}
                      className={`py-1.5 px-2 rounded-lg border text-[10px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                        aspectTemplate === 'original'
                          ? 'bg-sky-600/30 border-sky-400/70 text-sky-100'
                          : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Monitor className="w-3 h-3" />
                      <span>
                        {isMy ? 'မူရင်းအချိုး (16:9)' : 'Original (16:9)'}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setAspectTemplate('tiktok_9_16')}
                      className={`py-1.5 px-2 rounded-lg border text-[10px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                        aspectTemplate === 'tiktok_9_16'
                          ? 'bg-sky-600/30 border-sky-400/70 text-sky-100'
                          : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <Smartphone className="w-3 h-3" />
                      <span>
                        {isMy ? 'TikTok / Reels (9:16)' : 'TikTok / Reels (9:16)'}
                      </span>
                    </button>
                  </div>
                </div>

                {/* Top Headline & Bottom Tag (Ideal for 9:16 vertical bars, Top Title also works on 16:9) */}
                <div className="space-y-1.5">
                  <input
                    type="text"
                    maxLength={80}
                    value={topTitleText}
                    onChange={(e) => setTopTitleText(e.target.value)}
                    placeholder={
                      isMy
                        ? 'အပေါ်ခေါင်းစဉ် (ဥပမာ - အပိုင်း ၁ · ဇာတ်သိမ်းပိုင်း Recap)'
                        : 'Top Headline (e.g. Episode 1 Recap)'
                    }
                    className="w-full rounded-lg bg-slate-900 border border-slate-800 focus:border-sky-500/60 px-2.5 py-1.5 text-[11px] text-slate-100 placeholder:text-slate-500 focus:outline-none"
                  />
                  {aspectTemplate === 'tiktok_9_16' && (
                    <input
                      type="text"
                      maxLength={80}
                      value={bottomTagText}
                      onChange={(e) => setBottomTagText(e.target.value)}
                      placeholder={
                        isMy
                          ? 'အောက်ခြေစာတန်း (ဥပမာ - Follow & Subscribe လုပ်ထားပေးပါ)'
                          : 'Bottom Bar Tag (e.g. Follow for Part 2!)'
                      }
                      className="w-full rounded-lg bg-slate-900 border border-slate-800 focus:border-sky-500/60 px-2.5 py-1.5 text-[11px] text-slate-100 placeholder:text-slate-500 focus:outline-none"
                    />
                  )}
                </div>

                {/* Channel Logo Image Upload + Text Watermark */}
                <input
                  ref={logoInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={(e) => {
                    const f = e.target.files?.[0] || null;
                    if (f) {
                      if (f.size > 5 * 1024 * 1024) {
                        setRenderErrorMsg(
                          isMy
                            ? 'Logo ပုံဖိုင်သည် 5 MB ထက် မကြီးရပါ။'
                            : 'Logo image must be 5 MB or smaller.'
                        );
                        return;
                      }
                      setRenderErrorMsg(null);
                      setLogoFile(f);
                    }
                    e.target.value = '';
                  }}
                  className="hidden"
                />

                <div className="space-y-1.5">
                  {!logoFile ? (
                    <button
                      type="button"
                      onClick={() => logoInputRef.current?.click()}
                      className="w-full py-1.5 px-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-dashed border-slate-700 hover:border-sky-400/60 text-[10px] text-slate-300 hover:text-sky-200 flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <ImageIcon className="w-3.5 h-3.5 text-sky-400" />
                      <span>
                        {isMy
                          ? 'Channel Logo ပုံထည့်မည် (PNG / WebP / JPG)'
                          : 'Upload Channel Logo (PNG / WebP / JPG)'}
                      </span>
                    </button>
                  ) : (
                    <div className="flex items-center justify-between gap-2 bg-sky-950/35 border border-sky-500/35 rounded-lg px-2 py-1.5">
                      <div className="flex items-center gap-2 min-w-0">
                        {logoPreviewUrl && (
                          <img
                            src={logoPreviewUrl}
                            alt="Logo preview"
                            className="w-6 h-6 rounded object-contain bg-slate-900 border border-slate-700 shrink-0"
                          />
                        )}
                        <span
                          className="text-[11px] font-medium text-sky-100 truncate"
                          title={logoFile.name}
                        >
                          {logoFile.name}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setLogoFile(null)}
                        title={isMy ? 'Logo ဖယ်ရှားရန်' : 'Remove Logo'}
                        className="p-0.5 rounded hover:bg-rose-500/20 text-slate-400 hover:text-rose-300 cursor-pointer shrink-0"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}

                  <input
                    type="text"
                    maxLength={50}
                    value={channelHandle}
                    onChange={(e) => setChannelHandle(e.target.value)}
                    placeholder={
                      isMy
                        ? 'Watermark စာသား (ဥပမာ - @MyMovieRecap)'
                        : 'Text Watermark (e.g. @MyMovieRecap)'
                    }
                    className="w-full rounded-lg bg-slate-900 border border-slate-800 focus:border-sky-500/60 px-2.5 py-1.5 text-[11px] text-slate-100 placeholder:text-slate-500 focus:outline-none"
                  />
                </div>

                {/* Position + Size + Opacity (shown when Logo or Channel Handle is active) */}
                {(logoFile || channelHandle.trim()) && (
                  <div className="space-y-2 pt-0.5">
                    <div className="grid grid-cols-4 gap-1">
                      {(
                        [
                          { id: 'top-left', label: '↖ TL' },
                          { id: 'top-right', label: '↗ TR' },
                          { id: 'bottom-left', label: '↙ BL' },
                          { id: 'bottom-right', label: '↘ BR' },
                        ] as const
                      ).map((pos) => (
                        <button
                          key={pos.id}
                          type="button"
                          onClick={() => setLogoPosition(pos.id)}
                          className={`py-1 rounded text-[10px] font-mono font-semibold border transition-colors cursor-pointer ${
                            logoPosition === pos.id
                              ? 'bg-sky-500/30 border-sky-400 text-sky-100'
                              : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {pos.label}
                        </button>
                      ))}
                    </div>

                    {logoFile && (
                      <div className="grid grid-cols-2 gap-2 text-[10px] text-slate-300">
                        <label className="space-y-0.5">
                          <div className="flex justify-between">
                            <span>{isMy ? 'Logo အရွယ်:' : 'Size:'}</span>
                            <span className="font-mono text-sky-300">
                              {logoScalePct}%
                            </span>
                          </div>
                          <input
                            type="range"
                            min="6"
                            max="22"
                            step="1"
                            value={logoScalePct}
                            onChange={(e) =>
                              setLogoScalePct(Number(e.target.value))
                            }
                            className="w-full accent-sky-500 cursor-pointer h-1 bg-slate-800 rounded"
                          />
                        </label>
                        <label className="space-y-0.5">
                          <div className="flex justify-between">
                            <span>{isMy ? 'အကြည်နှုန်း:' : 'Opacity:'}</span>
                            <span className="font-mono text-sky-300">
                              {Math.round(logoOpacity * 100)}%
                            </span>
                          </div>
                          <input
                            type="range"
                            min="0.25"
                            max="1"
                            step="0.05"
                            value={logoOpacity}
                            onChange={(e) =>
                              setLogoOpacity(Number(e.target.value))
                            }
                            className="w-full accent-sky-500 cursor-pointer h-1 bg-slate-800 rounded"
                          />
                        </label>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 7. Render Recap MP4 CTA Button */}
          {!isRenderingVideo ? (
            <button
              type="button"
              onClick={() => void handleRenderRecapVideo()}
              disabled={!selectedFile}
              className={`w-full py-2.5 px-3 rounded-xl font-semibold text-xs flex items-center justify-center gap-2 transition-all shadow-md cursor-pointer ${
                selectedFile
                  ? 'bg-gradient-to-r from-indigo-500 via-purple-600 to-amber-500 hover:from-indigo-400 hover:via-purple-500 hover:to-amber-400 text-white shadow-indigo-500/25'
                  : 'bg-slate-800 text-slate-500 cursor-not-allowed'
              }`}
            >
              <Scissors className="w-4 h-4" />
              <span>
                {selectedFile
                  ? isMy
                    ? recapRenderSubtitleMode === 'original_translated'
                      ? `Subtitled Recap MP4 ထုတ်မည် (1-Pass · ${speed
                          .toFixed(2)
                          .replace(/0$/, '')}x)`
                      : `Edge-TTS + Jump-Cut Recap MP4 ထုတ်မည် (${speed
                          .toFixed(2)
                          .replace(/0$/, '')}x)`
                    : recapRenderSubtitleMode === 'original_translated'
                    ? `Render Subtitled Recap MP4 (1-Pass · ${speed
                        .toFixed(2)
                        .replace(/0$/, '')}x)`
                    : `Render Edge-TTS + Jump-Cut Recap MP4 (${speed
                        .toFixed(2)
                        .replace(/0$/, '')}x)`
                  : isMy
                  ? 'Recap MP4 ထုတ်ရန် ဗီဒီယိုဖိုင် အရင်ရွေးပေးပါ'
                  : 'Load a Source Video File to Render Recap MP4'}
              </span>
            </button>
          ) : (
            <button
              type="button"
              onClick={handleStopRenderVideo}
              className="w-full py-2.5 px-3 rounded-xl font-semibold text-xs flex items-center justify-center gap-2 bg-rose-600 hover:bg-rose-500 text-white transition-all shadow-md cursor-pointer"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>
                {isMy
                  ? 'Recap MP4 Render ရပ်တန့်မည်'
                  : 'Cancel Recap Video Render'}
              </span>
            </button>
          )}

          {/* Live NDJSON Render Progress Bar */}
          {(isRenderingVideo || renderProgressPct > 0) && (
            <div className="bg-slate-950/85 border border-indigo-500/30 rounded-lg p-2.5 space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="inline-flex items-center gap-1.5 text-indigo-200 font-medium min-w-0">
                  {isRenderingVideo ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-400 shrink-0" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  )}
                  <span className="truncate">{renderProgressMsg}</span>
                </span>
                <span className="text-[10px] font-mono text-indigo-300 shrink-0">
                  {renderProgressPct}%
                </span>
              </div>
              <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-indigo-500 via-purple-500 to-emerald-400 transition-all duration-300"
                  style={{
                    width: `${Math.min(100, Math.max(2, renderProgressPct))}%`,
                  }}
                />
              </div>
            </div>
          )}

          {/* Rendered Recap MP4 Success Bar + Download CTA + Quick Return to Original Preview */}
          {renderedRecapFile && !isRenderingVideo && (
            <div className="rounded-lg bg-emerald-950/75 border border-emerald-500/40 p-2.5 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="text-[11px] text-emerald-200 leading-relaxed">
                  <div className="font-bold flex items-center gap-1.5 text-emerald-300">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      {isMy
                        ? `Recap MP4 (${renderedTotalDurationSec.toFixed(1)}s) အသင့်ဖြစ်ပါပြီ!`
                        : `Recap MP4 (${renderedTotalDurationSec.toFixed(1)}s) Ready!`}
                    </span>
                  </div>
                  <p className="text-[10px] text-emerald-100/80 mt-0.5">
                    {isMy
                      ? 'ညာဘက် Main Preview Player ထဲသို့ ထည့်သွင်းပေးထားပါသည် (မူရင်း Subtitle ဗီဒီယိုကို အချိန်မရွေး ပြန်ကြည့်နိုင်ပါသည်)။'
                      : 'Loaded into the Main Preview Player (Original Subtitle Video remains safely preserved).'}
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handleDownloadRenderedMp4}
                className="w-full py-2 px-3 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs flex items-center justify-center gap-1.5 shadow-sm transition-colors cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>
                  {isMy
                    ? `Recap MP4 ဒေါင်းလုဒ်ဆွဲမည် (${(
                        renderedRecapFile.size /
                        (1024 * 1024)
                      ).toFixed(1)} MB)`
                    : `Download Recap MP4 (${(
                        renderedRecapFile.size /
                        (1024 * 1024)
                      ).toFixed(1)} MB)`}
                </span>
              </button>

              {previewSourceMode === 'recap' && onSwitchToOriginalPreview && (
                <button
                  type="button"
                  onClick={onSwitchToOriginalPreview}
                  className="w-full py-1.5 px-3 rounded-lg bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-100 border border-indigo-400/50 font-semibold text-[11px] flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                >
                  <ArrowRightLeft className="w-3.5 h-3.5 text-indigo-300" />
                  <span>
                    {isMy
                      ? '↩ မူရင်း Subtitle Video Preview သို့ ပြန်ကြည့်မည်'
                      : '↩ Switch Back to Original Subtitle Preview'}
                  </span>
                </button>
              )}
            </div>
          )}

          {/* Render Error Alert */}
          {renderErrorMsg && (
            <div className="rounded-lg bg-rose-950/70 border border-rose-500/40 px-2.5 py-2 text-[11px] text-rose-200 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span className="leading-relaxed">{renderErrorMsg}</span>
            </div>
          )}
        </div>
      )}

      {/* Action Toolbar when Recap Segments exist */}
      {recapSegments.length > 0 && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/90 p-2.5 space-y-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-xs font-semibold text-slate-200">
                {isMy
                  ? `Recap အပိုဒ်ရေ (${recapSegments.length} ပိုဒ်)`
                  : `Atomic Beats (${recapSegments.length})`}
              </span>
              <span className="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800 text-[10px] font-mono text-amber-300">
                {scriptWordStats.totalWords} words (~
                {scriptWordStats.avgWordsPerBeat} w/beat)
              </span>
            </div>
            <button
              type="button"
              onClick={handleAddSegment}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-300 text-[11px] font-medium transition-colors cursor-pointer"
            >
              <Plus className="w-3 h-3" />
              <span>{isMy ? 'အပိုဒ်သစ်ထည့်' : 'Add Beat'}</span>
            </button>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={handleApplyToTimeline}
              className="col-span-2 py-1.5 px-2.5 rounded-lg bg-indigo-600/90 hover:bg-indigo-500 text-white text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
            >
              {appliedToast ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-300" />
                  <span>
                    {isMy
                      ? 'Recap Preview သို့ ပို့ပြီးပါပြီ (မူရင်း Subtitle မပျက်စီးဘဲ သိမ်းထားသည်)!'
                      : 'Sent to Recap Preview (Original subtitles preserved)!'}
                  </span>
                </>
              ) : (
                <>
                  <ArrowRightLeft className="w-3.5 h-3.5" />
                  <span>
                    {isMy
                      ? 'Main Timeline & Video Preview သို့ ပို့မည်'
                      : 'Send to Subtitle Editor Timeline'}
                  </span>
                </>
              )}
            </button>

            {previewSourceMode === 'recap' && onSwitchToOriginalPreview && (
              <button
                type="button"
                onClick={onSwitchToOriginalPreview}
                className="col-span-2 py-1.5 px-2.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/35 text-amber-200 border border-amber-400/50 text-[11px] font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <ArrowRightLeft className="w-3.5 h-3.5 text-amber-300" />
                <span>
                  {isMy
                    ? '↩ မူရင်း Subtitle Video Preview သို့ ပြန်သွားမည်'
                    : '↩ Return to Original Subtitle Preview'}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={handleDownloadRecapSrt}
              className="py-1.5 px-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-emerald-300 border border-slate-700 text-[11px] font-medium flex items-center justify-center gap-1 transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{isMy ? 'Recap .SRT ဒေါင်းမည်' : 'Export .SRT'}</span>
            </button>

            <button
              type="button"
              onClick={handleDownloadRecapTxt}
              className="py-1.5 px-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-300 border border-slate-700 text-[11px] font-medium flex items-center justify-center gap-1 transition-colors cursor-pointer"
            >
              <FileText className="w-3.5 h-3.5" />
              <span>{isMy ? 'Script .TXT ဒေါင်းမည်' : 'Export .TXT'}</span>
            </button>

            <button
              type="button"
              onClick={handleCopyFullScript}
              className="col-span-2 py-1.5 px-2 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-200 border border-slate-700/80 text-[11px] font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
            >
              {copiedAll ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                  <span className="text-emerald-300">
                    {isMy
                      ? 'Script အားလုံး Copy ကူးပြီးပါပြီ'
                      : 'Copied Full Recap Script!'}
                  </span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 text-slate-400" />
                  <span>
                    {isMy
                      ? 'Recap Script အားလုံး Copy ကူးမည်'
                      : 'Copy All Narration Text'}
                  </span>
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {/* Editable Recap Script Cards */}
      {recapSegments.length > 0 ? (
        <div className="space-y-2 max-h-[460px] overflow-y-auto pr-1">
          {recapSegments.map((seg, index) => {
            const durationSec = Math.max(
              0.5,
              Number((seg.sourceEnd - seg.sourceStart).toFixed(1))
            );
            const hasTtsSync =
              typeof seg.ttsStart === 'number' &&
              typeof seg.ttsEnd === 'number';
            return (
              <div
                key={seg.id}
                className="rounded-xl border border-slate-800 bg-slate-900/80 hover:border-amber-500/40 p-2.5 space-y-2 transition-colors"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/30 text-amber-300 text-[10px] font-bold">
                      #{index + 1}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        onSeekVideo?.(
                          hasTtsSync && renderedRecapFile
                            ? seg.ttsStart!
                            : seg.sourceStart
                        )
                      }
                      title={
                        isMy
                          ? 'ဤအခန်းသို့ ဗီဒီယိုကျော်ကြည့်ရန်'
                          : 'Seek video to this scene'
                      }
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-950 hover:bg-indigo-950/80 text-indigo-300 border border-slate-800 text-[10px] font-mono cursor-pointer transition-colors"
                    >
                      <Play className="w-2.5 h-2.5 fill-current" />
                      <span>
                        {formatTimeDisplay(seg.sourceStart)} –{' '}
                        {formatTimeDisplay(seg.sourceEnd)}
                      </span>
                    </button>
                    <span className="inline-flex items-center gap-0.5 text-[10px] text-slate-400 font-mono">
                      <Clock className="w-2.5 h-2.5" />
                      {durationSec}s
                    </span>
                    {hasTtsSync && (
                      <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[9px] font-mono">
                        TTS: {seg.ttsStart!.toFixed(1)}s–{seg.ttsEnd!.toFixed(1)}s
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => handleDeleteSegment(seg.id)}
                    title={isMy ? 'ဤအပိုဒ်ကို ဖျက်ရန်' : 'Delete segment'}
                    className="p-1 rounded hover:bg-rose-500/20 text-slate-500 hover:text-rose-300 transition-colors cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* Editable Start / End Seconds */}
                <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                  <label className="flex items-center justify-between bg-slate-950/80 border border-slate-800/90 rounded px-2 py-1 text-slate-400">
                    <span>{isMy ? 'စချိန် (sec):' : 'Start (s):'}</span>
                    <input
                      type="number"
                      step="0.5"
                      min="0"
                      value={seg.sourceStart}
                      onChange={(e) =>
                        handleUpdateSegment(seg.id, {
                          sourceStart: Math.max(0, Number(e.target.value) || 0),
                        })
                      }
                      className="w-16 text-right bg-transparent text-slate-200 font-mono focus:outline-none"
                    />
                  </label>
                  <label className="flex items-center justify-between bg-slate-950/80 border border-slate-800/90 rounded px-2 py-1 text-slate-400">
                    <span>{isMy ? 'ဆုံးချိန် (sec):' : 'End (s):'}</span>
                    <input
                      type="number"
                      step="0.5"
                      min="0"
                      value={seg.sourceEnd}
                      onChange={(e) =>
                        handleUpdateSegment(seg.id, {
                          sourceEnd: Math.max(
                            seg.sourceStart + 0.5,
                            Number(e.target.value) || seg.sourceStart + 1
                          ),
                        })
                      }
                      className="w-16 text-right bg-transparent text-slate-200 font-mono focus:outline-none"
                    />
                  </label>
                </div>

                {/* Editable Burmese Narration Textarea */}
                <textarea
                  value={seg.text}
                  onChange={(e) =>
                    handleUpdateSegment(seg.id, { text: e.target.value })
                  }
                  rows={3}
                  className="w-full rounded-lg bg-slate-950/90 border border-slate-800 focus:border-amber-500/60 px-2.5 py-1.5 text-xs text-slate-100 leading-relaxed focus:outline-none"
                />
              </div>
            );
          })}
        </div>
      ) : (
        !isGenerating && (
          <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/40 p-4 text-center space-y-1.5">
            <Clapperboard className="w-6 h-6 text-amber-400/70 mx-auto" />
            <p className="text-xs font-semibold text-slate-300">
              {isMy
                ? 'Movie Recap Script မထုတ်ရသေးပါ'
                : 'No Movie Recap Script Generated Yet'}
            </p>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              {isMy
                ? 'အပေါ်မှ "1-Click မြန်မာ Movie Recap Script ထုတ်မည်" ခလုတ်ကို နှိပ်လိုက်ပါက ထုတ်ပြီးသား Audio SRT + Vision OCR အချက်အလက်များကို တိုက်ရိုက်သုံးပြီး အပြောစကား သီးသန့်ဖြင့် ဇာတ်လမ်းပြန်ပြောပြသော Script ရေးပေးပါမည်။'
                : 'Click the 1-Click button above to reuse your extracted Audio SRT + Vision OCR captions and generate a natural spoken Burmese Movie Recap script.'}
            </p>
          </div>
        )
      )}
    </div>
  );
};
