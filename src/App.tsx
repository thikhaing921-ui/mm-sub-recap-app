/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Clapperboard, Download, KeyRound } from 'lucide-react';
import {
  getVideoFingerprint,
  OverlayDisplayMode,
  SrtStylingConfig,
  SubtitleSegment,
} from './types/subtitle';
import { UI_TEXT } from './utils/i18n';
import { getTotalConfiguredApiKeys } from './utils/translationStyle';
import {
  buildSrtContent,
  detectTranscriptSourceLanguage,
  downloadSrtFile,
  hasMyanmarExportText,
  expandSegmentsForPagedDisplay,
  filterOutDemoSegments,
  mergeSegmentWithNext,
  splitSingleSegmentInTwo,
} from './utils/srt';
import {
  applySrtStylingToText,
  buildStyledAssContent,
  downloadAssFile,
  stripSrtFormattingTags,
} from './utils/srtStyling';
import { ApiKeysModal, ApiKeysModalTab } from './components/ApiKeysModal';
import { ExportModal, ExportModalTab } from './components/ExportModal';
import { LiveHardsubRenderStatus } from './components/editor/HardsubRenderPanel';
import { GlossaryDrawer } from './components/GlossaryDrawer';
import { MovieRecapPanel } from './components/recap/MovieRecapPanel';
import {
  clearCachedVisionSceneLogs,
  mapRecapToSubtitleSegments,
} from './services/recapService';
import { segmentsToVisualOcrCaptions } from './services/visionOcrService';
import { mergeAudioAndVisualDialogue } from './utils/dialogueMergeEngine';
import { PipelinePanel } from './components/PipelinePanel';
import { StudioHubPanel, StudioSubMode } from './components/StudioHubPanel';
import {
  LeftSlideTab,
  StyleSubTab,
  SubtitleEditor,
  SubtitleEditorActions,
} from './components/SubtitleEditor';
import { SubtitleChatbot } from './components/SubtitleChatbot';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallButton';
import { ProjectSwitcher } from './components/ProjectSwitcher';
import { useWorkspacePersistence } from './hooks/useWorkspacePersistence';
import { useSubtitlePipeline } from './hooks/useSubtitlePipeline';
import {
  DEFAULT_EPISODE_RENDER_PRESET,
  useEpisodeOrchestrator,
} from './hooks/useEpisodeOrchestrator';
import { EpisodePartManager } from './components/episode/EpisodePartManager';
import type { EpisodeRenderPreset } from './types/episode';
import { AUTO_PART_MODE_THRESHOLD_SEC } from './utils/episodeOverlapEngine';
import { probeBrowserMediaDurationFast } from './services/mp4SectionSlicer';
import { inspectRemoteVideoUrl } from './services/urlMediaService';

