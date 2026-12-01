import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  EpisodeContinuityMemory,
  EpisodeContinuityPromptContext,
  EpisodeOutputMode,
  EpisodePartItem,
  EpisodePartOutputRecord,
  EpisodePartPartialCheckpoint,
  EpisodePartStatus,
  EpisodeRemoteSourceConfig,
  EpisodeRenderPreset,
  EpisodeSessionState,
  EpisodeSourceType,
} from '../types/episode';
import {
  AppSettings,
  GlossaryEntry,
  LogLevel,
  MasterAnalysisCache,
  OverlayDisplayMode,
  OverlayStyleConfig,
  SrtStylingConfig,
  SubtitleSegment,
  getVideoFingerprint,
} from '../types/subtitle';
import type { RecapRenderSubtitleMode, RecapSegment } from '../types/recap';
import {
  DEFAULT_EPISODE_OVERLAP_SEC,
  DEFAULT_EPISODE_PART_DURATION_SEC,
  buildEpisodePartSchedule,
  createEmptyContinuityMemory,
  filterAndDeduplicatePartRecapBeats,
  filterAndDeduplicatePartSubtitles,
  formatEpisodeTimecode,
  updateRollingContinuityMemory,
} from '../utils/episodeOverlapEngine';
import {
  deleteEpisodeSessionOutputsFromIDB,
  loadEpisodePartOutputFromIDB,
  loadEpisodeSessionFromLocalStorage,
  loadEpisodeSessionFromWorkspace,
  saveEpisodePartOutputToIDB,
  saveEpisodeSessionToLocalStorage,
  saveEpisodeSessionToWorkspace,
} from '../utils/persistence';
import {
  acquirePipelineKeepAlive,
  releasePipelineKeepAlive,
} from '../utils/pipelineKeepAlive';
import {
  isBrowserZeroRamSliceableFile,
  sliceMp4PartZeroRam,
} from '../services/mp4SectionSlicer';
import {
  fetchRemoteVideoSection,
  splitUploadedVideoSection,
} from '../services/urlMediaService';
import { extractAndChunkAudio } from '../services/ffmpegService';
import { transcribeAudioChunksWithGroq } from '../services/groqService';
import {
  segmentsToVisualOcrCaptions,
  streamExtractOnScreenDialogueFromVideo,
} from '../services/visionOcrService';
import { mergeAudioAndVisualDialogue } from '../utils/dialogueMergeEngine';
import { translateSubtitlesInBatches } from '../services/geminiService';
import {
  generateRecapScriptStream,
  mapRecapToSubtitleSegments,
  renderRecapVideoStream,
  uploadVideoInChunks,
} from '../services/recapService';
import {
  loadGeminiKeysOrdered,
  loadGroqKeysOrdered,
  resetAllRouterCooldowns,
} from '../services/aiTaskRouter';
import {
  buildSrtContent,
  downloadSrtFile,
  filterSegmentsForMyanmarExport,
} from '../utils/srt';

const MAX_FALLBACK_UPLOAD_BYTES = 1350 * 1024 * 1024; // ~1.35 GB safe server /tmp ceiling for non-MP4 fallback

export const DEFAULT_EPISODE_RENDER_PRESET: EpisodeRenderPreset = {
  visualAnalysisMode: 'dense_storyboard',
  voice: 'my-MM-ThihaNeural',
  speed: 1.3,
  deliveryStyle: 'energetic',
  subtitleMode: 'original_translated',
  applyPermanentBlur: true,
  bgmFile: null,
  bgmVolume: 0.12,
  branding: {
    logoFile: null,
    logoPosition: 'top-right',
    logoScalePct: 11,
    logoOpacity: 0.78,
    channelHandle: '',
    aspectTemplate: 'original',
    topTitleText: '',
    bottomTagText: '',
  },
};

export interface UseEpisodeOrchestratorParams {
  projectId: string;
  settings: AppSettings;
  activeGlossaryEntries: GlossaryEntry[];
  srtStylingConfig: SrtStylingConfig;
  overlayStyle: OverlayStyleConfig;
  overlayMode: OverlayDisplayMode;
  renderPreset: EpisodeRenderPreset;
  appendLog: (stage: string, message: string, level?: LogLevel) => void;
  onUpdateMasterCache?: (
    patch: Partial<MasterAnalysisCache>,
    explicitFile?: File | null
  ) => void;
  onPreviewPartLoaded: (payload: {
    partNumber: number;
    partOutput: EpisodePartOutputRecord;
    renderedMp4File: File | null;
  }) => void;
}

function sanitizeBaseName(name: string): string {
  return (
    name
      .replace(/\.[^/.]+$/, '')
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
      .replace(/\s+/g, '_')
      .trim()
      .slice(0, 64) || 'episode'
  );
}

function makePartOutputKey(sessionId: string, partNumber: number): string {
  return `${sessionId}_part_${partNumber}`;
}

function sameEpisodePlan(
  prev: EpisodeSessionState | null,
  totalDurationSec: number,
  partDurationSec: number,
  identity: { url?: string; fileName?: string; fileSize?: number }
): boolean {
  if (!prev) return false;
  if (prev.partDurationSec !== partDurationSec) return false;
  if (Math.abs(prev.totalDurationSec - totalDurationSec) > 1.5) return false;
  if (identity.url) {
    return prev.sourceType === 'remote_url' && (prev.remoteConfig?.url || '') === identity.url;
  }
  return (
    prev.sourceFileName === (identity.fileName || '') &&
    prev.sourceFileSizeBytes === (identity.fileSize || 0)
  );
}

function sessionHasSavedOutput(session: EpisodeSessionState): boolean {
  return session.parts.some(
    (part) =>
      Boolean(part.hasSavedSubtitles) ||
      part.subtitleCount > 0 ||
      part.recapSegmentCount > 0 ||
      (part.renderedSizeBytes ?? 0) > 0
  );
}

function partStillNeeded(part: EpisodePartItem, mode: EpisodeOutputMode): boolean {
  if (part.status !== 'done') return true;
  const hasSubs = Boolean(part.hasSavedSubtitles) || part.subtitleCount > 0;
  const hasRecap = part.recapSegmentCount > 0 || (part.renderedSizeBytes ?? 0) > 0;
  if (mode === 'subtitle_only') return !hasSubs;
  if (mode === 'recap_only') return !hasRecap;
  return !(hasSubs && hasRecap);
}

function savedSubtitleSegments(record: EpisodePartOutputRecord | null | undefined): SubtitleSegment[] {
  if (!record) return [];
  if (record.subtitleData?.segments && record.subtitleData.segments.length > 0) {
    return record.subtitleData.segments;
  }
  return record.subtitles || [];
}

function savedRecapSegments(record: EpisodePartOutputRecord | null | undefined): RecapSegment[] {
  if (!record) return [];
  if (record.recapData?.segments && record.recapData.segments.length > 0) {
    return record.recapData.segments;
  }
  return record.recapSegments || [];
}

function isQuotaExhaustedError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err || '');
  if (msg.includes('GROQ_STT_INVALID_AUDIO') || msg.includes('invalid_media_file')) {
    return false;
  }
  return (
    msg.includes('STAGE_POOL_EXHAUSTED') ||
    /429|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(msg)
  );
}

function detectQuotaProviderLabel(errMsg: string, isMy: boolean): string {
  const lower = (errMsg || '').toLowerCase();
  if (lower.includes('[vision ocr') || lower.includes('qwen/qwen3.8') || lower.includes('gemini-3.6-flash')) {
    return isMy ? 'Vision OCR (Gemini / Groq Qwen)' : 'Vision OCR (Gemini / Groq Qwen)';
  }
  if (errMsg.includes('[Groq') || lower.includes('whisper-large-v3') || lower.includes('groq')) {
    return isMy ? 'Groq Audio STT' : 'Groq Audio STT';
  }
  return isMy ? 'Gemini API (ဘာသာပြန်/Recap)' : 'Gemini API (Translate/Recap)';
}

function isUserAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  const msg = String(err instanceof Error ? err.message : err);
  return msg === 'PIPELINE_PAUSED_BY_USER' || msg.includes('AbortError');
}

function trimVisualSceneLogToCut(sceneLog: string, maxLocalSec: number): string {
  if (!sceneLog.trim()) return '';
  const kept: string[] = [];
  for (const rawLine of sceneLog.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(
      /\[?\s*(\d+(?:\.\d+)?)s?\s*(?:[–—-]|to)\s*(\d+(?:\.\d+)?)s?\s*\]?/i
    );
    if (match) {
      const start = Number(match[1]) || 0;
      if (start > maxLocalSec + 1.0) continue;
    }
    kept.push(line);
  }
  return kept.join('\n');
}

function buildCombinedGlossaryContext(
  entries: GlossaryEntry[],
  characterNames: string[]
): { entries: GlossaryEntry[]; contextText: string } {
  const merged = [...entries];
  const existingOriginals = new Set(
    entries.map((e) => e.originalTerm.trim().toLowerCase()).filter(Boolean)
  );

  for (const name of characterNames) {
    const trimmed = name.trim();
    if (!trimmed) continue;
    if (!existingOriginals.has(trimmed.toLowerCase())) {
      existingOriginals.add(trimmed.toLowerCase());
      merged.push({
        id: `ep_char_${trimmed}`,
        originalTerm: trimmed,
        myanmarTranslation: trimmed,
        pronounNote: 'Established character from earlier episode parts',
      });
    }
  }

  const lines = merged
    .filter((g) => g.originalTerm.trim() && g.myanmarTranslation.trim())
    .map(
      (g) =>
        `${g.originalTerm.trim()} = ${g.myanmarTranslation.trim()}${
          g.pronounNote.trim() ? ` (${g.pronounNote.trim()})` : ''
        }`
    );

  return {
    entries: merged,
    contextText: lines.join('\n'),
  };
}