export default function App() {
  const {
    settings,
    setSettings,
    seriesProfiles,
    activeProfileId,
    activeProfile,
    activeGlossaryEntries,
    isExtractingGlossary,
    selectedFile,
    setSelectedFile,
    renderedRecapFile,
    recapSyncedSegments,
    setRecapSyncedSegments,
    recapRemappedOriginalSegments,
    setRecapRemappedOriginalSegments,
    recapBurnedInSubtitles,
    setRecapBurnedInSubtitles,
    previewSourceMode,
    setPreviewSourceMode,
    handleResetRecapOutputs,
    handleSaveRenderedRecapOutput,
    masterAnalysisCache,
    setMasterAnalysisCache,
    handleUpdateMasterCache,
    cachedAudioChunks,
    setCachedAudioChunks,
    baseFileName,
    setBaseFileName,
    segments,
    setSegments,
    checkpoint,
    setCheckpoint,
    progress,
    setProgress,
    logs,
    setLogs,
    appendLog,
    srtStylingConfig,
    handleChangeSrtStylingConfig,
    overlayStyle,
    setOverlayStyle,
    handleRecordTimingOffset,
    platformLayout,
    handleChangePlatformLayout,
    activeProjectId,
    activeProjectName,
    savedProjects,
    autoSaveStatus,
    handleCreateNewProject,
    handleSwitchProject,
    handleRenameActiveProject,
    handleDeleteSavedProject,
    handleExportMmproj,
    handleImportMmproj,
    handleSelectProfile,
    handleCreateProfile,
    handleRenameProfile,
    handleDeleteProfile,
    handleUpdateGlossaryEntries,
    handleImportProfileJson,
    handleAutoExtractGlossary,
    handleAutoExtractAndMergeGlossaryForSegments,
    handleSaveBatchEpisodeSnapshot,
    handleSaveSettings,
    handleClearKeys,
    handleClearSavedSession,
    promoKit,
    isGeneratingPromoKit,
    canGeneratePromoKit,
    handleGeneratePromoKit,
    sourceMetadata,
    masterPromoLock,
    applySourceMetadataFromInspect,
    updateSourceMetadata,
    updateMasterPromoLock,
    resetPromoStateForNewSource,
  } = useWorkspacePersistence();

  const {
    isProcessing,
    episodeSourceLang,
    translatedSegmentsCount,
    hasUntranslatedSegments,
    canResume,
    resumeSummaryText,
    handleSelectMediaFile,
    handleAttachPreviewMediaFile,
    handleImportSrtFile,
    handleFetchFromUrl,
    handlePausePipeline,
    handleStartFullPipeline,
    handleResumePipeline,
    handleRunGeminiOnly,
    handleUpdateSegment,
    handleDeleteSegment,
    handleAddSegment,
    handleShiftAllTimestamps,
    handleAutoSplitLongSegments,
    handleSplitSingleSegment,
    handleMergeSegmentWithNext,
    handleFindAndReplaceAll,
    undoCount,
    handleUndoSegments,
    handleRetranslateLine,
    handleEnsureEnglishTranslations,
    handleSelectMyanmarStyle,
    handleConvertAllLinesStyle,
    handleRunVisionOcrOnly,
    autoBlurResult,
    isDetectingAutoBlur,
    handleRunAutoBlurDetection,
    batchQueue,
    isBatchRunning,
    handleEnqueueBatchFiles,
    handleRemoveBatchQueueItem,
    handleClearCompletedBatchItems,
    handleDownloadPerfectMyanmarSrt,
    handleDownloadSlangMyanmarSrt,
    handleDownloadEnglishSrt,
    handleDownloadBilingualSrt,
    handleDownloadCustomStyledSrt,
    handleDownloadCustomStyledAss,
    handleCopyCustomStyledSrt,
    handleApplyStylingToEditorLines,
    handleStripTagsFromEditorLines,
    handlePrimaryDownloadSrt,
  } = useSubtitlePipeline({
    activeProjectId,
    activeProjectSourceLang:
      savedProjects.find((p) => p.id === activeProjectId)?.sourceLang ?? 'other',
    settings,
    setSettings,
    selectedFile,
    setSelectedFile,
    cachedAudioChunks,
    setCachedAudioChunks,
    baseFileName,
    setBaseFileName,
    segments,
    setSegments,
    checkpoint,
    setCheckpoint,
    progress,
    setProgress,
    activeProfile,
    activeGlossaryEntries,
    srtStylingConfig,
    overlayStyle,
    onChangeOverlayStyle: setOverlayStyle,
    masterAnalysisCache,
    onUpdateMasterCache: handleUpdateMasterCache,
    onAutoExtractAndMergeGlossary: handleAutoExtractAndMergeGlossaryForSegments,
    onSaveBatchEpisodeSnapshot: handleSaveBatchEpisodeSnapshot,
    appendLog,
    onRecordTimingOffset: handleRecordTimingOffset,
  });

  const t = UI_TEXT[settings.uiLanguage];

  const [activeLeftTab, setActiveLeftTab] = useState<LeftSlideTab>('studio');
  const [studioMode, setStudioMode] = useState<StudioSubMode>('subtitle');
  const [isRecapBusy, setIsRecapBusy] = useState<boolean>(false);
  const [styleSubTab, setStyleSubTab] = useState<StyleSubTab>('layout_blur');
  const [isLeftSlideOpen, setIsLeftSlideOpen] = useState<boolean>(true);
  const [apiKeysModalOpen, setApiKeysModalOpen] = useState<boolean>(false);
  const [apiKeysModalTab, setApiKeysModalTab] = useState<ApiKeysModalTab>('keys');
  const [exportModalOpen, setExportModalOpen] = useState<boolean>(false);
  const [exportModalTab, setExportModalTab] = useState<ExportModalTab>('subtitles');
  const [hardsubRenderStatus, setHardsubRenderStatus] = useState<LiveHardsubRenderStatus>({
    isRendering: false,
    percent: 0,
    hasFinishedVideo: false,
  });
  const [episodeRenderPreset, setEpisodeRenderPreset] = useState<EpisodeRenderPreset>(
    DEFAULT_EPISODE_RENDER_PRESET
  );

  // Check if MasterAnalysisCache has Audio STT + Vision OCR/Scene ready for the active original video
  const hasMasterCacheReady = React.useMemo(() => {
    if (!masterAnalysisCache) return false;
    if (selectedFile) {
      const fp = getVideoFingerprint(selectedFile);
      if (masterAnalysisCache.videoFingerprint !== fp) return false;
    }
    const hasAudio = (masterAnalysisCache.audioSegments?.length ?? 0) > 0;
    const hasVision =
      Boolean(masterAnalysisCache.visualOcrScanned) ||
      (masterAnalysisCache.visualOcrSegments?.length ?? 0) > 0 ||
      (masterAnalysisCache.visualSceneLog?.length ?? 0) > 0;
    return hasAudio && hasVision;
  }, [masterAnalysisCache, selectedFile]);

  const handleClearMasterCache = useCallback(() => {
    setMasterAnalysisCache(null);
    if (selectedFile) {
      clearCachedVisionSceneLogs(selectedFile);
    }
    appendLog(
      'Master Analysis Cache',
      settings.uiLanguage === 'my'
        ? 'Master Analysis Cache ကို ရှင်းလင်းပြီးပါပြီ (နောက်တစ်ကြိမ် ထုတ်လုပ်လျှင် အသံနှင့် ဗီဒီယိုပုံရိပ်ကို အသစ်ပြန်ဖတ်ပါမည်)။'
        : 'Cleared Master Analysis Cache (next run will perform fresh Audio STT & Vision extraction).',
      'info'
    );
  }, [appendLog, selectedFile, setMasterAnalysisCache, settings.uiLanguage]);

  const [editorVideoDimensions, setEditorVideoDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [editorOverlayMode, setEditorOverlayMode] = useState<OverlayDisplayMode>(
    settings.targetLanguage
  );
  const [editorSelectedSegment, setEditorSelectedSegment] = useState<SubtitleSegment | null>(null);
  const editorActionsRef = useRef<SubtitleEditorActions | null>(null);

  const openApiKeysModal = (tab: ApiKeysModalTab = 'keys') => {
    setApiKeysModalTab(tab);
    setApiKeysModalOpen(true);
  };

  const openExportModal = (tab: ExportModalTab = 'subtitles') => {
    setExportModalTab(tab);
    setExportModalOpen(true);
  };

  const handleToggleUiLanguage = (nextLang: 'my' | 'en') => {
    if (settings.uiLanguage === nextLang) return;
    handleSaveSettings({ ...settings, uiLanguage: nextLang });
  };

  const keySummary = getTotalConfiguredApiKeys(settings);

  // ============================================================================
  // Slice 2: Immutable Original Source vs. Rendered Recap Output Separation
  // ============================================================================
  const hasRenderedRecapOutput = Boolean(
    renderedRecapFile || recapSyncedSegments.length > 0
  );
  const isRecapViewActive =
    previewSourceMode === 'recap' && hasRenderedRecapOutput;

  const [liveRecapScriptSegments, setLiveRecapScriptSegments] = useState<SubtitleSegment[]>([]);
  const [recapSubtitleTrackView, setRecapSubtitleTrackView] = useState<
    'original_remapped' | 'recap_script'
  >(() =>
    recapRemappedOriginalSegments.length > 0 ? 'original_remapped' : 'recap_script'
  );

  useEffect(() => {
    setRecapSubtitleTrackView(
      recapRemappedOriginalSegments.length > 0 ? 'original_remapped' : 'recap_script'
    );
  }, [activeProjectId, recapRemappedOriginalSegments.length]);

  const availableRecapSubtitleSegments = useMemo<SubtitleSegment[]>(
    () => (recapSyncedSegments.length > 0 ? recapSyncedSegments : liveRecapScriptSegments),
    [recapSyncedSegments, liveRecapScriptSegments]
  );

  // Detect cached or untranslated Vision OCR segments that need syncing/translating into Subtitle Preview
  const cachedUnmergedOcrCount = useMemo(() => {
    const untranslatedExistingOcr = segments.filter(
      (s) =>
        (s.source === 'visual_ocr' || Boolean(s.isVisualOcr)) &&
        !s.burmeseText?.trim() &&
        !s.perfectBurmeseText?.trim()
    ).length;
    if (untranslatedExistingOcr > 0) return untranslatedExistingOcr;

    if (!selectedFile || !masterAnalysisCache?.visualOcrSegments?.length) return 0;
    const fp = getVideoFingerprint(selectedFile);
    if (masterAnalysisCache.videoFingerprint !== fp) return 0;
    const existingOcrCount = segments.filter(
      (s) => s.source === 'visual_ocr' || Boolean(s.isVisualOcr)
    ).length;
    if (existingOcrCount > 0) return 0;
    const captions = segmentsToVisualOcrCaptions(masterAnalysisCache.visualOcrSegments);
    if (captions.length === 0) return 0;
    const previewMerge = mergeAudioAndVisualDialogue(segments, captions);
    return previewMerge.keptVisualCount;
  }, [selectedFile, masterAnalysisCache, segments]);

  const handleSyncCachedVisualOcr = useCallback(() => {
    const untranslatedExistingOcr = segments.filter(
      (s) =>
        (s.source === 'visual_ocr' || Boolean(s.isVisualOcr)) &&
        !s.burmeseText?.trim() &&
        !s.perfectBurmeseText?.trim()
    );
    if (untranslatedExistingOcr.length > 0) {
      appendLog(
        'Vision OCR',
        settings.uiLanguage === 'my'
          ? `ဘာသာမပြန်ရသေးသော Vision OCR စာသား ${untranslatedExistingOcr.length} ကြောင်းကို မြန်မာဘာသာပြန်စတင်နေပါသည်...`
          : `Translating ${untranslatedExistingOcr.length} untranslated Vision OCR caption(s)...`,
        'info'
      );
      void handleRunGeminiOnly(true, segments);
      return;
    }

    if (!masterAnalysisCache?.visualOcrSegments?.length) return;
    const captions = segmentsToVisualOcrCaptions(masterAnalysisCache.visualOcrSegments);
    if (captions.length === 0) return;

    const existingAudio = segments.filter(
      (s) => !(s.source === 'visual_ocr' || Boolean(s.isVisualOcr))
    );
    const mergeRes = mergeAudioAndVisualDialogue(existingAudio, captions);
    if (mergeRes.keptVisualCount === 0) {
      appendLog(
        'Vision OCR',
        settings.uiLanguage === 'my'
          ? 'Cache ထဲမှ OCR စာသားများသည် Audio စာတန်းထိုးများနှင့် ထပ်တူဖြစ်နေသောကြောင့် သီးသန့်ထပ်ထည့်ရန် မလိုအပ်ပါ။'
          : 'All cached Vision OCR captions matched existing spoken audio subtitles (0 new distinct captions to add).',
        'info'
      );
      return;
    }

    setSegments(mergeRes.mergedSegments);
    setCheckpoint((prev) => ({
      ...prev,
      visualOcrCompleted: true,
      lastUpdatedAt: new Date().toISOString(),
    }));
    appendLog(
      'Vision OCR',
      settings.uiLanguage === 'my'
        ? `Cache ထဲမှ Vision OCR စာသား ${mergeRes.keptVisualCount} ကြောင်းကို Subtitle Editor ထဲသို့ ပေါင်းထည့်ပြီး ဘာသာပြန်စတင်နေပါသည်...`
        : `Merged ${mergeRes.keptVisualCount} cached Vision OCR caption(s) into Subtitle Editor — translating new OCR lines...`,
      'success'
    );
    void handleRunGeminiOnly(true, mergeRes.mergedSegments);
  }, [
    masterAnalysisCache,
    segments,
    setSegments,
    setCheckpoint,
    appendLog,
    settings.uiLanguage,
    handleRunGeminiOnly,
  ]);

  const handleRecapSegmentsChange = useCallback((nextRecapBeats: Parameters<typeof mapRecapToSubtitleSegments>[0]) => {
    setLiveRecapScriptSegments(
      Array.isArray(nextRecapBeats) && nextRecapBeats.length > 0
        ? mapRecapToSubtitleSegments(nextRecapBeats)
        : []
    );
  }, []);

  const activePreviewFile: File | null =
    isRecapViewActive && renderedRecapFile ? renderedRecapFile : selectedFile;
  const activeEditorSegments: SubtitleSegment[] = isRecapViewActive
    ? recapSubtitleTrackView === 'original_remapped' &&
      recapRemappedOriginalSegments.length > 0
      ? recapRemappedOriginalSegments
      : recapSyncedSegments.length > 0
      ? recapSyncedSegments
      : segments
    : segments;
  const activeExportBaseFileName = isRecapViewActive
    ? renderedRecapFile
      ? renderedRecapFile.name.replace(/\.[^/.]+$/, '') || `recap_${baseFileName}`
      : `recap_${baseFileName}`
    : baseFileName;

  // Dedicated Undo History Stack for Recap Synced Subtitles (keeps Original Undo stack isolated)
  const MAX_RECAP_UNDO = 30;
  const recapUndoStackRef = useRef<SubtitleSegment[][]>([]);
  const lastRecapInlineEditRef = useRef<{ segmentId: number; timestamp: number }>({
    segmentId: -1,
    timestamp: 0,
  });
  const [recapUndoCount, setRecapUndoCount] = useState<number>(0);

  const pushRecapUndoSnapshot = useCallback((snapshot: SubtitleSegment[]) => {
    if (!Array.isArray(snapshot) || snapshot.length === 0) return;
    const cloned = snapshot.map((seg) => ({
      ...seg,
      position: seg.position ? { ...seg.position } : undefined,
    }));
    const stack = recapUndoStackRef.current;
    stack.push(cloned);
    if (stack.length > MAX_RECAP_UNDO) {
      stack.shift();
    }
    setRecapUndoCount(stack.length);
  }, []);

  const handleUndoRecapSegments = useCallback(() => {
    const stack = recapUndoStackRef.current;
    if (stack.length === 0) return;
    const previousSnapshot = stack.pop();
    setRecapUndoCount(stack.length);
    if (previousSnapshot) {
      setRecapSyncedSegments(previousSnapshot);
      appendLog(
        'Recap Undo',
        settings.uiLanguage === 'my'
          ? `Recap စာတန်းထိုး နောက်ဆုံးပြင်ဆင်မှုကို နောက်ပြန်ဆုတ်ပြီးပါပြီ (Undo ကျန်ရှိ: ${stack.length})။`
          : `Reverted last Recap subtitle edit (${stack.length} undo step(s) remaining).`,
        'info'
      );
    }
  }, [appendLog, setRecapSyncedSegments, settings.uiLanguage]);

  // Smart 10-Minute Part-by-Part Episode Orchestrator (Auto-triggered for >10 min videos & URLs)
  const handlePreviewEpisodePartLoaded = useCallback(
    ({
      partNumber,
      partOutput,
      renderedMp4File,
    }: {
      partNumber: number;
      partOutput: import('./types/episode').EpisodePartOutputRecord;
      renderedMp4File: File | null;
    }) => {
      if (partOutput.subtitles.length > 0) {
        setSegments(partOutput.subtitles);
      }
      if (renderedMp4File) {
        setRecapRemappedOriginalSegments(partOutput.remappedOriginalSegments || []);
        setRecapBurnedInSubtitles(Boolean(partOutput.burnedInSubtitles));
        setRecapSubtitleTrackView(
          partOutput.subtitleModeUsed === 'original_translated' &&
            partOutput.remappedOriginalSegments.length > 0
            ? 'original_remapped'
            : 'recap_script'
        );
        void handleSaveRenderedRecapOutput(
          renderedMp4File,
          partOutput.recapSyncedSegments,
          {
            remappedOriginalSegments: partOutput.remappedOriginalSegments || [],
            burnedInSubtitles: Boolean(partOutput.burnedInSubtitles),
          }
        );
        setPreviewSourceMode('recap');
      } else {
        if (partOutput.sourcePartFile) {
          void handleSelectMediaFile(partOutput.sourcePartFile, {
            preserveExistingSubtitles: true,
          }).then(() => {
            if (partOutput.subtitles.length > 0) {
              setSegments(partOutput.subtitles);
            }
          });
        }
        setPreviewSourceMode('original');
      }
      editorActionsRef.current?.seekToTime(0);
      appendLog(
        'Smart Part Mode',
        settings.uiLanguage === 'my'
          ? `Part ${partNumber} ရလဒ် (${partOutput.subtitles.length} စာတန်း${
              partOutput.recapSegments.length > 0
                ? ` · ${partOutput.recapSegments.length} Recap beats`
                : ''
            }) ကို Video Player ထဲတွင် ဖွင့်ပြပြီးပါပြီ။`
          : `Loaded Part ${partNumber} (${partOutput.subtitles.length} subtitles${
              partOutput.recapSegments.length > 0
                ? `, ${partOutput.recapSegments.length} recap beats`
                : ''
            }) into Main Player.`,
        'success'
      );
    },
    [
      appendLog,
      handleSaveRenderedRecapOutput,
      handleSelectMediaFile,
      setPreviewSourceMode,
      setRecapBurnedInSubtitles,
      setRecapRemappedOriginalSegments,
      setSegments,
      settings.uiLanguage,
    ]
  );

  const {
    session: episodeSession,
    isEpisodeBusy,
    hasLocalFileAttached,
    activePreviewPartNumber,
    startLocalFileEpisodeSession,
    startRemoteUrlEpisodeSession,
    reattachLocalSourceFile,
    changePartDuration,
    changeOutputMode,
    toggleAutoNext,
    updateContinuityMemory,
    startEpisodeQueue,
    pauseEpisodeQueue,
    previewCompletedPart,
    downloadPartMp4,
    downloadPartSrt,
    downloadAllPartsMergedSrt,
    clearEpisodeSession,
    getAttachedLocalFile,
  } = useEpisodeOrchestrator({
    projectId: activeProjectId,
    settings,
    activeGlossaryEntries,
    srtStylingConfig,
    overlayStyle,
    overlayMode: editorOverlayMode,
    renderPreset: episodeRenderPreset,
    appendLog,
    onUpdateMasterCache: handleUpdateMasterCache,
    onPreviewPartLoaded: handlePreviewEpisodePartLoaded,
  });

  // Reset rendered recap outputs, mismatched masterAnalysisCache, & stale promo state whenever a brand-new video is loaded
  const handleSelectOriginalMediaFile: typeof handleSelectMediaFile = async (
    file,
    options
  ) => {
    const isAttachOnly = Boolean(
      options?.preserveExistingSubtitles && segments.length > 0
    );
    const nextFp = getVideoFingerprint(file);
    const isDifferentLocalVideo =
      !isAttachOnly &&
      (Boolean(sourceMetadata?.sourceUrl?.trim()) ||
        (Boolean(checkpoint.mediaFileName) &&
          (checkpoint.mediaFileName !== file.name ||
            (typeof checkpoint.mediaFileSize === 'number' &&
              checkpoint.mediaFileSize > 0 &&
              checkpoint.mediaFileSize !== file.size))) ||
        (Boolean(masterAnalysisCache?.videoFingerprint) &&
          masterAnalysisCache!.videoFingerprint !== nextFp));

    if (isDifferentLocalVideo) {
      await resetPromoStateForNewSource({ clearSourceMetadata: true });
    }

    // Auto-trigger Smart 10-Minute Part Mode for EVERY local video > 10 minutes (0 MB RAM probe)
    if (!isAttachOnly && !file.type.startsWith('audio/')) {
      const probedDurationSec = await probeBrowserMediaDurationFast(file);
      if (probedDurationSec > AUTO_PART_MODE_THRESHOLD_SEC) {
        setMasterAnalysisCache(null);
        recapUndoStackRef.current = [];
        setRecapUndoCount(0);
        setRecapRemappedOriginalSegments([]);
        setRecapBurnedInSubtitles(false);
        setRecapSubtitleTrackView('recap_script');
        await handleResetRecapOutputs();
        setBaseFileName(file.name.replace(/\.[^/.]+$/, '') || 'episode');
        await startLocalFileEpisodeSession(file, probedDurationSec);
        return;
      }
    }

    if (!isAttachOnly && episodeSession) {
      await clearEpisodeSession();
    }

    if (
      !isAttachOnly &&
      masterAnalysisCache &&
      masterAnalysisCache.videoFingerprint !== nextFp
    ) {
      setMasterAnalysisCache(null);
    }
    if (!isAttachOnly) {
      recapUndoStackRef.current = [];
      setRecapUndoCount(0);
      setRecapRemappedOriginalSegments([]);
      setRecapBurnedInSubtitles(false);
      setRecapSubtitleTrackView('recap_script');
      await handleResetRecapOutputs();
    } else {
      setPreviewSourceMode('original');
    }
    await handleSelectMediaFile(file, options);
  };

  const handleFetchOriginalFromUrl: typeof handleFetchFromUrl = async (
    url,
    fetchMode,
    preferredResolution,
    cookiesText,
    bilibiliSessdata,
    cookiesFromBrowser
  ) => {
    const cleanUrl = url.trim();
    const prevUrl = (sourceMetadata?.sourceUrl || '').trim();
    const isDifferentSource =
      (Boolean(cleanUrl && prevUrl) && cleanUrl !== prevUrl) ||
      Boolean(cleanUrl && !prevUrl && (promoKit || masterPromoLock));

    if (isDifferentSource) {
      await resetPromoStateForNewSource({ clearSourceMetadata: true });
    }

    setMasterAnalysisCache(null);
    recapUndoStackRef.current = [];
    setRecapUndoCount(0);
    setRecapRemappedOriginalSegments([]);
    setRecapBurnedInSubtitles(false);
    setRecapSubtitleTrackView('recap_script');
    await handleResetRecapOutputs();

    // Auto-trigger Smart 10-Minute Part Mode for EVERY remote URL > 10 minutes (fast metadata inspect, 0 video bytes downloaded!)
    if (fetchMode !== 'subtitles_only') {
      try {
        const inspect = await inspectRemoteVideoUrl(
          url,
          cookiesText,
          bilibiliSessdata,
          cookiesFromBrowser
        );
        await applySourceMetadataFromInspect(url, inspect);
        if (inspect.duration > AUTO_PART_MODE_THRESHOLD_SEC) {
          setBaseFileName(
            inspect.title.replace(/\.[^/.]+$/, '').trim() || 'remote_episode'
          );
          await startRemoteUrlEpisodeSession(
            {
              url,
              preferredResolution,
              cookiesText: cookiesText || '',
              bilibiliSessdata: bilibiliSessdata || '',
              cookiesFromBrowser,
            },
            inspect.title,
            inspect.duration
          );
          return;
        }
      } catch {
        // Fall through to standard handleFetchFromUrl if lightweight inspect fails
      }
    }

    if (episodeSession) {
      await clearEpisodeSession();
    }

    await handleFetchFromUrl(
      url,
      fetchMode,
      preferredResolution,
      cookiesText,
      bilibiliSessdata,
      cookiesFromBrowser
    );
  };

  const handleAttachOriginalPreviewMediaFile = async (file: File) => {
    setPreviewSourceMode('original');
    await handleAttachPreviewMediaFile(file);
  };

  // Mode-Aware Subtitle Table Handlers (edit active recap track in 'recap' mode, segments in 'original' mode)
  const activeUpdateSegment = (id: number, changes: Partial<SubtitleSegment>) => {
    if (!isRecapViewActive) {
      handleUpdateSegment(id, changes);
      return;
    }
    if (
      recapSubtitleTrackView === 'original_remapped' &&
      recapRemappedOriginalSegments.length > 0
    ) {
      setRecapRemappedOriginalSegments((prev) =>
        prev.map((seg) => (seg.id === id ? { ...seg, ...changes } : seg))
      );
      return;
    }
    setRecapSyncedSegments((prev) => {
      const isTransientFlagOnly = Object.keys(changes).every(
        (k) => k === 'isRetranslating' || k === 'error'
      );
      if (!isTransientFlagOnly) {
        const now = Date.now();
        if (
          lastRecapInlineEditRef.current.segmentId !== id ||
          now - lastRecapInlineEditRef.current.timestamp > 2500
        ) {
          pushRecapUndoSnapshot(prev);
          lastRecapInlineEditRef.current = { segmentId: id, timestamp: now };
        }
      }
      return prev.map((seg) => (seg.id === id ? { ...seg, ...changes } : seg));
    });
  };

  const activeDeleteSegment = (id: number) => {
    if (!isRecapViewActive) {
      handleDeleteSegment(id);
      return;
    }
    setRecapSyncedSegments((prev) => {
      pushRecapUndoSnapshot(prev);
      return prev
        .filter((seg) => seg.id !== id)
        .map((seg, index) => ({ ...seg, id: index + 1 }));
    });
  };

  const activeAddSegment = () => {
    if (!isRecapViewActive) {
      handleAddSegment();
      return;
    }
    setRecapSyncedSegments((prev) => {
      pushRecapUndoSnapshot(prev);
      const last = prev[prev.length - 1];
      const nextId = prev.length + 1;
      const startTime = last ? Number((last.endTime + 0.3).toFixed(2)) : 0;
      const endTime = Number((startTime + 3.5).toFixed(2));
      return [
        ...prev,
        {
          id: nextId,
          startTime,
          endTime,
          originalText: 'New recap narration line...',
          burmeseText: '',
        },
      ];
    });
  };

  const activeShiftAllTimestamps = (offsetSeconds: number) => {
    if (!isRecapViewActive) {
      handleShiftAllTimestamps(offsetSeconds);
      return;
    }
    setRecapSyncedSegments((prev) => {
      pushRecapUndoSnapshot(prev);
      return prev.map((seg) => {
        const duration = Math.max(0.1, seg.endTime - seg.startTime);
        const rawStart = seg.startTime + offsetSeconds;
        const newStart = Math.max(0, Number(rawStart.toFixed(3)));
        const newEnd =
          rawStart < 0
            ? Number((newStart + duration).toFixed(3))
            : Math.max(newStart, Number((seg.endTime + offsetSeconds).toFixed(3)));
        return {
          ...seg,
          startTime: newStart,
          endTime: newEnd,
        };
      });
    });
  };

  const activeAutoSplitLongSegments = (maxCharsPerScreen: number) => {
    if (!isRecapViewActive) {
      handleAutoSplitLongSegments(maxCharsPerScreen);
      return;
    }
    const effectiveLimit = maxCharsPerScreen > 0 ? maxCharsPerScreen : 48;
    setRecapSyncedSegments((prev) => {
      const expanded = expandSegmentsForPagedDisplay(prev, effectiveLimit, episodeSourceLang);
      if (expanded.length > prev.length) {
        pushRecapUndoSnapshot(prev);
      }
      return expanded;
    });
  };

  const activeSplitSingleSegment = (id: number) => {
    if (!isRecapViewActive) {
      handleSplitSingleSegment(id);
      return;
    }
    setRecapSyncedSegments((prev) => {
      const updated = splitSingleSegmentInTwo(prev, id);
      if (updated.length > prev.length) {
        pushRecapUndoSnapshot(prev);
      }
      return updated;
    });
  };

  const activeMergeSegmentWithNext = (id: number) => {
    if (!isRecapViewActive) {
      handleMergeSegmentWithNext(id);
      return;
    }
    setRecapSyncedSegments((prev) => {
      const updated = mergeSegmentWithNext(prev, id);
      if (updated.length < prev.length) {
        pushRecapUndoSnapshot(prev);
      }
      return updated;
    });
  };

  const activeFindAndReplaceAll = (
    findQuery: string,
    replaceWith: string,
    scope: 'burmese' | 'all' = 'burmese'
  ): number => {
    if (!isRecapViewActive) {
      return handleFindAndReplaceAll(findQuery, replaceWith, scope);
    }
    const target = findQuery;
    if (!target) return 0;
    let replacedCount = 0;
    setRecapSyncedSegments((prev) => {
      const replaceInStr = (val?: string) => {
        if (!val || !val.includes(target)) return { next: val, changed: false };
        return { next: val.split(target).join(replaceWith), changed: true };
      };
      const nextSegs = prev.map((seg) => {
        const rBurm = replaceInStr(seg.burmeseText);
        const rPerf = replaceInStr(seg.perfectBurmeseText);
        const rSlang = replaceInStr(seg.slangBurmeseText);
        const rOrig =
          scope === 'all'
            ? replaceInStr(seg.originalText)
            : { next: seg.originalText, changed: false };
        const anyChanged =
          rBurm.changed || rPerf.changed || rSlang.changed || rOrig.changed;
        if (!anyChanged) return seg;
        replacedCount++;
        return {
          ...seg,
          burmeseText: rBurm.next ?? seg.burmeseText,
          perfectBurmeseText: rPerf.next,
          slangBurmeseText: rSlang.next,
          originalText: rOrig.next ?? seg.originalText,
        };
      });
      if (replacedCount > 0) {
        pushRecapUndoSnapshot(prev);
      }
      return replacedCount > 0 ? nextSegs : prev;
    });
    return replacedCount;
  };

  const activeApplyStylingToEditorLines = (activeConfig: SrtStylingConfig) => {
    if (!isRecapViewActive) {
      handleApplyStylingToEditorLines(activeConfig);
      return;
    }
    const effectiveConfig: SrtStylingConfig = { ...activeConfig, enabled: true };
    setRecapSyncedSegments((prev) => {
      pushRecapUndoSnapshot(prev);
      return prev.map((seg) => {
        const cleanMy = stripSrtFormattingTags(seg.burmeseText || '');
        const cleanPerfect = stripSrtFormattingTags(seg.perfectBurmeseText || '');
        return {
          ...seg,
          burmeseText: cleanMy
            ? applySrtStylingToText(cleanMy, effectiveConfig).text
            : seg.burmeseText,
          perfectBurmeseText: cleanPerfect
            ? applySrtStylingToText(cleanPerfect, effectiveConfig).text
            : seg.perfectBurmeseText,
        };
      });
    });
  };

  const activeStripTagsFromEditorLines = () => {
    if (!isRecapViewActive) {
      handleStripTagsFromEditorLines();
      return;
    }
    setRecapSyncedSegments((prev) => {
      pushRecapUndoSnapshot(prev);
      return prev.map((seg) => ({
        ...seg,
        burmeseText: seg.burmeseText
          ? stripSrtFormattingTags(seg.burmeseText)
          : seg.burmeseText,
        perfectBurmeseText: seg.perfectBurmeseText
          ? stripSrtFormattingTags(seg.perfectBurmeseText)
          : seg.perfectBurmeseText,
      }));
    });
  };

  // Mode-Aware Subtitle Export Handlers (.SRT & .ASS)
  const getStandardExportStyling = (): SrtStylingConfig | undefined =>
    srtStylingConfig.applyToStandardExports
      ? { ...srtStylingConfig, enabled: true }
      : undefined;

  const activeDownloadPerfectMyanmarSrt = () => {
    if (!isRecapViewActive) {
      handleDownloadPerfectMyanmarSrt();
      return;
    }
    const clean = filterOutDemoSegments(recapSyncedSegments);
    if (clean.length === 0) return;
    const styling = getStandardExportStyling();
    const srtContent = buildSrtContent(clean, 'perfect_myanmar', false, styling);
    downloadSrtFile(srtContent, `${activeExportBaseFileName}.perfect.my.srt`);
    appendLog(
      'Export',
      `Downloaded Rendered Recap Myanmar subtitle file "${activeExportBaseFileName}.perfect.my.srt" (${clean.length} lines).`,
      'success'
    );
  };

  const activeDownloadSlangMyanmarSrt = () => {
    if (!isRecapViewActive) {
      void handleDownloadSlangMyanmarSrt();
      return;
    }
    const clean = filterOutDemoSegments(recapSyncedSegments);
    if (clean.length === 0) return;
    const styling = getStandardExportStyling();
    const srtContent = buildSrtContent(clean, 'slang_myanmar', true, styling);
    downloadSrtFile(srtContent, `${activeExportBaseFileName}.slang.my.srt`);
  };

  const activeDownloadBilingualSrt = () => {
    if (!isRecapViewActive) {
      void handleDownloadBilingualSrt();
      return;
    }
    const clean = filterOutDemoSegments(recapSyncedSegments);
    if (clean.length === 0) return;
    const styling = getStandardExportStyling();
    const srtContent = buildSrtContent(clean, 'bilingual', settings.slangMode, styling);
    downloadSrtFile(srtContent, `${activeExportBaseFileName}.bilingual.srt`);
  };

  const activeDownloadEnglishSrt = () => {
    if (!isRecapViewActive) {
      void handleDownloadEnglishSrt();
      return;
    }
    const clean = filterOutDemoSegments(recapSyncedSegments);
    if (clean.length === 0) return;
    const styling = getStandardExportStyling();
    const srtContent = buildSrtContent(clean, 'english', undefined, styling);
    downloadSrtFile(srtContent, `${activeExportBaseFileName}.en.srt`);
  };

  const activeDownloadPrimarySrt = () => {
    if (!isRecapViewActive) {
      void handlePrimaryDownloadSrt();
      return;
    }
    activeDownloadPerfectMyanmarSrt();
  };

  const activeDownloadCustomStyledSrt = (cfg: SrtStylingConfig) => {
    if (!isRecapViewActive) {
      void handleDownloadCustomStyledSrt(cfg);
      return;
    }
    const clean = filterOutDemoSegments(recapSyncedSegments);
    if (clean.length === 0) return;
    const effectiveConfig: SrtStylingConfig = { ...cfg, enabled: true };
    const srtContent = buildSrtContent(
      clean,
      cfg.exportLanguage,
      settings.slangMode,
      effectiveConfig
    );
    const syntaxTag = cfg.tagSyntax === 'markdown' ? 'md' : 'styled';
    downloadSrtFile(srtContent, `${activeExportBaseFileName}.${syntaxTag}.my.srt`);
  };

  const activeDownloadCustomStyledAss = (
    cfg: SrtStylingConfig,
    dims?: { width: number; height: number } | null
  ) => {
    if (!isRecapViewActive) {
      void handleDownloadCustomStyledAss(cfg, dims);
      return;
    }
    const clean = filterOutDemoSegments(recapSyncedSegments);
    if (clean.length === 0) return;
    const assContent = buildStyledAssContent(
      clean,
      cfg,
      settings.slangMode,
      dims
    );
    downloadAssFile(assContent, `${activeExportBaseFileName}.styled.my.ass`);
  };

  const activeCopyCustomStyledSrt = async (cfg: SrtStylingConfig): Promise<boolean> => {
    if (!isRecapViewActive) {
      return handleCopyCustomStyledSrt(cfg);
    }
    const clean = filterOutDemoSegments(recapSyncedSegments);
    if (clean.length === 0) return false;
    const effectiveConfig: SrtStylingConfig = { ...cfg, enabled: true };
    const srtContent = buildSrtContent(
      clean,
      cfg.exportLanguage,
      settings.slangMode,
      effectiveConfig
    );
    try {
      await navigator.clipboard.writeText(srtContent);
      return true;
    } catch {
      return false;
    }
  };

  const activeEpisodeSourceLang = isRecapViewActive
    ? detectTranscriptSourceLanguage(recapSyncedSegments)
    : episodeSourceLang;

  const rootContainerClass =
    platformLayout === 'desktop_app'
      ? 'h-screen overflow-hidden bg-slate-950 text-slate-100 flex flex-col'
      : platformLayout === 'android_apk'
      ? 'min-h-screen bg-slate-950 text-slate-100 flex flex-col'
      : 'min-h-screen lg:h-screen lg:overflow-hidden bg-slate-950 text-slate-100 flex flex-col';

  const mainContainerClass =
    platformLayout === 'desktop_app'
      ? 'flex-1 min-h-0 max-w-[1920px] w-full mx-auto px-2 sm:px-3 py-2 flex flex-col overflow-hidden'
      : platformLayout === 'android_apk'
      ? 'flex-1 max-w-[1920px] w-full mx-auto px-2 sm:px-3 py-2.5 flex flex-col'
      : 'flex-1 lg:min-h-0 max-w-[1920px] w-full mx-auto px-2 sm:px-3 py-2 flex flex-col lg:overflow-hidden';

  return (
    <div className={rootContainerClass}>
      {/* Clean Single-Row Studio Header */}
      <header className="shrink-0 sticky top-0 z-30 bg-slate-950/95 backdrop-blur-md border-b border-slate-800/90 px-3 sm:px-4 py-2">
        <div className="max-w-[1920px] mx-auto flex flex-wrap items-center justify-between gap-2">
          {/* Left: Brand Wordmark + Project Switcher */}
          <div className="flex items-center gap-2.5 min-w-0">
            <a
              href="#top"
              className="text-sm sm:text-base font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0"
            >
              {t.appTitle}
            </a>
            <div className="hidden sm:block h-4 w-px bg-slate-800 shrink-0" />
            <ProjectSwitcher
              uiLanguage={settings.uiLanguage}
              activeProjectId={activeProjectId}
              activeProjectName={activeProjectName}
              activeSegmentCount={segments.length}
              savedProjects={savedProjects}
              autoSaveStatus={autoSaveStatus}
              disabled={isProcessing}
              onCreateNewProject={handleCreateNewProject}
              onSwitchProject={handleSwitchProject}
              onRenameActiveProject={handleRenameActiveProject}
              onDeleteProject={handleDeleteSavedProject}
              onExportMmproj={handleExportMmproj}
              onImportMmproj={handleImportMmproj}
            />
          </div>

          {/* Right: Compact MY/EN Toggle + API Keys Pill + Offline/PWA + Primary Export */}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {/* Compact UI Language Pill (မြန်မာ / EN) */}
            <div
              role="group"
              aria-label="UI Language Toggle"
              className="inline-flex items-center p-0.5 bg-slate-900 border border-slate-800 rounded-lg"
            >
              <button
                type="button"
                onClick={() => handleToggleUiLanguage('my')}
                className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-colors cursor-pointer font-myanmar ${
                  settings.uiLanguage === 'my'
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                မြန်မာ
              </button>
              <button
                type="button"
                onClick={() => handleToggleUiLanguage('en')}
                className={`px-2 py-1 text-[11px] font-semibold rounded-md transition-colors cursor-pointer ${
                  settings.uiLanguage === 'en'
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                EN
              </button>
            </div>

            <button
              type="button"
              onClick={() => openApiKeysModal('keys')}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer font-myanmar ${
                keySummary.hasPrimaryKey
                  ? 'bg-slate-900 hover:bg-slate-800 text-slate-200 border-slate-700'
                  : 'bg-amber-500 hover:bg-amber-400 text-slate-950 border-amber-400'
              }`}
              title={
                settings.uiLanguage === 'my'
                  ? 'Gemini / Groq API Keys နှင့် Quota စစ်ဆေးရန်'
                  : 'Manage API Keys Pool & Verify Quota'
              }
            >
              {keySummary.hasPrimaryKey ? (
                <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" />
              ) : (
                <KeyRound className="w-3.5 h-3.5 shrink-0" />
              )}
              <span>
                {keySummary.hasPrimaryKey
                  ? `Keys (${keySummary.totalCount})`
                  : 'Setup Keys'}
              </span>
            </button>

            <OfflineIndicator uiLanguage={settings.uiLanguage} />
            <PWAInstallButton uiLanguage={settings.uiLanguage} />

            {/* Direct 1-Click Render Hardsub MP4 Video Button with Live Background Progress */}
            <button
              type="button"
              onClick={() => openExportModal('hardsub_mp4')}
              title={
                hardsubRenderStatus.isRendering
                  ? settings.uiLanguage === 'my'
                    ? `နောက်ကွယ်တွင် MP4 Render ထုတ်နေသည် (${hardsubRenderStatus.percent}%) — ကြည့်ရန်နှိပ်ပါ`
                    : `Rendering MP4 in background (${hardsubRenderStatus.percent}%) — click to view`
                  : settings.uiLanguage === 'my'
                  ? 'စာတန်းထိုး + Blur ကပ်ပြီး MP4 ဗီဒီယို Render ထုတ်ရန်'
                  : 'Render Hardsub MP4 Video with Burned-in Subtitles & Blur'
              }
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer font-myanmar shadow-sm ${
                hardsubRenderStatus.isRendering
                  ? 'bg-amber-600 hover:bg-amber-500 ring-2 ring-amber-400/50'
                  : 'bg-indigo-600 hover:bg-indigo-500'
              }`}
            >
              {hardsubRenderStatus.isRendering ? (
                <span className="w-2 h-2 rounded-full bg-white animate-ping shrink-0" />
              ) : (
                <Clapperboard className="w-3.5 h-3.5" />
              )}
              <span>
                {hardsubRenderStatus.isRendering
                  ? settings.uiLanguage === 'my'
                    ? `Render ထုတ်နေသည် (${hardsubRenderStatus.percent}%)`
                    : `Rendering (${hardsubRenderStatus.percent}%)`
                  : settings.uiLanguage === 'my'
                  ? 'ဗီဒီယို Render (MP4)'
                  : 'Render MP4'}
              </span>
              {!hardsubRenderStatus.isRendering && hardsubRenderStatus.hasFinishedVideo && (
                <span
                  className="w-2 h-2 rounded-full bg-emerald-300 shrink-0"
                  title={
                    settings.uiLanguage === 'my'
                      ? 'Render ပြီးသား MP4 ဒေါင်းလုဒ်အသင့်ရှိသည်'
                      : 'Rendered MP4 ready for download'
                  }
                />
              )}
            </button>

            {/* Unified Subtitle Export Button (.SRT / .ASS) */}
            <button
              type="button"
              onClick={() => openExportModal('subtitles')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer font-myanmar shadow-sm"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{settings.uiLanguage === 'my' ? 'SRT/ASS ထုတ်ရန်' : 'Export SRT'}</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main 100vh Adaptive Studio Workspace */}
      <main id="top" className={mainContainerClass}>
        <SubtitleEditor
          uiLanguage={settings.uiLanguage}
          targetLanguage={settings.targetLanguage}
          slangMode={settings.slangMode}
          mediaFile={activePreviewFile}
          onSelectMediaFile={handleAttachOriginalPreviewMediaFile}
          segments={activeEditorSegments}
          onUpdateSegment={activeUpdateSegment}
          onDeleteSegment={activeDeleteSegment}
          onAddSegment={activeAddSegment}
          onShiftAllTimestamps={activeShiftAllTimestamps}
          onRetranslateLine={handleRetranslateLine}
          glossaryEntries={activeGlossaryEntries}
          srtStylingConfig={srtStylingConfig}
          onChangeSrtStylingConfig={handleChangeSrtStylingConfig}
          onDownloadCustomStyledSrt={(cfg) => activeDownloadCustomStyledSrt(cfg)}
          onDownloadCustomStyledAss={(cfg, dims) =>
            activeDownloadCustomStyledAss(cfg, dims)
          }
          onCopyCustomStyledSrt={(cfg) => activeCopyCustomStyledSrt(cfg)}
          onApplyStylingToEditorLines={activeApplyStylingToEditorLines}
          onStripTagsFromEditorLines={activeStripTagsFromEditorLines}
          onEnsureEnglishTranslations={() => void handleEnsureEnglishTranslations()}
          onAutoSplitLongSegments={activeAutoSplitLongSegments}
          onSplitSingleSegment={activeSplitSingleSegment}
          onMergeSegmentWithNext={activeMergeSegmentWithNext}
          onFindAndReplaceAll={activeFindAndReplaceAll}
          undoCount={isRecapViewActive ? recapUndoCount : undoCount}
          onUndo={isRecapViewActive ? handleUndoRecapSegments : handleUndoSegments}
          onAppendLog={appendLog}
          isProcessing={isProcessing}
          activeLeftTab={activeLeftTab}
          onSelectLeftTab={setActiveLeftTab}
          styleSubTab={styleSubTab}
          onSelectStyleSubTab={setStyleSubTab}
          isLeftSlideOpen={isLeftSlideOpen}
          onToggleLeftSlide={() => setIsLeftSlideOpen((prev) => !prev)}
          platformLayout={platformLayout}
          onChangePlatformLayout={handleChangePlatformLayout}
          overlayStyle={overlayStyle}
          onChangeOverlayStyle={setOverlayStyle}
          onVideoDimensionsChange={setEditorVideoDimensions}
          onOverlayModeChange={setEditorOverlayMode}
          onSelectedSegmentChange={setEditorSelectedSegment}
          onOpenRenderMp4={() => openExportModal('hardsub_mp4')}
          onDownloadPrimarySrt={activeDownloadPrimarySrt}
          autoBlurResult={autoBlurResult}
          isDetectingAutoBlur={isDetectingAutoBlur}
          onRunAutoBlurDetection={() => void handleRunAutoBlurDetection()}
          editorActionsRef={editorActionsRef}
          previewSourceMode={isRecapViewActive ? 'recap' : 'original'}
          hasRenderedRecapOutput={hasRenderedRecapOutput}
          onChangePreviewSourceMode={(nextMode) => {
            setPreviewSourceMode(nextMode);
            editorActionsRef.current?.seekToTime(0);
          }}
          cachedUnmergedOcrCount={cachedUnmergedOcrCount}
          onSyncCachedVisualOcr={handleSyncCachedVisualOcr}
          recapBurnedInSubtitles={recapBurnedInSubtitles}
          recapSubtitleTrackView={recapSubtitleTrackView}
          hasRemappedOriginalRecapTrack={recapRemappedOriginalSegments.length > 0}
          onChangeRecapSubtitleTrackView={setRecapSubtitleTrackView}
          studioSlot={
            <StudioHubPanel
              uiLanguage={settings.uiLanguage}
              selectedFile={selectedFile}
              checkpointMediaName={checkpoint.mediaFileName}
              checkpointMediaSize={checkpoint.mediaFileSize}
              masterAnalysisCache={masterAnalysisCache}
              onClearMasterCache={handleClearMasterCache}
              studioMode={studioMode}
              onChangeStudioMode={setStudioMode}
              isSubtitleBusy={isProcessing || isBatchRunning || isEpisodeBusy}
              isRecapBusy={isRecapBusy || isEpisodeBusy}
              settings={settings}
              onOpenApiKeysModal={openApiKeysModal}
              episodeSlot={
                episodeSession ? (
                  <EpisodePartManager
                    uiLanguage={settings.uiLanguage}
                    session={episodeSession}
                    hasLocalFileAttached={hasLocalFileAttached}
                    activePreviewPartNumber={activePreviewPartNumber}
                    onStartAutoNext={() => void startEpisodeQueue()}
                    onPause={pauseEpisodeQueue}
                    onRunSinglePart={(partNum) =>
                      void startEpisodeQueue({
                        startFromPartNumber: partNum,
                        singlePartOnly: true,
                      })
                    }
                    onPreviewPart={(partNum) => void previewCompletedPart(partNum)}
                    onDownloadPartMp4={(partNum) => void downloadPartMp4(partNum)}
                    onDownloadPartSrt={(partNum) => void downloadPartSrt(partNum)}
                    onDownloadAllMergedSrt={() => void downloadAllPartsMergedSrt()}
                    onChangePartDuration={changePartDuration}
                    onChangeOutputMode={changeOutputMode}
                    onToggleAutoNext={toggleAutoNext}
                    onUpdateContinuity={updateContinuityMemory}
                    onReattachLocalFile={reattachLocalSourceFile}
                    onOpenApiKeysModal={openApiKeysModal}
                    onSwitchToFullVideo={
                      episodeSession.sourceType !== 'remote_url' &&
                      hasLocalFileAttached
                        ? () => {
                            const f = getAttachedLocalFile();
                            void clearEpisodeSession().then(() => {
                              if (f) void handleSelectMediaFile(f);
                            });
                          }
                        : undefined
                    }
                    onExitEpisodeMode={() => void clearEpisodeSession()}
                  />
                ) : null
              }
              subtitleSlot={
                <PipelinePanel
                  uiLanguage={settings.uiLanguage}
                  selectedFile={selectedFile}
                  onSelectMediaFile={handleSelectOriginalMediaFile}
                  onAttachPreviewMediaFile={handleAttachOriginalPreviewMediaFile}
                  onImportSrtFile={handleImportSrtFile}
                  onFetchFromUrl={handleFetchOriginalFromUrl}
                  onUrlInspected={(url, info) =>
                    void applySourceMetadataFromInspect(url, info)
                  }
                  onStartFullPipeline={handleStartFullPipeline}
                  onResumePipeline={handleResumePipeline}
                  onPausePipeline={handlePausePipeline}
                  onRunGeminiOnly={handleRunGeminiOnly}
                  onClearSavedSession={handleClearSavedSession}
                  isProcessing={isProcessing}
                  progress={progress}
                  checkpoint={checkpoint}
                  canResume={canResume}
                  resumeSummaryText={resumeSummaryText}
                  logs={logs}
                  onClearLogs={() => setLogs([])}
                  hasUntranslatedSegments={hasUntranslatedSegments}
                  translatedSegmentsCount={translatedSegmentsCount}
                  totalSegmentsCount={segments.length}
                  settings={settings}
                  onSaveSettings={handleSaveSettings}
                  sourceLang={episodeSourceLang}
                  onSelectMyanmarStyle={handleSelectMyanmarStyle}
                  onConvertAllLinesStyle={(useSlang) =>
                    void handleConvertAllLinesStyle(useSlang)
                  }
                  onRunVisionOcrOnly={() => void handleRunVisionOcrOnly()}
                  batchQueue={batchQueue}
                  isBatchRunning={isBatchRunning}
                  onEnqueueBatchFiles={handleEnqueueBatchFiles}
                  onRemoveBatchQueueItem={handleRemoveBatchQueueItem}
                  onClearCompletedBatchItems={handleClearCompletedBatchItems}
                  autoBlurResult={autoBlurResult}
                  isDetectingAutoBlur={isDetectingAutoBlur}
                  onRunAutoBlurDetection={() => void handleRunAutoBlurDetection()}
                  onOpenApiKeysModal={openApiKeysModal}
                  platformLayout={platformLayout}
                  onChangePlatformLayout={handleChangePlatformLayout}
                  hasMasterCacheReady={hasMasterCacheReady}
                  onDownloadPrimarySrt={handlePrimaryDownloadSrt}
                  onOpenExportSubtitles={() => openExportModal('subtitles')}
                  onOpenPromoStudio={() => openExportModal('subtitles')}
                  onDismissError={() =>
                    setProgress((prev) => ({
                      ...prev,
                      stage: 'idle',
                    }))
                  }
                />
              }
              recapSlot={
                <MovieRecapPanel
                  projectId={activeProjectId}
                  uiLanguage={settings.uiLanguage}
                  selectedFile={selectedFile}
                  workspaceSegments={segments}
                  masterAnalysisCache={masterAnalysisCache}
                  onUpdateMasterCache={handleUpdateMasterCache}
                  onBusyStateChange={setIsRecapBusy}
                  onRenderPresetChange={setEpisodeRenderPreset}
                  onSyncWorkspaceSourceSegments={(syncedSourceSegments) => {
                    if (!syncedSourceSegments.length) return;
                    const hasExistingTranslations = segments.some((s) =>
                      Boolean(
                        s.burmeseText?.trim() || s.perfectBurmeseText?.trim()
                      )
                    );
                    if (!hasExistingTranslations) {
                      setSegments(syncedSourceSegments);
                      setCheckpoint((prev) => ({
                        ...prev,
                        mediaFileName: selectedFile?.name || baseFileName,
                        mediaFileSize: selectedFile?.size || 0,
                        stage1Completed: true,
                        stage2Completed: true,
                        visualOcrCompleted: syncedSourceSegments.some((s) =>
                          Boolean(s.isVisualOcr || s.source === 'visual_ocr')
                        ),
                        stage3Completed: false,
                        completedGeminiBatches: 0,
                        totalGeminiBatches: Math.ceil(
                          syncedSourceSegments.length / 25
                        ),
                        lastUpdatedAt: new Date().toISOString(),
                      }));
                      return;
                    }

                    // Non-destructively merge NEW Vision OCR captions into already-translated workspace segments
                    // so Vision OCR captions scanned in Recap Studio also appear in Subtitle Preview!
                    const existingVisualCount = segments.filter(
                      (s) => s.source === 'visual_ocr' || Boolean(s.isVisualOcr)
                    ).length;
                    const incomingVisuals = syncedSourceSegments.filter(
                      (s) => s.source === 'visual_ocr' || Boolean(s.isVisualOcr)
                    );
                    if (existingVisualCount === 0 && incomingVisuals.length > 0) {
                      const captions = segmentsToVisualOcrCaptions(incomingVisuals);
                      const mergeRes = mergeAudioAndVisualDialogue(segments, captions);
                      const mergedWithoutBlankOcr = mergeRes.mergedSegments.filter(
                        (s) =>
                          !(s.source === 'visual_ocr' || s.isVisualOcr) ||
                          hasMyanmarExportText(s)
                      );
                      const addedVisualCount =
                        mergedWithoutBlankOcr.length - segments.length;
                      if (addedVisualCount > 0) {
                        setSegments(mergedWithoutBlankOcr);
                        setCheckpoint((prev) => ({
                          ...prev,
                          visualOcrCompleted: true,
                          lastUpdatedAt: new Date().toISOString(),
                        }));
                        appendLog(
                          'Vision OCR',
                          settings.uiLanguage === 'my'
                            ? `Recap 1-Pass Vision မှ ဘာသာပြန်ပြီးသော OCR စာသား ${addedVisualCount} ကြောင်းသာ Subtitle Editor ထဲ ပေါင်းထည့်ပြီးပါပြီ (ဗလာ/မဘာသာပြန်သေး OCR မထည့်ပါ)။`
                            : `Merged ${addedVisualCount} translated Vision OCR caption(s) only (skipped blank/untranslated OCR lines).`,
                          'success'
                        );
                      }
                    }
                  }}
                  geminiApiKey={settings.geminiApiKey || ''}
                  geminiApiKeyPool={settings.geminiApiKeyPool || []}
                  groqApiKey={settings.groqApiKey || ''}
                  groqApiKeyPool={settings.groqApiKeyPool || []}
                  preferredModel={settings.geminiModel}
                  glossaryTerms={activeGlossaryEntries}
                  overlayStyle={overlayStyle}
                  overlayMode={editorOverlayMode}
                  slangMode={settings.slangMode}
                  previewSourceMode={isRecapViewActive ? 'recap' : 'original'}
                  onSwitchToOriginalPreview={() => {
                    setPreviewSourceMode('original');
                    editorActionsRef.current?.seekToTime(0);
                  }}
                  onApplyToMainTimeline={(newSegments) => {
                    if (recapSyncedSegments.length > 0) {
                      pushRecapUndoSnapshot(recapSyncedSegments);
                    }
                    setRecapSyncedSegments(newSegments);
                    setRecapSubtitleTrackView('recap_script');
                    setPreviewSourceMode('recap');
                    editorActionsRef.current?.seekToTime(0);
                    appendLog(
                      'Movie Recap Studio',
                      `Sent ${newSegments.length} Recap script lines to Recap Subtitle Track (Original subtitles preserved untouched).`,
                      'success'
                    );
                  }}
                  onRecapRendered={(renderedMp4File, syncedSegments, meta) => {
                    if (recapSyncedSegments.length > 0) {
                      pushRecapUndoSnapshot(recapSyncedSegments);
                    }
                    const syncedSubtitleSegments =
                      mapRecapToSubtitleSegments(syncedSegments);
                    const remappedOrig = meta?.remappedOriginalSegments ?? [];
                    setRecapRemappedOriginalSegments(remappedOrig);
                    setRecapBurnedInSubtitles(Boolean(meta?.burnedInSubtitles));
                    setRecapSubtitleTrackView(
                      meta?.subtitleModeUsed === 'original_translated' &&
                        remappedOrig.length > 0
                        ? 'original_remapped'
                        : 'recap_script'
                    );
                    void handleSaveRenderedRecapOutput(
                      renderedMp4File,
                      syncedSubtitleSegments,
                      {
                        remappedOriginalSegments: remappedOrig,
                        burnedInSubtitles: Boolean(meta?.burnedInSubtitles),
                      }
                    );
                    editorActionsRef.current?.seekToTime(0);
                    appendLog(
                      'Movie Recap Studio',
                      `Loaded rendered Recap MP4 ("${renderedMp4File.name}") · ${
                        meta?.subtitleModeUsed === 'original_translated'
                          ? `${remappedOrig.length} remapped original translated subtitles burned in (1-Pass)`
                          : `${syncedSubtitleSegments.length} TTS-synced Recap subtitles`
                      } (Original Video & Original Subtitles preserved intact).`,
                      'success'
                    );
                  }}
                  onClearRecapOutputs={() => {
                    recapUndoStackRef.current = [];
                    setRecapUndoCount(0);
                    setRecapRemappedOriginalSegments([]);
                    setRecapBurnedInSubtitles(false);
                    setRecapSubtitleTrackView('recap_script');
                    void handleResetRecapOutputs();
                  }}
                  onSeekVideo={(timeSec) => {
                    editorActionsRef.current?.seekToTime(timeSec);
                  }}
                  onRecapSegmentsChange={handleRecapSegmentsChange}
                />
              }
            />
          }
          glossarySlot={
            <GlossaryDrawer
              uiLanguage={settings.uiLanguage}
              profiles={seriesProfiles}
              activeProfileId={activeProfileId}
              onSelectProfile={handleSelectProfile}
              onCreateProfile={handleCreateProfile}
              onRenameProfile={handleRenameProfile}
              onDeleteProfile={handleDeleteProfile}
              onUpdateEntries={handleUpdateGlossaryEntries}
              onImportProfileJson={handleImportProfileJson}
              onAutoExtractFromTranscript={handleAutoExtractGlossary}
              isExtractingGlossary={isExtractingGlossary}
              canAutoExtract={segments.length > 0 && !isProcessing}
            />
          }
        />
      </main>

      {/* Floating Bottom-Right AI Co-Pilot Drawer */}
      <SubtitleChatbot
        uiLanguage={settings.uiLanguage}
        genre={settings.genre}
        activeProfileName={activeProfile?.name || 'Default'}
        glossaryEntries={activeGlossaryEntries}
        segments={activeEditorSegments}
      />

      {/* Unified Header API Keys & Quota Modal */}
      <ApiKeysModal
        isOpen={apiKeysModalOpen}
        initialTab={apiKeysModalTab}
        onClose={() => setApiKeysModalOpen(false)}
        settings={settings}
        onSaveSettings={handleSaveSettings}
        onClearKeys={handleClearKeys}
      />

      {/* Unified Header Export Modal (.SRT / .ASS / Hardsub MP4) */}
      <ExportModal
        isOpen={exportModalOpen}
        initialTab={exportModalTab}
        onClose={() => setExportModalOpen(false)}
        uiLanguage={settings.uiLanguage}
        targetLanguage={settings.targetLanguage}
        slangMode={settings.slangMode}
        isEnglishSource={activeEpisodeSourceLang === 'en'}
        segments={activeEditorSegments}
        subtitleSegments={segments}
        recapSegments={availableRecapSubtitleSegments}
        selectedSegment={editorSelectedSegment}
        mediaFile={activePreviewFile}
        overlayMode={editorOverlayMode}
        overlayStyle={overlayStyle}
        onUpdateOverlayStyle={(partial) =>
          setOverlayStyle((prev) => ({ ...prev, ...partial }))
        }
        baseFileName={activeExportBaseFileName}
        srtStylingConfig={srtStylingConfig}
        videoDimensions={editorVideoDimensions}
        isProcessing={isProcessing}
        previewSourceMode={isRecapViewActive ? 'recap' : 'original'}
        onPauseVideo={() => editorActionsRef.current?.pauseVideo()}
        onRequestSelectVideo={() => {
          setExportModalOpen(false);
          editorActionsRef.current?.openVideoPicker();
        }}
        onAppendLog={appendLog}
        onDownloadPrimarySrt={activeDownloadPrimarySrt}
        onDownloadPerfectMyanmarSrt={activeDownloadPerfectMyanmarSrt}
        onDownloadSlangMyanmarSrt={activeDownloadSlangMyanmarSrt}
        onDownloadBilingualSrt={activeDownloadBilingualSrt}
        onDownloadEnglishSrt={activeDownloadEnglishSrt}
        onDownloadCustomStyledSrt={activeDownloadCustomStyledSrt}
        onDownloadCustomStyledAss={activeDownloadCustomStyledAss}
        onCopyCustomStyledSrt={activeCopyCustomStyledSrt}
        onOpenStyleHighlights={() => {
          setActiveLeftTab('style');
          setStyleSubTab('text_highlights');
          setIsLeftSlideOpen(true);
        }}
        onRenderStateChange={setHardsubRenderStatus}
        promoKit={promoKit}
        isGeneratingPromoKit={isGeneratingPromoKit}
        canGeneratePromoKit={canGeneratePromoKit}
        onGeneratePromoKit={() =>
          void handleGeneratePromoKit({
            preferRecap: previewSourceMode === 'recap',
            partNumber:
              activePreviewPartNumber && activePreviewPartNumber > 0
                ? activePreviewPartNumber
                : episodeSession?.parts.length === 1
                ? 1
                : undefined,
            totalParts: episodeSession?.parts.length,
          })
        }
        onRegeneratePromoKit={() =>
          void handleGeneratePromoKit({
            preferRecap: previewSourceMode === 'recap',
            regenerate: true,
            partNumber:
              activePreviewPartNumber && activePreviewPartNumber > 0
                ? activePreviewPartNumber
                : episodeSession?.parts.length === 1
                ? 1
                : undefined,
            totalParts: episodeSession?.parts.length,
          })
        }
        sourceMetadata={sourceMetadata}
        masterPromoLock={masterPromoLock}
        partNumber={
          activePreviewPartNumber && activePreviewPartNumber > 0
            ? activePreviewPartNumber
            : episodeSession?.parts.length === 1
            ? 1
            : undefined
        }
        totalParts={episodeSession?.parts.length}
        onUpdateMasterPromoLock={(patch) => void updateMasterPromoLock(patch)}
        onUpdateSourceMetadata={(patch) => void updateSourceMetadata(patch)}
        projectTitle={activeProjectName}
        projectScopeKey={activeProjectId}
        getPreviewCurrentTime={() => editorActionsRef.current?.getCurrentPlaybackTime?.() ?? 0}
        onSeekPreview={(sec) => editorActionsRef.current?.seekToTime(sec)}
      />
    </div>
  );
}