export function useEpisodeOrchestrator({
  projectId,
  settings,
  activeGlossaryEntries,
  srtStylingConfig,
  overlayStyle,
  overlayMode,
  renderPreset,
  appendLog,
  onUpdateMasterCache,
  onPreviewPartLoaded,
}: UseEpisodeOrchestratorParams) {
  const [session, setSession] = useState<EpisodeSessionState | null>(() =>
    loadEpisodeSessionFromLocalStorage(projectId)
  );

  const [hasLocalFileAttached, setHasLocalFileAttached] = useState<boolean>(false);
  const [activePreviewPartNumber, setActivePreviewPartNumber] = useState<number | null>(
    null
  );

  const sessionRef = useRef<EpisodeSessionState | null>(session);
  const localSourceFileRef = useRef<File | null>(null);
  const uploadedFallbackIdRef = useRef<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const pauseRequestedRef = useRef<boolean>(false);
  const isRunningRef = useRef<boolean>(false);
  const loadedProjectIdRef = useRef<string>(projectId);

  const settingsRef = useRef(settings);
  const glossaryRef = useRef(activeGlossaryEntries);
  const overlayStyleRef = useRef(overlayStyle);
  const overlayModeRef = useRef(overlayMode);
  const renderPresetRef = useRef(renderPreset);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);
  useEffect(() => {
    glossaryRef.current = activeGlossaryEntries;
  }, [activeGlossaryEntries]);
  useEffect(() => {
    overlayStyleRef.current = overlayStyle;
  }, [overlayStyle]);
  useEffect(() => {
    overlayModeRef.current = overlayMode;
  }, [overlayMode]);
  useEffect(() => {
    renderPresetRef.current = renderPreset;
  }, [renderPreset]);

  useEffect(() => {
    sessionRef.current = session;
    saveEpisodeSessionToLocalStorage(session, projectId);
    void saveEpisodeSessionToWorkspace(session, projectId);
  }, [projectId, session]);

  useEffect(() => {
    if (loadedProjectIdRef.current === projectId) return;
    loadedProjectIdRef.current = projectId;
    if (isRunningRef.current) {
      pauseRequestedRef.current = true;
      abortControllerRef.current?.abort();
    }
    localSourceFileRef.current = null;
    uploadedFallbackIdRef.current = null;
    setHasLocalFileAttached(false);
    setActivePreviewPartNumber(null);
    let cancelled = false;
    void (async () => {
      const fromWorkspace = await loadEpisodeSessionFromWorkspace(projectId);
      if (cancelled) return;
      setSession(fromWorkspace ?? loadEpisodeSessionFromLocalStorage(projectId));
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const updateSession = useCallback(
    (updater: (prev: EpisodeSessionState | null) => EpisodeSessionState | null) => {
      setSession((prev) => {
        const next = updater(prev);
        sessionRef.current = next;
        return next;
      });
    },
    []
  );

  const updatePartState = useCallback(
    (partNumber: number, patch: Partial<EpisodePartItem>) => {
      updateSession((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          updatedAt: new Date().toISOString(),
          parts: prev.parts.map((part) =>
            part.partNumber === partNumber ? { ...part, ...patch } : part
          ),
        };
      });
    },
    [updateSession]
  );

  /**
   * Initializes Smart 10-Minute Part Mode for a >10m Local File without loading it into RAM or IDB.
   */
  const startLocalFileEpisodeSession = useCallback(
    async (
      file: File,
      totalDurationSec: number,
      partDurationSec = DEFAULT_EPISODE_PART_DURATION_SEC
    ): Promise<EpisodeSessionState> => {
      if (isRunningRef.current) {
        pauseRequestedRef.current = true;
        abortControllerRef.current?.abort();
      }
      const previous = sessionRef.current;
      if (
        previous &&
        sameEpisodePlan(previous, totalDurationSec, partDurationSec, {
          fileName: file.name,
          fileSize: file.size,
        }) &&
        sessionHasSavedOutput(previous)
      ) {
        const kept: EpisodeSessionState = {
          ...previous,
          sourceTitle: sanitizeBaseName(file.name),
          sourceFileName: file.name,
          sourceFileSizeBytes: file.size,
          overlapSec: DEFAULT_EPISODE_OVERLAP_SEC,
          updatedAt: new Date().toISOString(),
        };
        localSourceFileRef.current = file;
        uploadedFallbackIdRef.current = null;
        setHasLocalFileAttached(true);
        updateSession(() => kept);
        return kept;
      }
      if (previous?.sessionId) {
        await deleteEpisodeSessionOutputsFromIDB(previous.sessionId);
      }

      const now = new Date().toISOString();
      const sessionId = `ep_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const parts = buildEpisodePartSchedule(
        totalDurationSec,
        partDurationSec,
        DEFAULT_EPISODE_OVERLAP_SEC
      );
      const sourceType: EpisodeSourceType = isBrowserZeroRamSliceableFile(file)
        ? 'local_mp4'
        : 'local_mkv';

      const newSession: EpisodeSessionState = {
        sessionId,
        projectId,
        sourceType,
        sourceTitle: sanitizeBaseName(file.name),
        sourceFileName: file.name,
        sourceFileSizeBytes: file.size,
        totalDurationSec,
        partDurationSec,
        overlapSec: DEFAULT_EPISODE_OVERLAP_SEC,
        outputMode: sessionRef.current?.outputMode || 'subtitle_only',
        autoNextEnabled: true,
        runState: 'idle',
        activePartIndex: -1,
        continuityMemory: createEmptyContinuityMemory(),
        parts,
        createdAt: now,
        updatedAt: now,
      };

      localSourceFileRef.current = file;
      uploadedFallbackIdRef.current = null;
      setHasLocalFileAttached(true);
      setActivePreviewPartNumber(null);
      updateSession(() => newSession);

      appendLog(
        'Smart Part Mode',
        settingsRef.current.uiLanguage === 'my'
          ? `"${file.name}" (${formatEpisodeTimecode(totalDurationSec)}) ကို ${parts.length} ပိုင်း (+5s ဘေးကင်းဇုန်) ခွဲ၍ Smart Episode Mode ဖွင့်လိုက်ပါပြီ။`
          : `Auto-enabled Smart Part Mode for "${file.name}" (${formatEpisodeTimecode(totalDurationSec)}) → ${parts.length} parts with 5s overlap.`,
        'success'
      );

      return newSession;
    },
    [appendLog, projectId, updateSession]
  );

  /**
   * Initializes Smart 10-Minute Part Mode for a >10m Remote Video URL without downloading the full movie.
   */
  const startRemoteUrlEpisodeSession = useCallback(
    async (
      remoteConfig: EpisodeRemoteSourceConfig,
      title: string,
      totalDurationSec: number,
      partDurationSec = DEFAULT_EPISODE_PART_DURATION_SEC
    ): Promise<EpisodeSessionState> => {
      if (isRunningRef.current) {
        pauseRequestedRef.current = true;
        abortControllerRef.current?.abort();
      }
      const previous = sessionRef.current;
      if (
        previous &&
        sameEpisodePlan(previous, totalDurationSec, partDurationSec, { url: remoteConfig.url }) &&
        sessionHasSavedOutput(previous)
      ) {
        const kept: EpisodeSessionState = {
          ...previous,
          sourceTitle: sanitizeBaseName(title),
          sourceFileName: `${sanitizeBaseName(title)}.mp4`,
          remoteConfig,
          overlapSec: DEFAULT_EPISODE_OVERLAP_SEC,
          updatedAt: new Date().toISOString(),
        };
        localSourceFileRef.current = null;
        uploadedFallbackIdRef.current = null;
        setHasLocalFileAttached(false);
        updateSession(() => kept);
        return kept;
      }
      if (previous?.sessionId) {
        await deleteEpisodeSessionOutputsFromIDB(previous.sessionId);
      }

      const now = new Date().toISOString();
      const sessionId = `ep_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const parts = buildEpisodePartSchedule(
        totalDurationSec,
        partDurationSec,
        DEFAULT_EPISODE_OVERLAP_SEC
      );

      const newSession: EpisodeSessionState = {
        sessionId,
        projectId,
        sourceType: 'remote_url',
        sourceTitle: sanitizeBaseName(title),
        sourceFileName: `${sanitizeBaseName(title)}.mp4`,
        sourceFileSizeBytes: 0,
        remoteConfig,
        totalDurationSec,
        partDurationSec,
        overlapSec: DEFAULT_EPISODE_OVERLAP_SEC,
        outputMode: sessionRef.current?.outputMode || 'subtitle_only',
        autoNextEnabled: true,
        runState: 'idle',
        activePartIndex: -1,
        continuityMemory: createEmptyContinuityMemory(),
        parts,
        createdAt: now,
        updatedAt: now,
      };

      localSourceFileRef.current = null;
      uploadedFallbackIdRef.current = null;
      setHasLocalFileAttached(false);
      setActivePreviewPartNumber(null);
      updateSession(() => newSession);

      appendLog(
        'Smart Part Mode',
        settingsRef.current.uiLanguage === 'my'
          ? `URL ဗီဒီယို "${title}" (${formatEpisodeTimecode(totalDurationSec)}) ကို ၁၀ မိနစ်အပိုင်း ${parts.length} ပိုင်းခွဲ၍ Section-by-Section Mode ဖွင့်လိုက်ပါပြီ (ဗီဒီယိုတစ်ကားလုံး ဒေါင်းလုဒ်ဆွဲရန် မလိုပါ)။`
          : `Auto-enabled Smart Part Mode for URL "${title}" (${formatEpisodeTimecode(totalDurationSec)}) → ${parts.length} parts (section-by-section fetch).`,
        'success'
      );

      return newSession;
    },
    [appendLog, projectId, updateSession]
  );

  const reattachLocalSourceFile = useCallback(
    (file: File) => {
      localSourceFileRef.current = file;
      uploadedFallbackIdRef.current = null;
      setHasLocalFileAttached(true);
      updateSession((prev) =>
        prev
          ? {
              ...prev,
              sourceFileName: file.name,
              sourceFileSizeBytes: file.size,
              sourceType: isBrowserZeroRamSliceableFile(file)
                ? 'local_mp4'
                : 'local_mkv',
              updatedAt: new Date().toISOString(),
            }
          : prev
      );
      appendLog(
        'Smart Part Mode',
        settingsRef.current.uiLanguage === 'my'
          ? `မူရင်းဖိုင် "${file.name}" ကို ပြန်လည်ချိတ်ဆက်ပြီးပါပြီ — ကျန်ရှိသော အပိုင်းများကို ဆက်လက်လုပ်ဆောင်နိုင်ပါပြီ။`
          : `Re-attached source file "${file.name}". You can resume remaining episode parts.`,
        'success'
      );
    },
    [appendLog, updateSession]
  );

  const changePartDuration = useCallback(
    (newPartDurationSec: number) => {
      if (isRunningRef.current) return;
      updateSession((prev) => {
        if (!prev) return prev;
        if (prev.parts.some((p) => p.status === 'done')) return prev;
        const nextParts = buildEpisodePartSchedule(
          prev.totalDurationSec,
          newPartDurationSec,
          prev.overlapSec
        );
        return {
          ...prev,
          partDurationSec: newPartDurationSec,
          parts: nextParts,
          updatedAt: new Date().toISOString(),
        };
      });
    },
    [updateSession]
  );

  const changeOutputMode = useCallback(
    (mode: EpisodeOutputMode) => {
      if (isRunningRef.current) return;
      updateSession((prev) =>
        prev
          ? { ...prev, outputMode: mode, updatedAt: new Date().toISOString() }
          : prev
      );
    },
    [updateSession]
  );

  const toggleAutoNext = useCallback(
    (enabled: boolean) => {
      updateSession((prev) =>
        prev
          ? { ...prev, autoNextEnabled: enabled, updatedAt: new Date().toISOString() }
          : prev
      );
    },
    [updateSession]
  );

  const updateContinuityMemory = useCallback(
    (patch: Partial<EpisodeContinuityMemory>) => {
      updateSession((prev) =>
        prev
          ? {
              ...prev,
              continuityMemory: {
                ...prev.continuityMemory,
                ...patch,
              },
              updatedAt: new Date().toISOString(),
            }
          : prev
      );
    },
    [updateSession]
  );

  const clearEpisodeSession = useCallback(async () => {
    if (isRunningRef.current) {
      pauseRequestedRef.current = true;
      abortControllerRef.current?.abort();
    }
    const existingId = sessionRef.current?.sessionId;
    localSourceFileRef.current = null;
    uploadedFallbackIdRef.current = null;
    setHasLocalFileAttached(false);
    setActivePreviewPartNumber(null);
    updateSession(() => null);
    if (existingId) {
      await deleteEpisodeSessionOutputsFromIDB(existingId);
    }
  }, [updateSession]);

  /**
   * Core Single-Part End-to-End Pipeline:
   * Slice/Fetch → Audio STT (Groq+VAD) → 1-Pass Vision OCR+SceneLog → Burmese Translation →
   * 30s Overlap Clean Cut & De-Dup → Burmese Recap Script (with Continuity) → Recap MP4 Render (0% orig audio) → IDB Save.
   */
  const runPartInternal = useCallback(
    async (
      partNumber: number,
      signal: AbortSignal,
      forceFresh = false
    ): Promise<'done' | 'paused' | 'quota_paused' | 'error'> => {
      const currentSession = sessionRef.current;
      if (!currentSession) return 'error';

      const part = currentSession.parts.find((p) => p.partNumber === partNumber);
      if (!part) return 'error';

      const isMy = settingsRef.current.uiLanguage === 'my';
      const isFirstPart = partNumber === 1;
      const isFinalPart = partNumber === currentSession.parts.length;
      const totalParts = currentSession.parts.length;
      const preset = renderPresetRef.current;
      const curSettings = settingsRef.current;
      const outputMode: EpisodeOutputMode =
        currentSession.outputMode || 'subtitle_and_recap';
      const needsRecap = outputMode !== 'subtitle_only';
      const needsSubtitleTranslation = outputMode !== 'recap_only';
      const outputKey = makePartOutputKey(currentSession.sessionId, partNumber);

      // Hydrate mid-part checkpoint from IndexedDB so Resume never re-burns completed STT/Vision/Translate/Recap quota!
      const existingRecord = await loadEpisodePartOutputFromIDB(outputKey).catch(() => null);
      let savedRecord: EpisodePartOutputRecord | null = existingRecord;
      let checkpoint: EpisodePartPartialCheckpoint =
        !forceFresh && existingRecord?.partialCheckpoint
          ? { ...existingRecord.partialCheckpoint }
          : {
              actualSliceStartSec: part.actualSliceStartSec ?? part.sliceStartSec,
              savedAt: new Date().toISOString(),
            };
      let latestCheckpointSummary = part.checkpointSummary || '';

      const persistPartialCheckpoint = async (
        nextPatch: Partial<EpisodePartPartialCheckpoint>,
        summaryLabel?: string,
        extraRecord?: Partial<EpisodePartOutputRecord>
      ) => {
        checkpoint = {
          ...checkpoint,
          ...nextPatch,
          savedAt: new Date().toISOString(),
        };
        if (summaryLabel !== undefined) {
          latestCheckpointSummary = summaryLabel;
          updatePartState(partNumber, { checkpointSummary: summaryLabel });
        }
        const priorSubtitles = savedSubtitleSegments(savedRecord);
        const priorRecap = savedRecapSegments(savedRecord);
        const wroteSubtitles = Array.isArray(extraRecord?.subtitles);
        const wroteRecap = Array.isArray(extraRecord?.recapSegments);
        const nextSubtitles = wroteSubtitles ? extraRecord?.subtitles || [] : priorSubtitles;
        const nextRecap = wroteRecap
          ? extraRecord?.recapSegments || []
          : checkpoint.recapSegments ?? priorRecap;
        const draftRecord: EpisodePartOutputRecord = {
          key: outputKey,
          sessionId: currentSession.sessionId,
          partNumber,
          renderedMp4File: extraRecord?.renderedMp4File ?? savedRecord?.renderedMp4File ?? null,
          sourcePartFile: extraRecord?.sourcePartFile ?? savedRecord?.sourcePartFile ?? null,
          subtitles: nextSubtitles,
          recapSegments: nextRecap,
          subtitleData: {
            segments: nextSubtitles,
            srtReady: nextSubtitles.length > 0,
          },
          recapData: {
            segments: nextRecap,
            voiceoverReady: nextRecap.length > 0 || Boolean(savedRecord?.recapData?.voiceoverReady),
            recapVideoReady: Boolean(
              (extraRecord?.renderedMp4File ?? savedRecord?.renderedMp4File) ||
                savedRecord?.recapData?.recapVideoReady
            ),
          },
          recapSyncedSegments:
            extraRecord?.recapSyncedSegments ?? savedRecord?.recapSyncedSegments ?? [],
          remappedOriginalSegments:
            extraRecord?.remappedOriginalSegments ??
            savedRecord?.remappedOriginalSegments ??
            [],
          subtitleModeUsed: extraRecord?.subtitleModeUsed ?? preset.subtitleMode,
          burnedInSubtitles: extraRecord?.burnedInSubtitles ?? savedRecord?.burnedInSubtitles ?? false,
          renderedDurationSec:
            extraRecord?.renderedDurationSec ?? savedRecord?.renderedDurationSec ?? 0,
          actualCutSec:
            extraRecord?.actualCutSec ?? part.actualCutSec ?? part.nominalEndSec,
          partialCheckpoint: checkpoint,
          savedAt: new Date().toISOString(),
        };
        savedRecord = draftRecord;
        try {
          await saveEpisodePartOutputToIDB(draftRecord);
        } catch {
          // Best-effort incremental checkpoint save
        }
      };

      const setStage = (status: EpisodePartStatus, pct: number, msg: string) => {
        updatePartState(partNumber, {
          status,
          stageProgressPct: Math.max(0, Math.min(100, Math.round(pct))),
          stageMessage: msg,
          errorMessage: undefined,
        });
      };

      const checkAbort = () => {
        if (signal.aborted || pauseRequestedRef.current) {
          throw new DOMException('Aborted', 'AbortError');
        }
      };

      try {
        checkAbort();

        // --------------------------------------------------------------------
        // STEP 1: ZERO-RAM SLICE (LOCAL) OR SECTION FETCH (REMOTE URL) [0-15%]
        // Skip downloading/slicing on Stage 3 resume when STT (and needed Vision/Recap) are already cached.
        // --------------------------------------------------------------------
        const wantsVisionForMode = curSettings.enableVisionOcr === true;
        const needsPartMediaFile =
          !checkpoint.audioCompleted ||
          (wantsVisionForMode && !checkpoint.visualCompleted) ||
          needsRecap;

        let partFile: File | null = savedRecord?.sourcePartFile ?? null;
        let actualSliceStartSec =
          checkpoint.audioCompleted && Number.isFinite(checkpoint.actualSliceStartSec)
            ? checkpoint.actualSliceStartSec
            : part.sliceStartSec;

        if (!partFile && !needsPartMediaFile) {
          setStage(
            'slicing',
            15,
            isMy
              ? `Part ${partNumber}/${totalParts}: ♻️ STT ပြီးစီးပြီးသားဖြစ်၍ Video ထပ်မဆွဲဘဲ Stage 3 မှ ဆက်လက်လုပ်ဆောင်နေသည်...`
              : `Part ${partNumber}/${totalParts}: Skipping video fetch — resuming Stage 3 from saved STT checkpoint...`
          );
          appendLog(
            `Part ${partNumber}`,
            'Skipped remote/local video section fetch (STT already completed; Stage 3 resume needs text only).',
            'info'
          );
        } else if (!partFile && currentSession.sourceType !== 'remote_url') {
          setStage(
            'slicing',
            4,
            isMy
              ? `Part ${partNumber}/${totalParts}: ${formatEpisodeTimecode(part.sliceStartSec)}–${formatEpisodeTimecode(part.sliceEndSec)} အပိုင်းကို ဖြတ်ထုတ်နေသည်...`
              : `Part ${partNumber}/${totalParts}: Extracting ${formatEpisodeTimecode(part.sliceStartSec)}–${formatEpisodeTimecode(part.sliceEndSec)}...`
          );
          const sourceFile = localSourceFileRef.current;
          if (!sourceFile) {
            throw new Error(
              isMy
                ? 'မူရင်းဗီဒီယိုဖိုင်ကို Browser ထဲတွင် ပြန်လည်ချိတ်ဆက်ရန် လိုအပ်ပါသည် (အပေါ်ရှိ ဖိုင်ပြန်ချိတ် ခလုတ်ကို နှိပ်ပါ)။'
                : 'Original local video file must be re-attached before processing this part.'
            );
          }

          let slicedZeroRam: File | null = null;
          if (isBrowserZeroRamSliceableFile(sourceFile)) {
            try {
              const sliceRes = await sliceMp4PartZeroRam(sourceFile, {
                startSec: part.sliceStartSec,
                endSec: part.sliceEndSec,
                partNumber,
                signal,
                onProgress: (pct, msg) => setStage('slicing', 3 + pct * 0.11, msg),
              });
              slicedZeroRam = sliceRes.file;
              if (!checkpoint.audioCompleted) {
                actualSliceStartSec = sliceRes.actualSliceStartSec;
              }
              appendLog(
                `Part ${partNumber}`,
                `Zero-RAM MP4 sliced ${(sliceRes.file.size / (1024 * 1024)).toFixed(1)} MB (${formatEpisodeTimecode(
                  sliceRes.actualSliceStartSec
                )}–${formatEpisodeTimecode(sliceRes.actualSliceEndSec)}).`,
                'success'
              );
            } catch (zeroRamErr) {
              if (isUserAbortError(zeroRamErr)) throw zeroRamErr;
              appendLog(
                `Part ${partNumber}`,
                `Zero-RAM MP4 slicer fallback triggered (${
                  zeroRamErr instanceof Error ? zeroRamErr.message : String(zeroRamErr)
                }) — switching to server FFmpeg slicer...`,
                'warn'
              );
            }
          }

          if (slicedZeroRam) {
            partFile = slicedZeroRam;
          } else {
            if (sourceFile.size > MAX_FALLBACK_UPLOAD_BYTES) {
              throw new Error(
                isMy
                  ? `ဤဖိုင် (${(sourceFile.size / (1024 * 1024 * 1024)).toFixed(2)} GB) သည် Standard MP4 (H.264/AAC) မဟုတ်သဖြင့် Zero-RAM ဖြတ်ထုတ်၍ မရပါ။ MP4 အဖြစ် Remux လုပ်ပြီး ပြန်ရွေးပေးပါ။`
                  : `File (${(sourceFile.size / (1024 * 1024 * 1024)).toFixed(2)} GB) is not a Zero-RAM sliceable MP4 and exceeds the 1.35 GB server fallback ceiling. Please remux to MP4 first.`
              );
            }
            let uploadId = uploadedFallbackIdRef.current || currentSession.serverUploadId || null;
            if (!uploadId) {
              uploadId = await uploadVideoInChunks(
                sourceFile,
                (upPct, upMsg) => setStage('slicing', 3 + upPct * 0.07, upMsg),
                signal
              );
              uploadedFallbackIdRef.current = uploadId;
              updateSession((prev) =>
                prev ? { ...prev, serverUploadId: uploadId || undefined } : prev
              );
            }
            const splitRes = await splitUploadedVideoSection({
              uploadId,
              startSec: part.sliceStartSec,
              durationSec: Math.max(15, part.sliceEndSec - part.sliceStartSec),
              partNumber,
              signal,
              onProgress: (msg, pct) => setStage('slicing', 10 + (pct ?? 50) * 0.04, msg),
            });
            partFile = splitRes.mediaFile;
          }
        } else if (!partFile) {
          setStage(
            'slicing',
            4,
            isMy
              ? `Part ${partNumber}/${totalParts}: ${formatEpisodeTimecode(part.sliceStartSec)}–${formatEpisodeTimecode(part.sliceEndSec)} အပိုင်းကို ဆွဲထုတ်နေသည်...`
              : `Part ${partNumber}/${totalParts}: Extracting ${formatEpisodeTimecode(part.sliceStartSec)}–${formatEpisodeTimecode(part.sliceEndSec)}...`
          );
          if (!currentSession.remoteConfig?.url) {
            throw new Error('Missing remote video URL for Smart Episode session.');
          }
          const fetchRes = await fetchRemoteVideoSection({
            url: currentSession.remoteConfig.url,
            startSec: part.sliceStartSec,
            durationSec: Math.max(15, part.sliceEndSec - part.sliceStartSec),
            partNumber,
            preferredResolution: currentSession.remoteConfig.preferredResolution,
            cookiesText: currentSession.remoteConfig.cookiesText || undefined,
            bilibiliSessdata: currentSession.remoteConfig.bilibiliSessdata || undefined,
            cookiesFromBrowser: currentSession.remoteConfig.cookiesFromBrowser,
            signal,
            onProgress: (msg, pct) => setStage('slicing', 3 + (pct ?? 30) * 0.11, msg),
          });
          partFile = fetchRes.mediaFile;
        }

        checkpoint.actualSliceStartSec = actualSliceStartSec;
        checkAbort();

        // --------------------------------------------------------------------
        // STEP 2A: AUDIO STT (GROQ WHISPER) WITH CHECKPOINT RESUME [15-34%]
        // --------------------------------------------------------------------
        let rawAudioSegments: SubtitleSegment[] = [];
        if (checkpoint.audioCompleted && Array.isArray(checkpoint.rawAudioSegments)) {
          rawAudioSegments = checkpoint.rawAudioSegments;
          setStage(
            'subtitling',
            34,
            isMy
              ? `Part ${partNumber}/${totalParts}: ♻️ သိမ်းထားပြီးသား Audio STT (${rawAudioSegments.length} ကြောင်း) ပြန်သုံးနေသည်...`
              : `Part ${partNumber}/${totalParts}: Reusing saved Audio STT checkpoint (${rawAudioSegments.length} lines)...`
          );
          appendLog(
            `Part ${partNumber} · STT`,
            `Resumed saved Audio STT checkpoint (${rawAudioSegments.length} lines · 0 Groq quota spent).`,
            'success'
          );
        } else {
          setStage(
            'subtitling',
            16,
            isMy
              ? `Part ${partNumber}/${totalParts}: အသံထုတ်ယူပြီး Groq Whisper STT ဖတ်နေသည်...`
              : `Part ${partNumber}/${totalParts}: Extracting audio & running Groq Whisper STT...`
          );

          if (!partFile) {
            throw new Error(`Missing media file for Part ${partNumber} audio extraction.`);
          }
          const audioChunks = await extractAndChunkAudio(
            partFile,
            (msg, level) => appendLog(`Part ${partNumber} · Audio`, msg, level),
            (pct, sub) => setStage('subtitling', 15 + pct * 0.07, sub),
            Math.min(900, Math.max(300, Math.ceil(part.sliceEndSec - actualSliceStartSec + 60)))
          );

          checkAbort();

          rawAudioSegments = await transcribeAudioChunksWithGroq(
            audioChunks,
            curSettings.groqApiKey,
            curSettings.whisperModel,
            (msg, level) => appendLog(`Part ${partNumber} · STT`, msg, level),
            (pct, sub) => setStage('subtitling', 22 + pct * 0.12, sub),
            {
              shouldAbort: () => signal.aborted || pauseRequestedRef.current,
              interChunkDelaySeconds: curSettings.chunkCooldownSeconds ?? 4,
              groqApiKeyPool: curSettings.groqApiKeyPool,
              glossaryEntries: glossaryRef.current,
            }
          );

          await persistPartialCheckpoint(
            {
              actualSliceStartSec,
              rawAudioSegments,
              audioCompleted: true,
            },
            `✓ STT (${rawAudioSegments.length})`,
            !needsRecap && partFile && partFile.size <= 160 * 1024 * 1024
              ? { sourcePartFile: partFile }
              : undefined
          );
        }

        checkAbort();

        // --------------------------------------------------------------------
        // STEP 2B: QUOTA-SMART 1-PASS VISION OCR / SCENE LOG WITH SHEET CHECKPOINTS [34-52%]
        // --------------------------------------------------------------------
        let visualOcrSegments: SubtitleSegment[] = checkpoint.visualOcrSegments || [];
        let visualSceneLog = checkpoint.visualSceneLog || '';

        if (wantsVisionForMode) {
          if (checkpoint.visualCompleted) {
            setStage(
              'subtitling',
              52,
              isMy
                ? `Part ${partNumber}/${totalParts}: ♻️ သိမ်းထားပြီးသား Vision OCR/Scene Log ပြန်သုံးနေသည်...`
                : `Part ${partNumber}/${totalParts}: Reusing saved Vision OCR/Scene Log checkpoint...`
            );
            appendLog(
              `Part ${partNumber} · Vision`,
              `Resumed saved Vision checkpoint (${visualOcrSegments.length} OCR lines · 0 extra Vision quota spent).`,
              'success'
            );
          } else {
            const isOcrPriority = Boolean(curSettings.enableVisionOcr);
            // Quota-Smart frame sampling:
            // - OCR ON: 2.0s silent / 2.5s dialogue (~42 sheets max per 10m part)
            // - Recap Scene Log only (OCR OFF): 3.5s silent / 4.5s dialogue
            const silentIntervalSec = isOcrPriority ? 2.0 : 3.5;
            const dialogueIntervalSec = isOcrPriority ? 2.5 : 4.5;

            setStage(
              'subtitling',
              35,
              isMy
                ? `Part ${partNumber}/${totalParts}: 1-Pass Vision ${
                    isOcrPriority ? 'OCR & Scene Log' : 'Scene Log (Quota-Smart)'
                  } ဖတ်ရှုနေသည်...`
                : `Part ${partNumber}/${totalParts}: Running 1-Pass Vision ${
                    isOcrPriority ? 'OCR & Scene Log' : 'Scene Log (Quota-Smart)'
                  }...`
            );

            try {
              if (!partFile) {
                throw new Error(`Missing media file for Part ${partNumber} Vision scan.`);
              }
              const visionRes = await streamExtractOnScreenDialogueFromVideo(
                partFile,
                {
                  audioSegments: rawAudioSegments,
                  silentIntervalSec,
                  dialogueIntervalSec,
                  maxWidth: 640,
                  startAfterSec: checkpoint.visualLastScannedSec,
                  signal,
                },
                {
                  auto6PanelGrid: true,
                  intervalSec: isOcrPriority ? 2.25 : 4.0,
                  geminiApiKey: curSettings.geminiApiKey,
                  geminiApiKeyPool: curSettings.geminiApiKeyPool,
                  groqApiKey: curSettings.groqApiKey,
                  groqApiKeyPool: curSettings.groqApiKeyPool,
                  existingCaptions:
                    visualOcrSegments.length > 0
                      ? segmentsToVisualOcrCaptions(visualOcrSegments)
                      : undefined,
                  existingSceneLog: visualSceneLog || undefined,
                  onSheetCompleted: (partial) => {
                    visualOcrSegments = partial.visualOcrSegments;
                    visualSceneLog = partial.visualSceneLog;
                    void persistPartialCheckpoint(
                      {
                        visualOcrSegments: partial.visualOcrSegments,
                        visualSceneLog: partial.visualSceneLog,
                        visualLastScannedSec: partial.lastScannedSec,
                      },
                      `✓ STT · Vision ${partial.completedSheets}/${partial.totalSheets}`
                    );
                  },
                  shouldAbort: () => signal.aborted || pauseRequestedRef.current,
                  signal,
                  onLog: (msg, level) => appendLog(`Part ${partNumber} · Vision`, msg, level),
                  onProgress: (pct, sub) =>
                    setStage('subtitling', 35 + pct * 0.17, sub || `Vision OCR ${pct}%`),
                }
              );
              visualOcrSegments = visionRes.visualOcrSegments;
              visualSceneLog = visionRes.visualSceneLog || '';
              const visionTooManyFailed =
                visionRes.contactSheetsCount > 0 &&
                (visionRes.succeededSheets === 0 ||
                  visionRes.failedSheets / visionRes.contactSheetsCount > 0.3);
              await persistPartialCheckpoint(
                {
                  visualOcrSegments,
                  visualSceneLog,
                  visualCompleted: !visionTooManyFailed,
                },
                visionTooManyFailed ? `✓ STT · ⚠ Vision Partial` : `✓ STT · ✓ Vision`
              );
              appendLog(
                `Part ${partNumber} · Vision`,
                visionTooManyFailed
                  ? `Vision OCR ပြီးစီး (မပြည့်စုံပါ): ${visionRes.succeededSheets}/${visionRes.contactSheetsCount} sheets အောင်မြင်, Floating captions ${visionRes.captions.length} ခု တွေ့ရှိ (Failed: ${visionRes.failedSheets} > 30% — Resume ဖြင့် ဆက်ဖတ်နိုင်ပါသည်)`
                  : `Vision OCR ပြီးစီး: ${visionRes.succeededSheets}/${visionRes.contactSheetsCount} sheets အောင်မြင်, Floating captions ${visionRes.captions.length} ခု တွေ့ရှိ (Failed: ${visionRes.failedSheets})`,
                visionTooManyFailed ? 'warn' : visionRes.captions.length > 0 ? 'success' : 'info'
              );
              const fullSourceFile = localSourceFileRef.current;
              if (fullSourceFile && onUpdateMasterCache) {
                onUpdateMasterCache(
                  {
                    videoFingerprint: getVideoFingerprint(fullSourceFile),
                    videoName: fullSourceFile.name,
                    audioSegments: rawAudioSegments,
                    visualOcrSegments,
                    visualOcrScanned: !visionTooManyFailed,
                    visualOcrError: visionTooManyFailed
                      ? `Part ${partNumber}: ${visionRes.succeededSheets}/${visionRes.contactSheetsCount} sheets succeeded`
                      : undefined,
                    ...(visualSceneLog
                      ? { visualSceneLog, visualSceneLogMode: 'unified_ocr_6panel' }
                      : {}),
                  },
                  fullSourceFile
                );
              }
            } catch (visionErr) {
              if (isUserAbortError(visionErr)) {
                throw visionErr;
              }
              const visionErrMsg =
                visionErr instanceof Error ? visionErr.message : String(visionErr);
              if (Boolean(curSettings.enableVisionOcr) && isQuotaExhaustedError(visionErr)) {
                throw visionErr;
              }
              appendLog(
                `Part ${partNumber} · Vision`,
                !curSettings.enableVisionOcr && isQuotaExhaustedError(visionErr)
                  ? `Optional Vision Scene Scan တွင် Quota ပြည့်နေသဖြင့် ကျော်လွန်ပြီး ${
                      needsRecap ? 'SRT Ground-Truth Recap' : 'Audio STT'
                    } ဖြင့် ဆက်လက်လုပ်ဆောင်ပါမည် (${visionErrMsg.slice(0, 140)})။`
                  : `Vision OCR အမှားကြောင့် ကျော်လွန်ခဲ့သည် (${visionErrMsg}) — Audio STT ဖြင့် ဆက်လက်လုပ်ဆောင်ပါမည်။`,
                'warn'
              );
              if (!curSettings.enableVisionOcr) {
                await persistPartialCheckpoint({
                  visualCompleted: true,
                });
              }
            }
          }
        }

        checkAbort();

        const mergedSource =
          visualOcrSegments.length > 0
            ? mergeAudioAndVisualDialogue(
                rawAudioSegments,
                segmentsToVisualOcrCaptions(visualOcrSegments)
              ).mergedSegments
            : rawAudioSegments;

        const latestSession = sessionRef.current || currentSession;
        const { entries: combinedGlossaryEntries, contextText: combinedGlossaryText } =
          buildCombinedGlossaryContext(
            glossaryRef.current,
            latestSession.continuityMemory.characterNames
          );

        // --------------------------------------------------------------------
        // STEP 2C: BURMESE SUBTITLE TRANSLATION WITH BATCH CHECKPOINTS [52-68% or 52-96% in Subtitle-Only]
        // --------------------------------------------------------------------
        let translatedSegments: SubtitleSegment[] = mergedSource;
        const translateStartPct = 54;
        const translateSpanPct = needsRecap ? 14 : 42;

        if (needsSubtitleTranslation && mergedSource.length > 0) {
          if (
            checkpoint.translationCompleted &&
            Array.isArray(checkpoint.translatedSegments) &&
            checkpoint.translatedSegments.length > 0
          ) {
            translatedSegments = checkpoint.translatedSegments;
            setStage(
              'subtitling',
              translateStartPct + translateSpanPct,
              isMy
                ? `Part ${partNumber}/${totalParts}: ♻️ သိမ်းထားပြီးသား မြန်မာစာတန်းထိုး (${translatedSegments.length} ကြောင်း) ပြန်သုံးနေသည်...`
                : `Part ${partNumber}/${totalParts}: Reusing saved Burmese subtitles (${translatedSegments.length} lines)...`
            );
            appendLog(
              `Part ${partNumber} · Translate`,
              `Resumed saved Burmese translation checkpoint (${translatedSegments.length} lines · 0 Gemini quota spent).`,
              'success'
            );
          } else {
            const initialTranslateSeed =
              Array.isArray(checkpoint.translatedSegments) &&
              checkpoint.translatedSegments.length === mergedSource.length
                ? checkpoint.translatedSegments
                : mergedSource;

            setStage(
              'subtitling',
              translateStartPct,
              isMy
                ? `Part ${partNumber}/${totalParts}: မြန်မာစာတန်းထိုး (${initialTranslateSeed.length} ကြောင်း) ဘာသာပြန်နေသည်...`
                : `Part ${partNumber}/${totalParts}: Translating ${initialTranslateSeed.length} subtitle lines...`
            );

            translatedSegments = await translateSubtitlesInBatches(
              initialTranslateSeed,
              curSettings.geminiModel,
              curSettings.genre,
              curSettings.slangMode,
              curSettings.targetLanguage,
              (msg, level) => appendLog(`Part ${partNumber} · Translate`, msg, level),
              (pct, sub) =>
                setStage(
                  'subtitling',
                  translateStartPct + (pct / 100) * translateSpanPct,
                  sub
                ),
              (updatedSegs) => {
                const doneLines = updatedSegs.filter((s) =>
                  Boolean((s.perfectBurmeseText || s.burmeseText || '').trim())
                ).length;
                void persistPartialCheckpoint(
                  { translatedSegments: updatedSegs },
                  `✓ STT · Subs ${doneLines}/${updatedSegs.length}`
                );
              },
              {
                onlyUntranslated: true,
                glossaryEntries: combinedGlossaryEntries,
                visualSceneLog: visualSceneLog || undefined,
                shouldAbort: () => signal.aborted || pauseRequestedRef.current,
                interChunkDelaySeconds: curSettings.chunkCooldownSeconds ?? 4,
                batchSize: curSettings.geminiBatchSize,
              }
            );
          }
        }

        checkAbort();

        // Keep the full extracted slice (for example 5:05), including the 5s overlap tail.
        const actualCutSec = Number(part.sliceEndSec.toFixed(2));

        // Resolve previous part's cut point so leading overlap is strictly de-duplicated
        const prevPart = latestSession.parts.find(
          (p) => p.partNumber === partNumber - 1
        );
        const prevCutSec = isFirstPart
          ? 0
          : prevPart?.actualCutSec ??
            latestSession.continuityMemory.lastCutSec ??
            part.nominalStartSec;

        const cleanSubtitles = filterAndDeduplicatePartSubtitles({
          localSegments: translatedSegments,
          actualSliceStartSec,
          prevCutSec,
          partCutSec: actualCutSec,
          isFirstPart,
          isFinalPart,
          prevEndingTexts: latestSession.continuityMemory.lastPartEndingSubtitles,
        });

        const exportSubtitleMode =
          curSettings.targetLanguage === 'bilingual'
            ? ('bilingual' as const)
            : curSettings.slangMode
            ? ('slang_myanmar' as const)
            : ('perfect_myanmar' as const);
        const exportSafeSubtitles = filterSegmentsForMyanmarExport(
          cleanSubtitles,
          exportSubtitleMode,
          curSettings.slangMode
        );

        // Immediately persist completed subtitles to IDB so SRT download works even if Recap pauses later!
        if (needsSubtitleTranslation) {
          await persistPartialCheckpoint(
            {
              translatedSegments,
              translationCompleted: true,
            },
            `✓ Subtitles (${exportSafeSubtitles.length})`,
            {
              subtitles: exportSafeSubtitles,
              actualCutSec,
            }
          );
          updatePartState(partNumber, {
            hasSavedSubtitles: exportSafeSubtitles.length > 0,
            subtitleCount: exportSafeSubtitles.length,
            actualSliceStartSec,
            actualCutSec,
          });
        }

        const maxLocalCutSec = Math.max(5, actualCutSec - actualSliceStartSec);
        const trimmedSceneLog = trimVisualSceneLogToCut(visualSceneLog, maxLocalCutSec);

        // --------------------------------------------------------------------
        // STEP 3 & 4: RECAP SCRIPT + MP4 RENDER (SKIPPED IN SUBTITLE-ONLY MODE)
        // --------------------------------------------------------------------
        let cleanRecapSegments: RecapSegment[] = [];
        let recapCharacterNames: string[] = [];
        let renderedMp4File: File | null = null;
        let recapSyncedSegments: SubtitleSegment[] = [];
        let remappedOriginalSegments: SubtitleSegment[] = [];
        let burnedInSubtitles = false;
        let subtitleModeUsed: RecapRenderSubtitleMode = preset.subtitleMode;
        let renderedDurationSec = 0;

        if (needsRecap) {
          let rawRecapSegments: RecapSegment[] = checkpoint.recapSegments || [];
          recapCharacterNames = checkpoint.recapCharacterNames || [];

          if (checkpoint.recapCompleted && rawRecapSegments.length > 0) {
            setStage(
              'scripting',
              84,
              isMy
                ? `Part ${partNumber}/${totalParts}: ♻️ သိမ်းထားပြီးသား Recap Script (${rawRecapSegments.length} beats) ပြန်သုံးနေသည်...`
                : `Part ${partNumber}/${totalParts}: Reusing saved Recap Script (${rawRecapSegments.length} beats)...`
            );
          } else {
            setStage(
              'scripting',
              70,
              isMy
                ? `Part ${partNumber}/${totalParts}: ဇာတ်လမ်းအဆက်အစပ်ထိန်း၍ Movie Recap Script ရေးသားနေသည်...`
                : `Part ${partNumber}/${totalParts}: Writing Burmese Movie Recap script with continuity...`
            );

            if (!partFile) {
              throw new Error(`Missing media file for Part ${partNumber} Recap generation.`);
            }
            const partMasterCache: MasterAnalysisCache = {
              videoFingerprint: getVideoFingerprint(partFile),
              videoName: partFile.name,
              durationSec: Math.max(1, part.sliceEndSec - actualSliceStartSec),
              updatedAt: Date.now(),
              audioSegments: rawAudioSegments,
              visualOcrSegments,
              visualOcrScanned: true,
              visualSceneLog: trimmedSceneLog || undefined,
              visualSceneLogMode: trimmedSceneLog ? 'unified_ocr_6panel' : undefined,
            };

            const continuityPromptContext: EpisodeContinuityPromptContext = {
              partNumber,
              totalParts,
              rollingStorySummary: latestSession.continuityMemory.rollingStorySummary,
              characterNames: latestSession.continuityMemory.characterNames,
              previousEndingBeats: latestSession.continuityMemory.lastEndingBeats,
            };

            const recapScriptRes = await generateRecapScriptStream({
              videoFile: partFile,
              workspaceSegments: cleanSubtitles,
              masterAnalysisCache: partMasterCache,
              visualAnalysisMode:
                trimmedSceneLog ||
                (preset.visualAnalysisMode !== 'srt_only' &&
                  (loadGeminiKeysOrdered().length > 0 ||
                    Boolean(curSettings.geminiApiKey?.trim()) ||
                    loadGroqKeysOrdered().length > 0 ||
                    Boolean(curSettings.groqApiKey?.trim())))
                  ? 'dense_storyboard'
                  : 'srt_only',
              startFromChunkIndex: checkpoint.recapCompletedChunks || 0,
              initialSegments: rawRecapSegments,
              initialCharacterNames: recapCharacterNames,
              geminiApiKey: curSettings.geminiApiKey,
              geminiApiKeyPool: curSettings.geminiApiKeyPool,
              groqApiKey: curSettings.groqApiKey,
              groqApiKeyPool: curSettings.groqApiKeyPool,
              preferredModel: curSettings.geminiModel,
              glossaryContext: combinedGlossaryText || undefined,
              episodeContinuity: continuityPromptContext,
              signal,
              onEvent: (ev) => {
                if (ev.type === 'progress') {
                  setStage('scripting', 70 + ev.pct * 0.14, ev.message);
                } else if (ev.type === 'chunk_done') {
                  rawRecapSegments = ev.segments;
                  if (ev.characterNames) recapCharacterNames = ev.characterNames;
                  void persistPartialCheckpoint(
                    {
                      recapSegments: ev.segments,
                      recapCompletedChunks: ev.chunkIndex + 1,
                      recapCharacterNames,
                    },
                    `${needsSubtitleTranslation ? '✓ Subs · ' : ''}Recap ${ev.chunkIndex + 1}/${ev.totalChunks}`
                  );
                }
              },
            });

            rawRecapSegments = recapScriptRes.segments;
            recapCharacterNames = recapScriptRes.characterNames || [];
            await persistPartialCheckpoint(
              {
                recapSegments: rawRecapSegments,
                recapCharacterNames,
                recapCompleted: true,
              },
              `${needsSubtitleTranslation ? '✓ Subs · ' : ''}✓ Recap Script`
            );
          }

          checkAbort();

          cleanRecapSegments = filterAndDeduplicatePartRecapBeats({
            recapSegments: rawRecapSegments,
            actualSliceStartSec,
            prevCutSec,
            partCutSec: actualCutSec,
            isFirstPart,
            isFinalPart,
          });

          recapSyncedSegments = mapRecapToSubtitleSegments(cleanRecapSegments);

          if (cleanRecapSegments.length > 0) {
            setStage(
              'rendering',
              85,
              isMy
                ? `Part ${partNumber}/${totalParts}: Edge-TTS အသံသွင်း၍ Recap MP4 Render ထုတ်နေသည်...`
                : `Part ${partNumber}/${totalParts}: Rendering Recap MP4 with Edge-TTS...`
            );

            if (!partFile) {
              throw new Error(`Missing media file for Part ${partNumber} Recap render.`);
            }
            const renderRes = await renderRecapVideoStream({
              videoFile: partFile,
              segments: cleanRecapSegments,
              voice: preset.voice,
              speed: preset.speed,
              deliveryStyle: preset.deliveryStyle,
              subtitleMode:
                preset.subtitleMode === 'original_translated' &&
                (!needsSubtitleTranslation || cleanSubtitles.length === 0)
                  ? 'recap_script'
                  : preset.subtitleMode,
              applyPermanentBlur: preset.applyPermanentBlur,
              sourceSubtitles: needsSubtitleTranslation ? exportSafeSubtitles : [],
              overlayStyle: overlayStyleRef.current,
              overlayMode: overlayModeRef.current,
              slangMode: curSettings.slangMode,
              bgmFile: preset.bgmFile,
              bgmVolume: preset.bgmVolume,
              branding: preset.branding,
              signal,
              onEvent: (ev) => {
                if (ev.type === 'progress') {
                  setStage('rendering', 85 + ev.pct * 0.13, ev.message);
                }
              },
            });

            const partTag = String(partNumber).padStart(2, '0');
            const cleanFileName = `${currentSession.sourceTitle}_Part_${partTag}_Recap.mp4`;
            renderedMp4File = new File([renderRes.renderedFile], cleanFileName, {
              type: 'video/mp4',
            });
            recapSyncedSegments = mapRecapToSubtitleSegments(renderRes.syncedSegments);
            remappedOriginalSegments = renderRes.remappedOriginalSegments;
            burnedInSubtitles = renderRes.burnedInSubtitles;
            subtitleModeUsed = renderRes.subtitleModeUsed;
            renderedDurationSec = renderRes.totalDurationSec;
          }
        }

        checkAbort();

        // --------------------------------------------------------------------
        // STEP 5: SAVE FINAL OUTPUT TO INDEXEDDB + UPDATE ROLLING CONTINUITY [98-100%]
        // --------------------------------------------------------------------
        const savedSourcePartFile =
          !needsRecap && partFile && partFile.size <= 160 * 1024 * 1024 ? partFile : null;

        const priorSubtitleSegments = savedSubtitleSegments(savedRecord);
        const priorRecapSegments = savedRecapSegments(savedRecord);
        const finalSubtitles = needsSubtitleTranslation ? exportSafeSubtitles : priorSubtitleSegments;
        const finalRecapSegments = needsRecap ? cleanRecapSegments : priorRecapSegments;
        const finalRenderedMp4 = needsRecap
          ? renderedMp4File
          : savedRecord?.renderedMp4File ?? null;

        const outputRecord: EpisodePartOutputRecord = {
          key: outputKey,
          sessionId: currentSession.sessionId,
          partNumber,
          renderedMp4File: finalRenderedMp4,
          sourcePartFile: savedSourcePartFile ?? savedRecord?.sourcePartFile ?? null,
          subtitles: finalSubtitles,
          recapSegments: finalRecapSegments,
          subtitleData: {
            segments: finalSubtitles,
            srtReady: finalSubtitles.length > 0,
          },
          recapData: {
            segments: finalRecapSegments,
            voiceoverReady: finalRecapSegments.length > 0,
            recapVideoReady: Boolean(finalRenderedMp4),
          },
          recapSyncedSegments: needsRecap
            ? recapSyncedSegments
            : savedRecord?.recapSyncedSegments ?? [],
          remappedOriginalSegments: needsRecap
            ? remappedOriginalSegments
            : savedRecord?.remappedOriginalSegments ?? [],
          subtitleModeUsed,
          burnedInSubtitles: needsRecap
            ? burnedInSubtitles
            : Boolean(savedRecord?.burnedInSubtitles),
          renderedDurationSec: needsRecap
            ? renderedDurationSec
            : savedRecord?.renderedDurationSec ?? part.renderedDurationSec ?? 0,
          actualCutSec,
          partialCheckpoint: undefined,
          savedAt: new Date().toISOString(),
        };

        await saveEpisodePartOutputToIDB(outputRecord);

        const nextContinuity = updateRollingContinuityMemory(
          latestSession.continuityMemory,
          {
            partNumber,
            newCharacterNames: recapCharacterNames,
            partRecapSegments: cleanRecapSegments,
            partSubtitles: cleanSubtitles,
            actualCutSec,
          }
        );

        const doneSummaryMy = !needsRecap
          ? `ပြီးစီး · ${cleanSubtitles.length} စာတန်း (SRT အသင့်)`
          : !needsSubtitleTranslation
          ? `ပြီးစီး · ${cleanRecapSegments.length} Recap beats`
          : `ပြီးစီး · ${cleanSubtitles.length} စာတန်း · ${cleanRecapSegments.length} beats`;
        const doneSummaryEn = !needsRecap
          ? `Done · ${cleanSubtitles.length} subs (SRT ready)`
          : !needsSubtitleTranslation
          ? `Done · ${cleanRecapSegments.length} recap beats`
          : `Done · ${cleanSubtitles.length} subs · ${cleanRecapSegments.length} beats`;

        // Seamlessly align Part N+1 sliceStartSec to Part N's clean sentence cut (`actualCutSec`)
        updateSession((prev) => {
          if (!prev) return prev;
          const updatedParts = prev.parts.map((p): EpisodePartItem => {
            if (p.partNumber === partNumber) {
              return {
                ...p,
                actualSliceStartSec,
                actualCutSec,
                status: 'done',
                stageProgressPct: 100,
                stageMessage: isMy ? doneSummaryMy : doneSummaryEn,
                checkpointSummary: undefined,
                hasSavedSubtitles: finalSubtitles.length > 0,
                subtitleCount: finalSubtitles.length,
                recapSegmentCount: finalRecapSegments.length,
                renderedDurationSec: outputRecord.renderedDurationSec,
                renderedSizeBytes: finalRenderedMp4?.size || part.renderedSizeBytes || 0,
                outputBlobKey: outputKey,
                updatedAt: new Date().toISOString(),
                errorMessage: undefined,
              };
            }
            const cutIsFullSlice = Math.abs(actualCutSec - part.sliceEndSec) < 0.2;
            if (
              !cutIsFullSlice &&
              p.partNumber === partNumber + 1 &&
              p.status === 'pending' &&
              Number.isFinite(actualCutSec) &&
              actualCutSec > part.nominalStartSec + 30 &&
              actualCutSec < p.nominalEndSec - 15
            ) {
              return {
                ...p,
                sliceStartSec: Number(actualCutSec.toFixed(2)),
              };
            }
            return p;
          });

          return {
            ...prev,
            continuityMemory: nextContinuity,
            parts: updatedParts,
            updatedAt: new Date().toISOString(),
          };
        });

        appendLog(
          `Part ${partNumber}/${totalParts}`,
          isMy
            ? `Part ${partNumber} ပြီးစီးပါပြီ (${doneSummaryMy} · 5s ဘေးကင်းဇုန် အပြည့်သိမ်းထားသည်)။`
            : `Part ${partNumber} completed (${doneSummaryEn}, full slice kept with 5s overlap).`,
          'success'
        );

        return 'done';
      } catch (err) {
        if (isUserAbortError(err)) {
          updatePartState(partNumber, {
            status: 'pending',
            checkpointSummary: latestCheckpointSummary || undefined,
            stageMessage: isMy
              ? latestCheckpointSummary
                ? `ခေတ္တရပ်ထားသည် (သိမ်းပြီး: ${latestCheckpointSummary})`
                : 'ခေတ္တရပ်ထားသည်'
              : latestCheckpointSummary
              ? `Paused (Saved: ${latestCheckpointSummary})`
              : 'Paused',
          });
          return 'paused';
        }

        const errMsg = err instanceof Error ? err.message : String(err || 'Unknown error');
        const cpHintMy = latestCheckpointSummary
          ? ` · သိမ်းပြီး Checkpoint: ${latestCheckpointSummary}`
          : '';
        const cpHintEn = latestCheckpointSummary
          ? ` · Saved checkpoint: ${latestCheckpointSummary}`
          : '';

        if (isQuotaExhaustedError(err)) {
          const providerLabel = detectQuotaProviderLabel(errMsg, isMy);
          updatePartState(partNumber, {
            status: 'quota_paused',
            checkpointSummary: latestCheckpointSummary || undefined,
            errorMessage: isMy
              ? `${providerLabel} Quota/Rate-Limit ပြည့်သွားသဖြင့် Part ${partNumber} တွင် ဘေးကင်းစွာ ရပ်ထားပါသည်${cpHintMy}။ API Key စစ်/ထည့်ပြီး "ပြန်ဆက်မည် (Resume)" နှိပ်ပါ။`
              : `${providerLabel} quota/rate-limit hit at Part ${partNumber}${cpHintEn}. Check/add API keys and click Resume.`,
          });
          appendLog(`Part ${partNumber}`, `Quota paused (${providerLabel}): ${errMsg}`, 'warn');
          return 'quota_paused';
        }

        updatePartState(partNumber, {
          status: 'error',
          checkpointSummary: latestCheckpointSummary || undefined,
          errorMessage: `${errMsg.slice(0, 220)}${isMy ? cpHintMy : cpHintEn}`,
        });
        appendLog(`Part ${partNumber}`, `Error: ${errMsg}`, 'error');
        return 'error';
      }
    },
    [appendLog, updatePartState, updateSession]
  );

  /**
   * Starts or resumes the Auto-Next Episode Queue (or runs a single specific Part).
   */
  const startEpisodeQueue = useCallback(
    async (opts?: { startFromPartNumber?: number; singlePartOnly?: boolean }) => {
      const current = sessionRef.current;
      if (!current || isRunningRef.current) return;

      // Clear stale in-memory client & server key cooldowns / dead caches on every Start/Resume
      resetAllRouterCooldowns(true);

      isRunningRef.current = true;
      pauseRequestedRef.current = false;
      const controller = new AbortController();
      abortControllerRef.current = controller;
      await acquirePipelineKeepAlive();

      let explicitStartPart = opts?.startFromPartNumber;
      const singlePartOnly = Boolean(opts?.singlePartOnly);

      updateSession((prev) =>
        prev
          ? {
              ...prev,
              runState: 'running',
              updatedAt: new Date().toISOString(),
            }
          : prev
      );

      try {
        while (true) {
          const latest = sessionRef.current;
          if (!latest || pauseRequestedRef.current || controller.signal.aborted) {
            updateSession((prev) =>
              prev ? { ...prev, runState: 'paused', activePartIndex: -1 } : prev
            );
            break;
          }

          let targetPart: EpisodePartItem | undefined;
          if (typeof explicitStartPart === 'number') {
            targetPart = latest.parts.find((p) => p.partNumber === explicitStartPart);
            explicitStartPart = undefined;
          } else {
            const mode = latest.outputMode || 'subtitle_and_recap';
            targetPart = latest.parts.find((p) => partStillNeeded(p, mode));
          }

          if (!targetPart) {
            updateSession((prev) =>
              prev
                ? {
                    ...prev,
                    runState: 'completed',
                    activePartIndex: -1,
                    updatedAt: new Date().toISOString(),
                  }
                : prev
            );
            break;
          }

          const targetIdx = latest.parts.findIndex(
            (p) => p.partNumber === targetPart!.partNumber
          );
          updateSession((prev) =>
            prev
              ? {
                  ...prev,
                  runState: 'running',
                  activePartIndex: targetIdx,
                }
              : prev
          );

          const shouldForceFresh = Boolean(singlePartOnly && targetPart.status === 'done');
          const outcome = await runPartInternal(
            targetPart.partNumber,
            controller.signal,
            shouldForceFresh
          );

          if (outcome === 'paused') {
            updateSession((prev) =>
              prev ? { ...prev, runState: 'paused', activePartIndex: -1 } : prev
            );
            break;
          }
          if (outcome === 'quota_paused') {
            updateSession((prev) =>
              prev ? { ...prev, runState: 'quota_paused', activePartIndex: -1 } : prev
            );
            break;
          }
          if (outcome === 'error') {
            updateSession((prev) =>
              prev ? { ...prev, runState: 'paused', activePartIndex: -1 } : prev
            );
            break;
          }

          const afterRun = sessionRef.current;
          const afterMode = afterRun?.outputMode || 'subtitle_and_recap';
          const allDone = Boolean(
            afterRun && afterRun.parts.every((p) => !partStillNeeded(p, afterMode))
          );
          if (allDone) {
            updateSession((prev) =>
              prev ? { ...prev, runState: 'completed', activePartIndex: -1 } : prev
            );
            break;
          }

          if (singlePartOnly || !afterRun?.autoNextEnabled) {
            updateSession((prev) =>
              prev ? { ...prev, runState: 'idle', activePartIndex: -1 } : prev
            );
            break;
          }
        }
      } finally {
        isRunningRef.current = false;
        abortControllerRef.current = null;
        await releasePipelineKeepAlive();
      }
    },
    [runPartInternal, updateSession]
  );

  const pauseEpisodeQueue = useCallback(() => {
    pauseRequestedRef.current = true;
    abortControllerRef.current?.abort();
    updateSession((prev) =>
      prev && prev.runState === 'running'
        ? { ...prev, runState: 'paused', activePartIndex: -1 }
        : prev
    );
  }, [updateSession]);

  /**
   * Loads a completed Part's Recap MP4 + Subtitles directly into the Main Player & Subtitle Editor.
   */
  const previewCompletedPart = useCallback(
    async (partNumber: number) => {
      const current = sessionRef.current;
      if (!current) return;
      let record = await loadEpisodePartOutputFromIDB(
        makePartOutputKey(current.sessionId, partNumber)
      );
      if (!record) {
        appendLog(
          'Smart Part Mode',
          settingsRef.current.uiLanguage === 'my'
            ? `Part ${partNumber} ရလဒ်ဖိုင်ကို Browser storage ထဲတွင် ရှာမတွေ့ပါ (ပြန်လည် Run ပေးပါ)။`
            : `Part ${partNumber} output was not found in browser storage.`,
          'warn'
        );
        return;
      }

      // Guardrail #2: If source video was skipped during Stage 3 resume, resolve/fetch it on demand for Hardsub Render.
      if (!record.renderedMp4File && !record.sourcePartFile) {
        const partPlan = current.parts.find((p) => p.partNumber === partNumber);
        if (partPlan) {
          let resolvedSource: File | null = null;
          try {
            if (current.sourceType === 'remote_url' && current.remoteConfig?.url) {
              appendLog(
                `Part ${partNumber}`,
                settingsRef.current.uiLanguage === 'my'
                  ? `Hardsub Render / Preview အတွက် Part ${partNumber} ဗီဒီယိုအပိုင်းကို ဆွဲယူနေသည်...`
                  : `Fetching Part ${partNumber} source video on demand for Preview / Hardsub Render...`,
                'info'
              );
              const fetched = await fetchRemoteVideoSection({
                url: current.remoteConfig.url,
                startSec: partPlan.sliceStartSec,
                durationSec: Math.max(15, partPlan.sliceEndSec - partPlan.sliceStartSec),
                partNumber,
                preferredResolution: current.remoteConfig.preferredResolution,
                cookiesText: current.remoteConfig.cookiesText || undefined,
                bilibiliSessdata: current.remoteConfig.bilibiliSessdata || undefined,
                cookiesFromBrowser: current.remoteConfig.cookiesFromBrowser,
              });
              resolvedSource = fetched.mediaFile;
            } else if (
              localSourceFileRef.current &&
              isBrowserZeroRamSliceableFile(localSourceFileRef.current)
            ) {
              const sliced = await sliceMp4PartZeroRam(localSourceFileRef.current, {
                startSec: partPlan.sliceStartSec,
                endSec: partPlan.sliceEndSec,
                partNumber,
              });
              resolvedSource = sliced.file;
            }
          } catch (err) {
            appendLog(
              `Part ${partNumber}`,
              `Could not fetch Part ${partNumber} source video on demand: ${
                err instanceof Error ? err.message : String(err)
              }`,
              'warn'
            );
          }

          if (resolvedSource) {
            record = {
              ...record,
              sourcePartFile: resolvedSource,
            };
            if (resolvedSource.size <= 160 * 1024 * 1024) {
              try {
                await saveEpisodePartOutputToIDB(record);
              } catch {
                // ignore IDB cache error
              }
            }
          }
        }
      }

      setActivePreviewPartNumber(partNumber);
      onPreviewPartLoaded({
        partNumber,
        partOutput: record,
        renderedMp4File: record.renderedMp4File,
      });
    },
    [appendLog, onPreviewPartLoaded]
  );

  const downloadPartMp4 = useCallback(
    async (partNumber: number) => {
      const current = sessionRef.current;
      if (!current) return;
      const record = await loadEpisodePartOutputFromIDB(
        makePartOutputKey(current.sessionId, partNumber)
      );
      if (!record?.renderedMp4File) {
        appendLog(
          'Smart Part Mode',
          settingsRef.current.uiLanguage === 'my'
            ? `Part ${partNumber} Recap MP4 ဖိုင် မရှိသေးပါ။`
            : `Part ${partNumber} Recap MP4 not available.`,
          'warn'
        );
        return;
      }
      const url = URL.createObjectURL(record.renderedMp4File);
      const a = document.createElement('a');
      a.href = url;
      a.download = record.renderedMp4File.name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    },
    [appendLog]
  );

  const downloadPartSrt = useCallback(
    async (partNumber: number) => {
      const current = sessionRef.current;
      if (!current) return;
      const record = await loadEpisodePartOutputFromIDB(
        makePartOutputKey(current.sessionId, partNumber)
      );
      if (!record) return;
      const savedSubs = savedSubtitleSegments(record);
      const sourceSegs = savedSubs.length > 0 ? savedSubs : record.recapSyncedSegments;
      if (!sourceSegs.length) return;
      const mode =
        settingsRef.current.targetLanguage === 'bilingual'
          ? 'bilingual'
          : settingsRef.current.slangMode
          ? 'slang_myanmar'
          : 'perfect_myanmar';
      const srtText = buildSrtContent(
        sourceSegs,
        mode,
        settingsRef.current.slangMode,
        srtStylingConfig
      );
      const partTag = String(partNumber).padStart(2, '0');
      downloadSrtFile(srtText, `${current.sourceTitle}_Part_${partTag}.srt`);
    },
    [srtStylingConfig]
  );

  const downloadAllPartsMergedSrt = useCallback(async () => {
    const current = sessionRef.current;
    if (!current) return;
    const merged: SubtitleSegment[] = [];
    let partsIncluded = 0;

    for (const part of [...current.parts].sort((a, b) => a.partNumber - b.partNumber)) {
      const record = await loadEpisodePartOutputFromIDB(
        makePartOutputKey(current.sessionId, part.partNumber)
      );
      const savedSubs = savedSubtitleSegments(record);
      const partSubs =
        savedSubs.length > 0
          ? savedSubs
          : record?.recapSyncedSegments && record.recapSyncedSegments.length > 0
          ? record.recapSyncedSegments
          : [];
      if (partSubs.length === 0) continue;

      const offsetSec = part.actualSliceStartSec ?? part.sliceStartSec ?? 0;
      partsIncluded++;
      for (const seg of partSubs) {
        merged.push({
          ...seg,
          startTime: Number((seg.startTime + offsetSec).toFixed(3)),
          endTime: Number((seg.endTime + offsetSec).toFixed(3)),
        });
      }
    }

    if (merged.length === 0) {
      appendLog(
        'Smart Part Mode',
        settingsRef.current.uiLanguage === 'my'
          ? 'ပေါင်းစည်းဒေါင်းလုဒ်ဆွဲရန် ပြီးစီးထားသော Subtitle အပိုင်း မရှိသေးပါ။'
          : 'No completed subtitle parts available to merge yet.',
        'warn'
      );
      return;
    }

    merged.sort((a, b) => a.startTime - b.startTime);
    const reindexed = merged.map((seg, idx) => ({ ...seg, id: idx + 1 }));
    const mode =
      settingsRef.current.targetLanguage === 'bilingual'
        ? 'bilingual'
        : settingsRef.current.slangMode
        ? 'slang_myanmar'
        : 'perfect_myanmar';
    const srtText = buildSrtContent(
      reindexed,
      mode,
      settingsRef.current.slangMode,
      srtStylingConfig
    );
    downloadSrtFile(srtText, `${current.sourceTitle}_FULL_MERGED_${partsIncluded}Parts.srt`);
    appendLog(
      'Smart Part Mode',
      settingsRef.current.uiLanguage === 'my'
        ? `အပိုင်း ${partsIncluded} ပိုင်း (${reindexed.length} စာကြောင်း) ကို တစ်ကားလုံးစာ Full SRT ဖိုင်အဖြစ် ပေါင်းစည်းဒေါင်းလုဒ်ဆွဲပြီးပါပြီ။`
        : `Exported merged full-movie SRT across ${partsIncluded} part(s) (${reindexed.length} lines).`,
      'success'
    );
  }, [appendLog, srtStylingConfig]);

  const getAttachedLocalFile = useCallback(() => localSourceFileRef.current, []);

  return {
    session,
    isEpisodeBusy: session?.runState === 'running',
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
  };
}
