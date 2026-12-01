import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppSettings,
  GlossaryEntry,
  LogLevel,
  MasterAnalysisCache,
  OverlayStyleConfig,
  PipelineCheckpoint,
  PipelineProgress,
  SeriesProfile,
  SrtStylingConfig,
  SubtitleSegment,
  getVideoFingerprint,
} from '../types/subtitle';
import {
  buildSrtContent,
  detectTranscriptSourceLanguage,
  downloadSrtFile,
  expandSegmentsForPagedDisplay,
  filterOutDemoSegments,
  mergeSegmentWithNext,
  parseSrtString,
  segmentNeedsSecondaryTranslation,
  segmentNeedsSlangTranslation,
  splitSingleSegmentInTwo,
} from '../utils/srt';
import {
  applySrtStylingToText,
  buildStyledAssContent,
  downloadAssFile,
  stripSrtFormattingTags,
} from '../utils/srtStyling';
import { UI_TEXT } from '../utils/i18n';
import { classifyPipelineStopReason } from '../utils/errorClassifier';
import {
  acquirePipelineKeepAlive,
  releasePipelineKeepAlive,
} from '../utils/pipelineKeepAlive';
import {
  loadAudioChunksFromIDB,
  loadMediaFileFromIDB,
  saveAudioChunksToIDB,
  saveMediaFileToIDB,
  saveTranscriptBackupToLocalStorage,
} from '../utils/persistence';
import {
  ExtractedAudioChunk,
  ensureExactChunkOffsets,
  extractAndChunkAudio,
} from '../services/ffmpegService';
import { RawTranscriptSegment, snapSegmentsToSpeechVAD } from '../utils/audioVadSync';
import {
  hasForeignScriptLeak,
  polishTranslatedSegments,
} from '../utils/subtitleQualityEngine';
import {
  RateLimitGracefulPauseError,
  retranslateSingleSubtitleLine,
  transcribeAudioChunksWithGemini,
  translateSubtitlesInBatches,
} from '../services/geminiService';
import { executeBurmeseTranslateTask } from '../services/aiTaskRouter';
import { resolveSupportedGeminiTranslationModel } from '../config/aiModels';
import {
  BrowserCookieSource,
  UrlFetchMode,
  UrlPreferredResolution,
  fetchRemoteVideoAndSubtitles,
} from '../services/urlMediaService';
import {
  VisionOcrExtractionResult,
  segmentsToVisualOcrCaptions,
  streamExtractOnScreenDialogueFromVideo,
} from '../services/visionOcrService';
import {
  VisualOcrCaption,
  mergeAudioAndVisualDialogue,
} from '../utils/dialogueMergeEngine';
import {
  getVisionConcurrencyCapacity,
} from '../services/aiTaskRouter';
import { STORAGE_KEYS } from './useWorkspacePersistence';
import {
  AutoBlurDetectionResult,
  applyAutoBlurToOverlayStyle,
  detectAutoBlurFromVideoFrames,
  inferAutoBlurFromOcrCaptions,
} from '../utils/autoBlurDetector';

export interface BatchQueueItem {
  id: string;
  file: File;
  episodeName: string;
  fileType: 'media' | 'srt';
  status: 'queued' | 'processing' | 'completed' | 'error';
  segmentCount?: number;
  error?: string;
}

function buildAutoGlossaryTranscriptKey(
  segs: SubtitleSegment[],
  mediaFileName?: string | null
): string {
  const sample = segs
    .slice(0, 5)
    .map((s) => `${s.id}:${(s.originalText || '').slice(0, 48)}`)
    .join('|');
  return `${(mediaFileName || '').trim()}|${segs.length}|${sample}`;
}

const PURE_BURMESE_CLEANUP_SYSTEM =
  'You are an expert Myanmar subtitle localization editor. CRITICAL CLEANUP TASK: Each input item had stray Chinese/CJK/Japanese/Korean, untranslated English words, or Latin letters glued inside Myanmar words (hybrid typos like `ကittenဆရာ` / `ကittenစာ` → rewrite as natural pure Burmese e.g. `ကြောင်ဆရာ` / `ကြောင်စာ`) in `currentDraft`. Match the tone and pronouns of `prevLine` / `nextLine` (read-only context) and rewrite ONLY `burmese` for each `id` in 100% pure, natural spoken Myanmar script with ZERO foreign-script leaks, preserving Glossary spellings. Return ONLY a JSON array with `id` and `burmese`.';

function stripOnScreenPrefixForCleanup(text: string): string {
  return text
    .replace(
      /^(?:\(\s*စာတန်း\s*\)|\[\s*စာတန်း\s*\]|【\s*စာတန်း\s*】|\[\s*on-?screen\s*\]|\(\s*on-?screen\s*\))\s*[:：\-–—]?\s*/gi,
      ''
    )
    .trim();
}

async function runSingleLinePureBurmeseCleanup(
  line: SubtitleSegment,
  allSegments: SubtitleSegment[],
  settings: AppSettings,
  glossaryEntries: GlossaryEntry[],
  appendLog: (stage: string, message: string, level?: LogLevel) => void
): Promise<SubtitleSegment> {
  const globalIdx = allSegments.findIndex((w) => w.id === line.id);
  const prevSeg = globalIdx > 0 ? allSegments[globalIdx - 1] : null;
  const nextSeg =
    globalIdx >= 0 && globalIdx < allSegments.length - 1 ? allSegments[globalIdx + 1] : null;
  const episodeSourceLang = detectTranscriptSourceLanguage(allSegments);
  const sourceLang: 'zh' | 'en' = episodeSourceLang === 'en' ? 'en' : 'zh';
  const currentDraft =
    line.burmeseText?.trim() ||
    line.perfectBurmeseText?.trim() ||
    line.slangBurmeseText?.trim() ||
  '';
  const cleanupPayload = [
    {
      id: line.id,
      source: line.originalText,
      currentDraft,
      ...(prevSeg
        ? {
            prevLine: {
              s: prevSeg.originalText,
              ...(prevSeg.burmeseText?.trim() ? { m: prevSeg.burmeseText } : {}),
            },
          }
        : {}),
      ...(nextSeg
        ? {
            nextLine: {
              s: nextSeg.originalText,
              ...(nextSeg.burmeseText?.trim() ? { m: nextSeg.burmeseText } : {}),
            },
          }
        : {}),
      ...(line.speakerGender && line.speakerGender !== 'unknown'
        ? { speakerGender: line.speakerGender }
        : {}),
      ...(line.sceneSpeakerHint ? { sceneSpeakerHint: line.sceneSpeakerHint } : {}),
    },
  ];
  const cleanupPrompt = [
    'REWRITE 1 LEAKED SUBTITLE LINE INTO 100% PURE NATURAL SPOKEN BURMESE (ZERO CJK/ENGLISH LEAKS).',
    'Return ONLY a JSON array with `id` and `burmese`:',
    JSON.stringify(cleanupPayload),
  ].join('\n');

  const cleanupModel = resolveSupportedGeminiTranslationModel(settings.geminiModel);
  try {
    appendLog(
      'Pure Burmese Guard',
      `[Pure Burmese Guard] Single-line cleanup for line #${line.id} (hybrid/foreign script leak detected)...`,
      'warn'
    );
    const cleanupRes = await executeBurmeseTranslateTask({
      geminiModel: cleanupModel,
      systemInstruction: PURE_BURMESE_CLEANUP_SYSTEM,
      promptContent: cleanupPrompt,
      sourceLang,
      singleLanguageOnly: true,
      label: `Pure Burmese Cleanup (line #${line.id})`,
      progressPercent: 98,
      routingMode: 'gemini_first',
      geminiOnlyIfConfigured: true,
      onLog: (msg, lvl) => appendLog('Pure Burmese Guard', msg, lvl),
    });
    const item =
      cleanupRes.items.find((i) => Number(i.id) === line.id) ?? cleanupRes.items[0];
    const cleanedText = typeof item?.burmese === 'string' ? item.burmese.trim() : '';
    if (!cleanedText) return line;
    const isVis = line.source === 'visual_ocr' || Boolean(line.isVisualOcr);
    const finalText = isVis ? stripOnScreenPrefixForCleanup(cleanedText) : cleanedText;
    if (!finalText) return line;
    const next: SubtitleSegment = { ...line, burmeseText: finalText };
    if (settings.slangMode) {
      next.slangBurmeseText = finalText;
    } else {
      next.perfectBurmeseText = finalText;
    }
    appendLog(
      'Pure Burmese Guard',
      `Line #${line.id} cleaned into pure spoken Burmese.`,
      'success'
    );
    return next;
  } catch (err) {
    const cMsg = err instanceof Error ? err.message : String(err);
    appendLog(
      'Pure Burmese Guard',
      `[Pure Burmese Guard] Line #${line.id} cleanup skipped (${cMsg.slice(0, 140)}) — keeping existing draft.`,
      'warn'
    );
    return line;
  }
}

export interface UseSubtitlePipelineParams {
  activeProjectId?: string;
  activeProjectSourceLang?: 'zh' | 'en' | 'other';
  settings: AppSettings;
  setSettings: React.Dispatch<React.SetStateAction<AppSettings>>;
  selectedFile: File | null;
  setSelectedFile: React.Dispatch<React.SetStateAction<File | null>>;
  cachedAudioChunks: ExtractedAudioChunk[];
  setCachedAudioChunks: React.Dispatch<React.SetStateAction<ExtractedAudioChunk[]>>;
  baseFileName: string;
  setBaseFileName: React.Dispatch<React.SetStateAction<string>>;
  segments: SubtitleSegment[];
  setSegments: React.Dispatch<React.SetStateAction<SubtitleSegment[]>>;
  checkpoint: PipelineCheckpoint;
  setCheckpoint: React.Dispatch<React.SetStateAction<PipelineCheckpoint>>;
  progress: PipelineProgress;
  setProgress: React.Dispatch<React.SetStateAction<PipelineProgress>>;
  activeProfile: SeriesProfile | undefined;
  activeGlossaryEntries: GlossaryEntry[];
  srtStylingConfig: SrtStylingConfig;
  overlayStyle?: OverlayStyleConfig;
  onChangeOverlayStyle?: React.Dispatch<React.SetStateAction<OverlayStyleConfig>>;
  onAutoExtractAndMergeGlossary?: (targetSegments: SubtitleSegment[]) => Promise<GlossaryEntry[]>;
  onSaveBatchEpisodeSnapshot?: (params: {
    episodeName: string;
    mediaFileName?: string;
    baseFileName: string;
    segments: SubtitleSegment[];
    checkpoint: PipelineCheckpoint;
    createNewId?: boolean;
  }) => Promise<void>;
  appendLog: (stage: string, message: string, level?: LogLevel) => void;
  onRecordTimingOffset?: (deltaSeconds: number) => void;
  masterAnalysisCache?: MasterAnalysisCache | null;
  onUpdateMasterCache?: (
    patch: Partial<MasterAnalysisCache>,
    explicitFile?: File | null
  ) => void;
}

export function useSubtitlePipeline({
  activeProjectId,
  activeProjectSourceLang = 'other',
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
  onChangeOverlayStyle,
  onAutoExtractAndMergeGlossary,
  onSaveBatchEpisodeSnapshot,
  appendLog,
  onRecordTimingOffset,
  masterAnalysisCache,
  onUpdateMasterCache,
}: UseSubtitlePipelineParams) {
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [autoBlurResult, setAutoBlurResult] = useState<AutoBlurDetectionResult | null>(null);
  const [isDetectingAutoBlur, setIsDetectingAutoBlur] = useState<boolean>(false);
  const [batchQueue, setBatchQueue] = useState<BatchQueueItem[]>([]);
  const [isBatchRunning, setIsBatchRunning] = useState<boolean>(false);
  const batchQueueRef = useRef<BatchQueueItem[]>([]);
  const isBatchLoopActiveRef = useRef<boolean>(false);
  const abortRef = useRef<boolean>(false);
  const visionAbortControllerRef = useRef<AbortController | null>(null);
  const activeProjectIdRef = useRef(activeProjectId);
  useEffect(() => {
    activeProjectIdRef.current = activeProjectId;
  }, [activeProjectId]);
  const segmentsRef = useRef(segments);
  useEffect(() => {
    segmentsRef.current = segments;
  }, [segments]);
  const autoGlossaryTranscriptKeyRef = useRef<string | null>(null);
  const t = UI_TEXT[settings.uiLanguage];

  const updateBatchQueueState = useCallback(
    (updater: (prev: BatchQueueItem[]) => BatchQueueItem[]) => {
      setBatchQueue((prev) => {
        const next = updater(prev);
        batchQueueRef.current = next;
        return next;
      });
    },
    []
  );

  const episodeSourceLang = useMemo(
    () => detectTranscriptSourceLanguage(segments),
    [segments]
  );

  const applyQualityEngine = useCallback(
    (
      rawSegments: SubtitleSegment[],
      logPrefix?: string,
      customGlossaryEntries?: GlossaryEntry[]
    ): SubtitleSegment[] => {
      const result = polishTranslatedSegments(
        rawSegments,
        customGlossaryEntries ?? activeGlossaryEntries,
        {
          subtitleLingerMs: settings.subtitleLingerMs,
        }
      );
      if (result.totalLines > 0) {
        const details: string[] = ['glossary verified'];
        if (result.glossaryFixes > 0) {
          details.push(`${result.glossaryFixes} glossary term(s) normalized`);
        }
        const totalWrapped = result.burmeseWrapped + result.secondaryWrapped;
        details.push(
          totalWrapped > 0
            ? `smart line-wrap applied to ${totalWrapped} line(s)`
            : 'smart line-wrap checked'
        );
        details.push(
          result.overlapsFixed > 0
            ? `${result.overlapsFixed} timestamp overlap(s) fixed`
            : 'overlap check passed'
        );
        appendLog(
          'Quality Engine',
          `[Quality Engine]${logPrefix ? ` ${logPrefix}:` : ''} Polished ${
            result.totalLines
          } line(s) (${details.join(', ')}).`,
          'success'
        );
      }
      return result.segments;
    },
    [activeGlossaryEntries, appendLog, settings.subtitleLingerMs]
  );

  /**
   * Recommendation #4: AI Smart Auto-Bounding-Box Blur Detection
   * Automatically locks the Blur Box onto the original burned-in subtitle band using
   * either Stage 2B Vision OCR spatial coordinates or zero-token Canvas frame edge analysis.
   */
  const applyAutoBlurFromOcr = useCallback(
    (captions: VisualOcrCaption[]) => {
      if (!overlayStyle || !onChangeOverlayStyle || captions.length === 0) return;
      const detected = inferAutoBlurFromOcrCaptions(captions, overlayStyle);
      if (!detected) return;
      setAutoBlurResult(detected);
      onChangeOverlayStyle((prev) => applyAutoBlurToOverlayStyle(prev, detected));
      appendLog(
        'Smart Auto-Blur',
        settings.uiLanguage === 'my' ? detected.summaryMy : detected.summaryEn,
        'success'
      );
    },
    [appendLog, onChangeOverlayStyle, overlayStyle, settings.uiLanguage]
  );

  const handleRunAutoBlurDetection = useCallback(
    async (explicitVideoFile?: File) => {
      if (!overlayStyle || !onChangeOverlayStyle) return;
      const targetVideo =
        explicitVideoFile || selectedFile || (await loadMediaFileFromIDB(activeProjectId));
      if (!targetVideo) return;
      const isVideo =
        targetVideo.type.startsWith('video/') ||
        /\.(mp4|mkv|mov|webm|avi)$/i.test(targetVideo.name);
      if (!isVideo) return;

      setIsDetectingAutoBlur(true);
      try {
        const result = await detectAutoBlurFromVideoFrames(targetVideo, overlayStyle);
        if (result) {
          setAutoBlurResult(result);
          onChangeOverlayStyle((prev) => applyAutoBlurToOverlayStyle(prev, result));
          appendLog(
            'Smart Auto-Blur',
            settings.uiLanguage === 'my' ? result.summaryMy : result.summaryEn,
            result.detected ? 'success' : 'info'
          );
        }
      } finally {
        setIsDetectingAutoBlur(false);
      }
    },
    [activeProjectId, appendLog, onChangeOverlayStyle, overlayStyle, selectedFile, settings.uiLanguage]
  );

  /**
   * Attaches a video/audio file specifically for the SubtitleEditor HTML5 <video> preview player
   * without wiping existing translated segments or pipeline checkpoints.
   */
  const handleAttachPreviewMediaFile = async (file: File) => {
    const targetProjectId = activeProjectIdRef.current;
    await saveMediaFileToIDB(file, targetProjectId);
    if (activeProjectIdRef.current !== targetProjectId) {
      return;
    }
    setSelectedFile(file);
    void handleRunAutoBlurDetection(file);
    appendLog(
      'Video Player',
      `Attached "${file.name}" to the HTML5 Video Player for real-time subtitle sync preview.`,
      'info'
    );
  };

  const handlePausePipeline = () => {
    abortRef.current = true;
    visionAbortControllerRef.current?.abort();
    appendLog(
      'Checkpoint',
      settings.uiLanguage === 'my'
        ? 'လက်ရှိ အပိုင်း/အသုတ် ပြီးဆုံးပါက ခေတ္တရပ်နားပြီး Checkpoint သိမ်းဆည်းပါမည်...'
        : 'Pausing pipeline after current chunk/batch completes and saving checkpoint...',
      'warn'
    );
  };

  /**
   * Core pipeline runner that supports starting fresh OR resuming from the exact stopped stage/chunk/batch.
   */
  const executePipeline = async (
    resumeMode: boolean,
    explicitMediaFile?: File,
    explicitBaseFileName?: string
  ) => {
    abortRef.current = false;
    setIsProcessing(true);
    await acquirePipelineKeepAlive();

    const activeBaseName = explicitBaseFileName || baseFileName;
    let activeStageNumber = 1;

    try {
      const targetMediaForCache =
        explicitMediaFile || selectedFile || (await loadMediaFileFromIDB(activeProjectId));
      const currentFingerprint = getVideoFingerprint(targetMediaForCache);
      const hasCachedMasterAudio = Boolean(
        currentFingerprint &&
          masterAnalysisCache?.videoFingerprint === currentFingerprint &&
          Array.isArray(masterAnalysisCache.audioSegments) &&
          masterAnalysisCache.audioSegments.length > 0
      );

      let chunks = resumeMode ? cachedAudioChunks : [];
      let currentSegments = resumeMode ? segments : [];
      let startWhisperChunkIdx = resumeMode ? checkpoint.completedWhisperChunks : 0;

      // Determine if we need Stage 1 (FFmpeg Audio Extraction)
      // If masterAnalysisCache already has audioSegments for this exact videoFingerprint, skip Stage 1 FFmpeg extraction!
      let needsStage1 =
        !hasCachedMasterAudio &&
        (!resumeMode ||
          (!checkpoint.stage1Completed && !checkpoint.stage2Completed));

      // Auto-recovery on resume: if Stage 1 was marked done but cached audio chunks are missing in memory & IndexedDB,
      // automatically check IndexedDB first and fall back to re-running Stage 1 if the media file is still available.
      if (
        !hasCachedMasterAudio &&
        !needsStage1 &&
        resumeMode &&
        !checkpoint.stage2Completed &&
        chunks.length === 0
      ) {
        const restored = await loadAudioChunksFromIDB(activeProjectId);
        if (restored.length > 0) {
          chunks = restored;
          setCachedAudioChunks(restored);
        } else {
          const fallbackMedia = targetMediaForCache;
          if (fallbackMedia) {
            appendLog(
              'Checkpoint',
              'Cached audio chunks were cleared by the browser — automatically re-extracting audio from saved media file so resume can continue...',
              'warn'
            );
            needsStage1 = true;
          }
        }
      }

      const hasGroqKey = Boolean(
        settings.groqApiKey.trim() || (settings.groqApiKeyPool?.length ?? 0) > 0
      );

      if (needsStage1) {
        activeStageNumber = 1;
        const mediaSource =
          explicitMediaFile || selectedFile || (await loadMediaFileFromIDB(activeProjectId));
        if (!mediaSource) {
          throw new Error(
            settings.uiLanguage === 'my'
              ? 'ဗီဒီယို သို့မဟုတ် အသံဖိုင်ကို ဦးစွာရွေးချယ်ပေးပါ။'
              : 'Please select a video or audio file first.'
          );
        }
        if (!hasGroqKey) {
          throw new Error(
            settings.uiLanguage === 'my'
              ? 'STAGE_POOL_EXHAUSTED: Stage 1/2A Audio STT အတွက် Groq API Key (gsk_...) လိုအပ်ပါသည် — Settings (AI Key & စနစ်) တွင် Groq API Key ထည့်သွင်းပေးပါ။ | Stage 1/2A Audio STT requires a Groq API Key (gsk_...) in Settings (0% Gemini Quota).'
              : 'STAGE_POOL_EXHAUSTED: Stage 1/2A Audio STT requires a Groq API Key (gsk_...) in Settings (0% Gemini Quota). | Stage 1/2A Audio STT အတွက် Groq API Key (gsk_...) လိုအပ်ပါသည်။'
          );
        }

        const preservedExistingSegments =
          resumeMode && currentSegments.length > 0 ? currentSegments : [];
        if (!resumeMode) {
          setSegments([]);
        }
        setCachedAudioChunks([]);
        setProgress({
          stage: 'stage1_ffmpeg',
          stageNumber: 1,
          percent: 2,
          currentTask: 'Stage 1/4: Extracting & chunking audio via FFmpeg...',
        });
        appendLog('Stage 1', `Starting FFmpeg audio extraction for "${mediaSource.name}"...`, 'info');

        const rawChunkMins = settings.groqChunkMinutes;
        const audioChunkMinutes =
          typeof rawChunkMins === 'number' && Number.isFinite(rawChunkMins) && rawChunkMins >= 1
            ? Math.max(1, Math.min(15, Math.round(rawChunkMins)))
            : 5;
        chunks = await extractAndChunkAudio(
          mediaSource,
          (msg, lvl) => appendLog('Stage 1', msg, lvl),
          (pct, subText) =>
            setProgress({
              stage: 'stage1_ffmpeg',
              stageNumber: 1,
              percent: Math.round(pct * 0.25),
              currentTask: `Stage 1/4: Fast Audio Extraction & ${audioChunkMinutes}-Minute Chunking`,
              subProgressText: subText,
            }),
          audioChunkMinutes * 60
        );

        setCachedAudioChunks(chunks);
        await saveAudioChunksToIDB(chunks, activeProjectId);

        if (preservedExistingSegments.length === 0) {
          startWhisperChunkIdx = 0;
          currentSegments = [];
          setSegments([]);
        } else {
          startWhisperChunkIdx = Math.min(startWhisperChunkIdx, chunks.length);
          currentSegments = preservedExistingSegments;
        }
        setCheckpoint((prev) => ({
          ...prev,
          mediaFileName: mediaSource.name,
          mediaFileSize: mediaSource.size,
          totalAudioChunks: chunks.length,
          completedWhisperChunks: startWhisperChunkIdx,
          stage1Completed: true,
          stage2Completed: startWhisperChunkIdx >= chunks.length && currentSegments.length > 0,
          visualOcrCompleted: resumeMode ? Boolean(prev.visualOcrCompleted) : false,
          stage3Completed: false,
          lastUpdatedAt: new Date().toISOString(),
        }));
      }

      if (abortRef.current) {
        throw new Error('PIPELINE_PAUSED_BY_USER');
      }

      // STAGE 2A (Audio STT) -> STAGE 2B (1-Pass Unified 6-Panel Master Vision: Spatial OCR + Scene Log)
      let activeVisualSceneLog =
        currentFingerprint &&
        masterAnalysisCache?.videoFingerprint === currentFingerprint &&
        masterAnalysisCache.visualSceneLog
          ? masterAnalysisCache.visualSceneLog
          : '';

      const needsStage2A =
        !resumeMode || !checkpoint.stage2Completed || currentSegments.length === 0;
      const hasPartialMasterVisionResume =
        Boolean(currentFingerprint) &&
        masterAnalysisCache?.videoFingerprint === currentFingerprint &&
        !masterAnalysisCache.visualOcrScanned &&
        typeof masterAnalysisCache.visualLastScannedSec === 'number' &&
        masterAnalysisCache.visualLastScannedSec > 0;
      const alreadyCompletedVisualOcr =
        resumeMode &&
        !hasPartialMasterVisionResume &&
        (Boolean(checkpoint.visualOcrCompleted) ||
          currentSegments.some((s) => s.source === 'visual_ocr' || Boolean(s.isVisualOcr)));
      const needsStage2B = settings.enableVisionOcr === true && !alreadyCompletedVisualOcr;

      if (needsStage2A || needsStage2B) {
        activeStageNumber = 2;

        let stage2APct = needsStage2A ? 0 : 100;
        let stage2BPct = needsStage2B ? 0 : 100;
        let stage2ASubText = '';
        let stage2BSubText = '';

        const isTwoPhaseStage2 = needsStage2A && needsStage2B;

        const emitStage2Progress = (fallbackTask?: string) => {
          if (isTwoPhaseStage2) {
            const combinedPct = 25 + Math.round((stage2APct * 0.4 + stage2BPct * 0.6) * 0.3);
            const audioSummary = `Audio 2A: ${stage2APct}%${stage2ASubText ? ` (${stage2ASubText})` : ''}`;
            const visionSummary = `Unified Vision 2B: ${stage2BPct}%${stage2BSubText ? ` (${stage2BSubText})` : ''}`;
            setProgress({
              stage: 'stage2_whisper',
              stageNumber: 2,
              percent: Math.min(54, Math.max(25, combinedPct)),
              currentTask:
                fallbackTask ||
                (stage2APct < 100
                  ? settings.uiLanguage === 'my'
                    ? 'အဆင့် ၂A/၄: အသံဖတ်ခြင်း (Groq Whisper STT) လုပ်ဆောင်နေသည်...'
                    : 'Stage 2A/4: Extracting spoken dialogue via Groq Whisper STT...'
                  : settings.uiLanguage === 'my'
                  ? 'အဆင့် ၂B/၄: 6-Panel Unified Master Vision (OCR + Scene Log) ဖတ်နေသည်...'
                  : 'Stage 2B/4: Running Audio-Guided 6-Panel Unified Master Vision (OCR + Scene Log)...'),
              subProgressText: `${audioSummary} · ${visionSummary}`,
            });
            return;
          }

          if (needsStage2A) {
            setProgress({
              stage: 'stage2_whisper',
              stageNumber: 2,
              percent: 25 + Math.round(stage2APct * 0.3),
              currentTask:
                fallbackTask || 'Stage 2/4: Speech-to-Text via Groq Whisper API',
              subProgressText: stage2ASubText || undefined,
            });
            return;
          }

          setProgress({
            stage: 'stage2_whisper',
            stageNumber: 2,
            percent: 50 + Math.round(stage2BPct * 0.05),
            currentTask:
              fallbackTask ||
              (settings.uiLanguage === 'my'
                ? 'အဆင့် ၂B/၄: 6-Panel Unified Master Vision (OCR + Scene Log) ဖတ်နေသည်...'
                : 'Stage 2B/4: Scanning On-Screen Captions & Scenes via 6-Panel Unified Vision...'),
            subProgressText: stage2BSubText || undefined,
          });
        };

        const visionController = needsStage2B ? new AbortController() : null;
        if (visionController) {
          visionAbortControllerRef.current = visionController;
        }

        if (isTwoPhaseStage2) {
          appendLog(
            'Stage 2',
            '[1-Pass Unified Engine] Running Stage 2A (Audio STT) first to guide Stage 2B Adaptive 6-Panel Unified Master Vision (1.5s silent / 2.0s dialogue -> shared by Subtitle & Recap)...',
            'info'
          );
          emitStage2Progress();
        }

        const preservedVisualSegmentsFromPriorRun = currentSegments.filter(
          (s) => s.source === 'visual_ocr' || Boolean(s.isVisualOcr)
        );
        const initialAudioSegments = currentSegments.filter(
          (s) => !(s.source === 'visual_ocr' || Boolean(s.isVisualOcr))
        );

        const runStage2AAudioStt = async (): Promise<SubtitleSegment[]> => {
          if (!needsStage2A) {
            return initialAudioSegments;
          }

          // SLICE 3 MASTER CACHE HIT — STAGE 2A (GROQ AUDIO STT):
          if (
            currentFingerprint &&
            masterAnalysisCache?.videoFingerprint === currentFingerprint &&
            Array.isArray(masterAnalysisCache.audioSegments) &&
            masterAnalysisCache.audioSegments.length > 0
          ) {
            const cachedAudio = masterAnalysisCache.audioSegments.map((seg, idx) => ({
              ...seg,
              id: idx + 1,
            }));
            appendLog(
              'Stage 2',
              `Reusing cached Audio STT segments (${cachedAudio.length} spoken lines from MasterAnalysisCache — 0 Groq Whisper API calls).`,
              'success'
            );
            stage2APct = 100;
            stage2ASubText = `${cachedAudio.length} cached spoken lines`;
            emitStage2Progress();
            const immediateCombined =
              preservedVisualSegmentsFromPriorRun.length > 0
                ? [...cachedAudio, ...preservedVisualSegmentsFromPriorRun].sort(
                    (a, b) => a.startTime - b.startTime
                  )
                : cachedAudio;
            setSegments(immediateCombined);
            saveTranscriptBackupToLocalStorage(immediateCombined, activeBaseName);
            setCheckpoint((prev) => ({
              ...prev,
              mediaFileName: targetMediaForCache?.name ?? prev.mediaFileName,
              mediaFileSize: targetMediaForCache?.size ?? prev.mediaFileSize,
              stage1Completed: true,
              stage2Completed: true,
              lastUpdatedAt: new Date().toISOString(),
            }));
            return cachedAudio;
          }

          try {
            if (initialAudioSegments.length === 0) {
              startWhisperChunkIdx = 0;
            }
            if (chunks.length === 0) {
              chunks = await loadAudioChunksFromIDB(activeProjectId);
              setCachedAudioChunks(chunks);
            }
            if (chunks.length === 0) {
              throw new Error(
                settings.uiLanguage === 'my'
                  ? 'သိမ်းဆည်းထားသော အသံအပိုင်းများ မတွေ့ပါ။ ဗီဒီယိုဖိုင်ကို ပြန်ရွေးပြီး အစမှပြန်စပေးပါ။'
                  : 'No cached audio chunks found. Please re-select the media file and start the pipeline.'
              );
            }

            // Guarantee exact decoded PCM chunk durations & cumulative startOffsetSeconds (even on resumed IndexedDB chunks)
            const needsExactMeasurement = chunks.some(
              (c) => !c.measuredDurationExact || typeof c.startOffsetSeconds !== 'number'
            );
            if (needsExactMeasurement) {
              chunks = await ensureExactChunkOffsets(chunks, (msg, lvl) =>
                appendLog('Timing Sync', msg, lvl)
              );
              setCachedAudioChunks(chunks);
              await saveAudioChunksToIDB(chunks, activeProjectId);
            }

            const runVadTimingSyncForChunk = async ({
              chunk,
              chunkIndex,
              totalChunks,
              rawSegments,
              chunkOffsetSec,
              prevGlobalEndSec,
            }: {
              chunk: ExtractedAudioChunk;
              chunkIndex: number;
              totalChunks: number;
              rawSegments: RawTranscriptSegment[];
              chunkOffsetSec: number;
              prevGlobalEndSec?: number;
            }): Promise<RawTranscriptSegment[]> => {
              const vadResult = await snapSegmentsToSpeechVAD(
                chunk.blob,
                rawSegments,
                chunkOffsetSec,
                prevGlobalEndSec,
                {
                  subtitleLeadInMs: settings.subtitleLeadInMs,
                  subtitleLingerMs: settings.subtitleLingerMs,
                }
              );
              if (vadResult.totalLines > 0) {
                const skipNote =
                  vadResult.skippedLowContrast > 0
                    ? ` · preserved ${vadResult.skippedLowContrast} music/noisy line(s)`
                    : '';
                appendLog(
                  'Timing Sync',
                  `[Timing Sync] Chunk ${chunkIndex + 1}/${totalChunks}: Snapped ${
                    vadResult.snappedLines
                  }/${vadResult.totalLines} lines (lead-in: ${
                    settings.subtitleLeadInMs ?? 50
                  }ms, linger: ${settings.subtitleLingerMs ?? 450}ms · onset: ${
                    vadResult.onsetSnapped
                  }, offset: ${vadResult.offsetSnapped}, avg shift: ${
                    vadResult.avgShiftMs
                  }ms${skipNote}).`,
                  'info'
                );
              }
              return vadResult.segments;
            };

            if (!hasGroqKey) {
              throw new Error(
                settings.uiLanguage === 'my'
                  ? 'STAGE_POOL_EXHAUSTED: Stage 1/2A Audio STT အတွက် Groq API Key (gsk_...) လိုအပ်ပါသည် — Settings တွင် Groq API Key ထည့်သွင်းပေးပါ။ | Stage 1/2A Audio STT requires a Groq API Key (gsk_...) in Settings (0% Gemini Quota).'
                  : 'STAGE_POOL_EXHAUSTED: Stage 1/2A Audio STT requires a Groq API Key (gsk_...) in Settings (0% Gemini Quota). | Stage 1/2A Audio STT အတွက် Groq API Key (gsk_...) လိုအပ်ပါသည်။'
              );
            }

            stage2APct = Math.round((startWhisperChunkIdx / chunks.length) * 100);
            emitStage2Progress(
              `Stage 2/4: Transcribing audio chunks (${startWhisperChunkIdx + 1}/${chunks.length}) via Groq Dedicated STT (whisper-large-v3 -> whisper-large-v3-turbo, 0% Gemini Quota)...`
            );

            const sttSegments = await transcribeAudioChunksWithGemini(
              chunks,
              settings.geminiModel,
              (msg, lvl) => appendLog('Stage 2', msg, lvl),
              (pct, subText) => {
                stage2APct = pct;
                stage2ASubText = subText || '';
                emitStage2Progress();
              },
              {
                startChunkIndex: startWhisperChunkIdx,
                existingSegments: startWhisperChunkIdx > 0 ? initialAudioSegments : [],
                shouldAbort: () => abortRef.current,
                interChunkDelaySeconds: settings.chunkCooldownSeconds ?? 2,
                onBeforeMergeChunkSegments: runVadTimingSyncForChunk,
                groqFallback: {
                  groqApiKey: settings.groqApiKey,
                  whisperModel: settings.whisperModel,
                  languageHint:
                    activeProjectSourceLang === 'zh' || activeProjectSourceLang === 'en'
                      ? activeProjectSourceLang
                      : undefined,
                  glossaryEntries: activeGlossaryEntries,
                },
                onActiveGeminiKeySwitched: (newActiveKey) => {
                  setSettings((prev) => ({
                    ...prev,
                    geminiApiKey: newActiveKey,
                  }));
                },
                onChunkCompleted: (completedCount, partialSegments) => {
                  const combinedPartial =
                    preservedVisualSegmentsFromPriorRun.length > 0
                      ? [...partialSegments, ...preservedVisualSegmentsFromPriorRun].sort(
                          (a, b) => a.startTime - b.startTime
                        )
                      : partialSegments;
                  setSegments(combinedPartial);
                  saveTranscriptBackupToLocalStorage(combinedPartial, activeBaseName);
                  setCheckpoint((prev) => ({
                    ...prev,
                    totalAudioChunks: chunks.length,
                    completedWhisperChunks: completedCount,
                    stage1Completed: true,
                    stage2Completed: completedCount >= chunks.length,
                    lastUpdatedAt: new Date().toISOString(),
                  }));
                },
                onGracefulPause: ({ completedChunks, totalChunks, segments: pausedSegments }) => {
                  const combinedPaused =
                    preservedVisualSegmentsFromPriorRun.length > 0
                      ? [...pausedSegments, ...preservedVisualSegmentsFromPriorRun].sort(
                          (a, b) => a.startTime - b.startTime
                        )
                      : pausedSegments;
                  if (combinedPaused.length > 0) {
                    setSegments(combinedPaused);
                    saveTranscriptBackupToLocalStorage(combinedPaused, activeBaseName);
                  }
                  setCheckpoint((prev) => ({
                    ...prev,
                    totalAudioChunks: totalChunks,
                    completedWhisperChunks: completedChunks,
                    stage1Completed: true,
                    stage2Completed: false,
                    lastUpdatedAt: new Date().toISOString(),
                  }));
                },
              }
            );

            if (sttSegments.length === 0) {
              throw new Error('Groq Audio STT returned 0 speech segments for this audio track.');
            }

            stage2APct = 100;
            stage2ASubText = `${sttSegments.length} spoken lines`;
            emitStage2Progress();
            setSegments(sttSegments);
            saveTranscriptBackupToLocalStorage(sttSegments, activeBaseName);
            setCheckpoint((prev) => ({
              ...prev,
              completedWhisperChunks: chunks.length,
              stage2Completed: true,
              lastUpdatedAt: new Date().toISOString(),
            }));

            if (currentFingerprint && onUpdateMasterCache) {
              const maxEndSec = sttSegments.reduce(
                (max, s) => Math.max(max, Number(s.endTime) || 0),
                0
              );
              onUpdateMasterCache(
                {
                  videoFingerprint: currentFingerprint,
                  videoName: targetMediaForCache?.name || activeBaseName,
                  durationSec: maxEndSec,
                  audioSegments: sttSegments,
                },
                targetMediaForCache
              );
            }

            return sttSegments;
          } catch (stage2AErr) {
            // Only abort parallel Stage 2B on explicit user pause/cancel; if Stage 2A paused on rate limit,
            // let any already-finishing Stage 2B work settle cleanly so checkpoint can preserve it.
            const errMsg = stage2AErr instanceof Error ? stage2AErr.message : String(stage2AErr);
            if (errMsg === 'PIPELINE_PAUSED_BY_USER') {
              visionController?.abort();
            }
            throw stage2AErr;
          }
        };

        interface Stage2BVisionOutcome {
          completed: boolean;
          captions: VisualOcrCaption[];
          ocrResult: VisionOcrExtractionResult | null;
          fromMasterCache?: boolean;
        }

        let latestPartialVisionCaptions: VisualOcrCaption[] = [];

        const runStage2BVisionOcr = async (
          audioGuideSegments: SubtitleSegment[]
        ): Promise<Stage2BVisionOutcome> => {
          if (!needsStage2B || !visionController) {
            return { completed: false, captions: [], ocrResult: null };
          }

          // SLICE 3 MASTER CACHE HIT — STAGE 2B (UNIFIED VISION OCR & SCENE LOG):
          // On a fresh Generate run (`!resumeMode`), only reuse cache if it actually contains >0 OCR segments
          // (prevents an old empty scan from permanently locking out Vision OCR).
          const cachedOcrSegs = masterAnalysisCache?.visualOcrSegments || [];
          if (
            currentFingerprint &&
            masterAnalysisCache?.videoFingerprint === currentFingerprint &&
            masterAnalysisCache.visualOcrScanned &&
            (resumeMode || cachedOcrSegs.length > 0)
          ) {
            const cachedCaptions = segmentsToVisualOcrCaptions(cachedOcrSegs);
            if (masterAnalysisCache.visualSceneLog) {
              activeVisualSceneLog = masterAnalysisCache.visualSceneLog;
            }
            appendLog(
              'Stage 2B',
              `Reusing cached 1-Pass Unified Master Vision (${cachedCaptions.length} spatial caption(s) + English scene log from MasterAnalysisCache — 0 Vision API calls).`,
              'success'
            );
            stage2BPct = 100;
            stage2BSubText = `${cachedCaptions.length} cached visual captions`;
            emitStage2Progress();
            return {
              completed: true,
              captions: cachedCaptions,
              ocrResult: {
                captions: cachedCaptions,
                visualOcrSegments: cachedOcrSegs,
                visualSceneLog: masterAnalysisCache.visualSceneLog || '',
                scannedFrames: 0,
                contactSheetsCount: 0,
                succeededSheets: 0,
                failedSheets: 0,
                providerUsed: 'gemini',
                modelsUsed: ['cached_master_analysis'],
              },
              fromMasterCache: true,
            };
          }

          const visionVideoSource =
            explicitMediaFile || selectedFile || (await loadMediaFileFromIDB(activeProjectId));
          const isVideoMedia = Boolean(
            visionVideoSource &&
              (visionVideoSource.type.startsWith('video/') ||
                /\.(mp4|mkv|mov|webm|avi)$/i.test(visionVideoSource.name))
          );

          if (!visionVideoSource || !isVideoMedia) {
            appendLog(
              'Vision OCR',
              '[Vision OCR] Audio-only source detected — skipping on-screen frame scan.',
              'info'
            );
            stage2BPct = 100;
            stage2BSubText = 'Audio-only skipped';
            emitStage2Progress();
            return { completed: true, captions: [], ocrResult: null };
          }

          // Incremental sheet-by-sheet Resume from MasterAnalysisCache if a prior Vision pass paused mid-way
          const canResumePartialVision =
            Boolean(currentFingerprint) &&
            masterAnalysisCache?.videoFingerprint === currentFingerprint &&
            !masterAnalysisCache.visualOcrScanned &&
            typeof masterAnalysisCache.visualLastScannedSec === 'number' &&
            masterAnalysisCache.visualLastScannedSec > 0;
          const resumeStartAfterSec = canResumePartialVision
            ? masterAnalysisCache!.visualLastScannedSec!
            : 0;
          const resumeExistingCaptions = canResumePartialVision
            ? segmentsToVisualOcrCaptions(masterAnalysisCache?.visualOcrSegments || [])
            : [];
          const resumeExistingSceneLog = canResumePartialVision
            ? masterAnalysisCache?.visualSceneLog || ''
            : '';

          try {
            appendLog(
              'Stage 2B',
              resumeStartAfterSec > 0
                ? `[1-Pass Streaming Vision · Resume] Resuming adaptive 4-panel scan after ${resumeStartAfterSec.toFixed(1)}s (${resumeExistingCaptions.length} cached caption(s) preserved)...`
                : `[1-Pass Streaming Vision Turbo] Streaming audio-guided adaptive sampling (1.0s silent / 1.25s dialogue · ${audioGuideSegments.length} audio span(s)) from "${visionVideoSource.name}"...`,
              'info'
            );

            const visionConcurrency = getVisionConcurrencyCapacity();
            const ocrResult = await streamExtractOnScreenDialogueFromVideo(
              visionVideoSource,
              {
                audioSegments: audioGuideSegments,
                silentIntervalSec: 1.0,
                dialogueIntervalSec: 1.25,
                startAfterSec: resumeStartAfterSec > 0 ? resumeStartAfterSec : undefined,
                maxWidth: 640,
                signal: visionController.signal,
              },
              {
                auto6PanelGrid: true,
                intervalSec: 1.1,
                concurrency: visionConcurrency,
                interBatchDelaySeconds: Math.min(12, settings.chunkCooldownSeconds ?? 6),
                geminiApiKey: settings.geminiApiKey,
                geminiApiKeyPool: settings.geminiApiKeyPool,
                groqApiKey: settings.groqApiKey,
                groqApiKeyPool: settings.groqApiKeyPool,
                existingCaptions: resumeExistingCaptions,
                existingSceneLog: resumeExistingSceneLog,
                onSheetCompleted: (partial) => {
                  latestPartialVisionCaptions = partial.captions;
                  if (partial.visualSceneLog) {
                    activeVisualSceneLog = partial.visualSceneLog;
                  }
                  if (currentFingerprint && onUpdateMasterCache) {
                    onUpdateMasterCache(
                      {
                        videoFingerprint: currentFingerprint,
                        videoName: targetMediaForCache?.name || activeBaseName,
                        visualOcrSegments: partial.visualOcrSegments,
                        visualOcrScanned: false,
                        visualLastScannedSec: partial.lastScannedSec,
                        ...(partial.visualSceneLog
                          ? {
                              visualSceneLog: partial.visualSceneLog,
                              visualSceneLogMode: 'unified_ocr_6panel',
                            }
                          : {}),
                      },
                      targetMediaForCache
                    );
                  }
                },
                shouldAbort: () => abortRef.current,
                signal: visionController.signal,
                onLog: (msg, lvl) => appendLog('Stage 2B', msg, lvl),
                onProgress: (ocrPct, subText) => {
                  stage2BPct = Math.max(5, Math.round(ocrPct));
                  stage2BSubText = subText || `4-Panel Streaming Vision: ${ocrPct}%`;
                  emitStage2Progress();
                },
              }
            );

            if (abortRef.current || visionController.signal.aborted) {
              throw new Error('PIPELINE_PAUSED_BY_USER');
            }

            if (ocrResult.scannedFrames === 0 && ocrResult.contactSheetsCount === 0) {
              if (canResumePartialVision) {
                const preservedOcrSegs = masterAnalysisCache?.visualOcrSegments || [];
                const preservedSceneLog = resumeExistingSceneLog;
                if (preservedSceneLog) {
                  activeVisualSceneLog = preservedSceneLog;
                }
                stage2BPct = 100;
                stage2BSubText = `${resumeExistingCaptions.length} visual captions (resumed)`;
                emitStage2Progress();
                return {
                  completed: true,
                  captions: resumeExistingCaptions,
                  ocrResult: {
                    captions: resumeExistingCaptions,
                    visualOcrSegments: preservedOcrSegs,
                    visualSceneLog: preservedSceneLog,
                    scannedFrames: 0,
                    contactSheetsCount: 0,
                    succeededSheets: 0,
                    failedSheets: 0,
                    providerUsed: 'gemini',
                    modelsUsed: ['cached_master_analysis'],
                  },
                };
              }
              const noFramesMsg =
                'ဗီဒီယိုဖရိမ်များ ထုတ်ယူ၍ မရပါ (Browser decoder နှင့် FFmpeg နှစ်ခုလုံး မအောင်မြင်ပါ) — ဗီဒီယိုဖိုင်ကို စစ်ဆေးပါ။';
              appendLog(
                'Vision OCR',
                `[Vision OCR] ${noFramesMsg}`,
                'error'
              );
              if (currentFingerprint && onUpdateMasterCache) {
                onUpdateMasterCache(
                  {
                    videoFingerprint: currentFingerprint,
                    videoName: targetMediaForCache?.name || activeBaseName,
                    visualOcrScanned: false,
                    visualOcrError: noFramesMsg,
                  },
                  targetMediaForCache
                );
              }
              stage2BPct = 100;
              stage2BSubText = '0 video frames sampled';
              emitStage2Progress();
              return { completed: false, captions: [], ocrResult: null };
            }

            if (ocrResult.visualSceneLog) {
              activeVisualSceneLog = ocrResult.visualSceneLog;
            }

            const failedRatio =
              ocrResult.contactSheetsCount > 0
                ? ocrResult.failedSheets / ocrResult.contactSheetsCount
                : 0;
            const allSheetsFailed =
              ocrResult.contactSheetsCount > 0 && ocrResult.succeededSheets === 0;
            const tooManySheetsFailed =
              ocrResult.contactSheetsCount > 0 && (allSheetsFailed || failedRatio > 0.3);

            stage2BPct = 100;
            stage2BSubText = tooManySheetsFailed
              ? `${ocrResult.succeededSheets}/${ocrResult.contactSheetsCount} Vision sheets succeeded (Failed: ${ocrResult.failedSheets})`
              : `${ocrResult.captions.length} visual captions + scene log`;
            emitStage2Progress();

            if (tooManySheetsFailed) {
              const failNote =
                settings.uiLanguage === 'my'
                  ? `Sheet ${ocrResult.succeededSheets}/${ocrResult.contactSheetsCount} ခုသာ အောင်မြင် (Failed: ${ocrResult.failedSheets})`
                  : `${ocrResult.succeededSheets}/${ocrResult.contactSheetsCount} sheets succeeded (Failed: ${ocrResult.failedSheets})`;
              if (currentFingerprint && onUpdateMasterCache) {
                onUpdateMasterCache(
                  {
                    videoFingerprint: currentFingerprint,
                    videoName: targetMediaForCache?.name || activeBaseName,
                    visualOcrScanned: false,
                    visualOcrError: failNote,
                  },
                  targetMediaForCache
                );
              }
              appendLog(
                'Vision OCR',
                settings.uiLanguage === 'my'
                  ? `Vision OCR ပြီးစီး (မပြည့်စုံပါ): ${ocrResult.succeededSheets}/${ocrResult.contactSheetsCount} sheets အောင်မြင်, Floating captions ${ocrResult.captions.length} ခု တွေ့ရှိ (Failed: ${ocrResult.failedSheets} > 30%) — visualOcrCompleted=false ထားရှိထားသဖြင့် Resume ဖြင့် ဆက်ဖတ်နိုင်ပါသည်။`
                  : `[Vision OCR] Incomplete (${ocrResult.succeededSheets}/${ocrResult.contactSheetsCount} sheets succeeded, Failed: ${ocrResult.failedSheets} > 30%) — found ${ocrResult.captions.length} caption(s); keeping visualOcrCompleted=false so Resume can finish remaining sheets.`,
                'warn'
              );
              return {
                completed: false,
                captions: ocrResult.captions,
                ocrResult,
              };
            }

            if (currentFingerprint && onUpdateMasterCache) {
              onUpdateMasterCache(
                {
                  videoFingerprint: currentFingerprint,
                  videoName: targetMediaForCache?.name || activeBaseName,
                  visualOcrError: undefined,
                },
                targetMediaForCache
              );
            }

            return {
              completed: true,
              captions: ocrResult.captions,
              ocrResult,
            };
          } catch (visionErr) {
            const vMsg = visionErr instanceof Error ? visionErr.message : String(visionErr);
            if (
              vMsg === 'PIPELINE_PAUSED_BY_USER' ||
              vMsg.includes('STAGE_POOL_EXHAUSTED') ||
              vMsg.includes('GATEWAY_HTML_ERROR')
            ) {
              throw visionErr;
            }
            if (currentFingerprint && onUpdateMasterCache) {
              onUpdateMasterCache(
                {
                  videoFingerprint: currentFingerprint,
                  videoName: targetMediaForCache?.name || activeBaseName,
                  visualOcrScanned: false,
                  visualOcrError: vMsg.slice(0, 180),
                },
                targetMediaForCache
              );
            }
            appendLog(
              'Vision OCR',
              `[Vision OCR] အမှားကြောင့် Stage 2B ကျော်လွန်ခဲ့သည် (${vMsg}) — Audio transcript ဖြင့် Stage 3 ဆက်လက်လုပ်ဆောင်ပါမည်။`,
              'error'
            );
            stage2BPct = 100;
            return { completed: false, captions: [], ocrResult: null };
          }
        };

        try {
          // Run Stage 2A Audio STT first (fast ~3-6s via Groq Whisper), then feed audioSegments
          // into Stage 2B Audio-Guided 4-Panel Unified Master Vision (1.5s silent / 2.0s dialogue).
          const [audioSettled] = await Promise.allSettled([runStage2AAudioStt()]);
          if (audioSettled.status === 'rejected') {
            throw audioSettled.reason;
          }

          const completedAudioSegs = audioSettled.value;
          currentSegments = completedAudioSegs;

          let visionSettled: PromiseSettledResult<Stage2BVisionOutcome>;
          if (needsStage2B && !abortRef.current) {
            [visionSettled] = await Promise.allSettled([runStage2BVisionOcr(completedAudioSegs)]);
          } else {
            visionSettled = {
              status: 'fulfilled',
              value: { completed: false, captions: [], ocrResult: null },
            };
          }

          if (visionSettled.status === 'rejected') {
            const vErrMsg =
              visionSettled.reason instanceof Error
                ? visionSettled.reason.message
                : String(visionSettled.reason);
            if (
              vErrMsg === 'PIPELINE_PAUSED_BY_USER' ||
              vErrMsg.includes('STAGE_POOL_EXHAUSTED') ||
              vErrMsg.includes('GATEWAY_HTML_ERROR')
            ) {
              // Preserve completed Stage 2A audio segments + any partial Vision OCR captions read before pause/exhaustion
              if (completedAudioSegs.length > 0) {
                const savedSegmentsOnPause =
                  latestPartialVisionCaptions.length > 0
                    ? mergeAudioAndVisualDialogue(completedAudioSegs, latestPartialVisionCaptions)
                        .mergedSegments
                    : completedAudioSegs;
                setSegments(savedSegmentsOnPause);
                saveTranscriptBackupToLocalStorage(savedSegmentsOnPause, activeBaseName);
              }
              setCheckpoint((prev) => ({
                ...prev,
                completedWhisperChunks: chunks.length,
                stage1Completed: true,
                stage2Completed: true,
                visualOcrCompleted: false,
                lastUpdatedAt: new Date().toISOString(),
              }));
              appendLog(
                'Vision OCR',
                `[Checkpoint Saved] Stage 2A Audio STT (${completedAudioSegs.length} segment(s)) + completed Vision sheets saved in MasterAnalysisCache — Resume will continue from the exact next unscanned sheet.`,
                'warn'
              );
              throw visionSettled.reason;
            }
          }

          const visionStageResult: Stage2BVisionOutcome =
            visionSettled.status === 'fulfilled'
              ? visionSettled.value
              : { completed: false, captions: [], ocrResult: null };

          if (visionStageResult.ocrResult) {
            if (visionStageResult.ocrResult.visualSceneLog) {
              activeVisualSceneLog = visionStageResult.ocrResult.visualSceneLog;
            }
            if (
              !visionStageResult.fromMasterCache &&
              currentFingerprint &&
              onUpdateMasterCache
            ) {
              onUpdateMasterCache(
                {
                  videoFingerprint: currentFingerprint,
                  videoName: targetMediaForCache?.name || activeBaseName,
                  visualOcrSegments: visionStageResult.ocrResult.visualOcrSegments,
                  visualOcrScanned: visionStageResult.completed,
                  ...(visionStageResult.completed ? { visualLastScannedSec: undefined } : {}),
                  ...(visionStageResult.ocrResult.visualSceneLog
                    ? {
                        visualSceneLog: visionStageResult.ocrResult.visualSceneLog,
                        visualSceneLogMode: 'unified_ocr_6panel',
                      }
                    : {}),
                },
                targetMediaForCache
              );
            }

            if (visionStageResult.captions.length > 0 || visionStageResult.completed) {
              const mergeRes = mergeAudioAndVisualDialogue(
                currentSegments,
                visionStageResult.captions
              );
              currentSegments = mergeRes.mergedSegments;
              setSegments(currentSegments);
              saveTranscriptBackupToLocalStorage(currentSegments, activeBaseName);

              const ocrResult = visionStageResult.ocrResult;
              if (!visionStageResult.fromMasterCache && visionStageResult.completed) {
                const providerLabel =
                  ocrResult.providerUsed === 'groq'
                    ? 'Groq Qwen Vision'
                    : ocrResult.providerUsed === 'gemini'
                    ? 'Gemini Vision'
                    : ocrResult.providerUsed === 'mixed'
                    ? 'Gemini + Groq Vision'
                    : 'None';
                const modelsLabel =
                  ocrResult.modelsUsed.length > 0 ? ocrResult.modelsUsed.join(', ') : 'n/a';

                appendLog(
                  'Vision OCR',
                  `Vision OCR ပြီးစီး: ${ocrResult.succeededSheets}/${ocrResult.contactSheetsCount} sheets အောင်မြင်, Floating captions ${mergeRes.keptVisualCount} ခု တွေ့ရှိ (Failed: ${ocrResult.failedSheets} · Filtered duplicates: ${mergeRes.discardedDuplicatesCount} · ${providerLabel} [${modelsLabel}])`,
                  mergeRes.keptVisualCount > 0 ? 'success' : 'info'
                );
              }

              // Auto-align Blur Box to the detected burned-in subtitle coordinates from Vision OCR
              applyAutoBlurFromOcr(visionStageResult.captions);
              if (mergeRes.keptVisualCount > 0 && onChangeOverlayStyle) {
                onChangeOverlayStyle((prev) =>
                  prev.showVisualCaptions === false ? { ...prev, showVisualCaptions: true } : prev
                );
              }
            }
          } else if (latestPartialVisionCaptions.length > 0) {
            const partialMergeRes = mergeAudioAndVisualDialogue(
              currentSegments,
              latestPartialVisionCaptions
            );
            currentSegments = partialMergeRes.mergedSegments;
            setSegments(currentSegments);
            saveTranscriptBackupToLocalStorage(currentSegments, activeBaseName);
            if (partialMergeRes.keptVisualCount > 0 && onChangeOverlayStyle) {
              onChangeOverlayStyle((prev) =>
                prev.showVisualCaptions === false ? { ...prev, showVisualCaptions: true } : prev
              );
            }
          }

          if (visionStageResult.completed) {
            // Persist explicit visualOcrCompleted=true ONLY when scan succeeded cleanly (<=30% failure)
            setCheckpoint((prev) => ({
              ...prev,
              stage2Completed: true,
              visualOcrCompleted: true,
              lastUpdatedAt: new Date().toISOString(),
            }));
          } else if (preservedVisualSegmentsFromPriorRun.length > 0) {
            // Re-merge visual OCR captions saved during an earlier paused run against the newly finished audio transcript
            const preservedAsVisualCaptions: VisualOcrCaption[] =
              preservedVisualSegmentsFromPriorRun.map((v) => ({
                start: v.startTime,
                end: v.endTime,
                text: v.originalText,
                xPct: v.position?.xPct,
                yPct: v.position?.yPct,
                speakerHint: v.speakerHint,
                sceneSpeakerHint: v.sceneSpeakerHint,
              }));
            const reMergeRes = mergeAudioAndVisualDialogue(
              currentSegments,
              preservedAsVisualCaptions
            );
            currentSegments = reMergeRes.mergedSegments;
            setSegments(currentSegments);
            saveTranscriptBackupToLocalStorage(currentSegments, activeBaseName);
            appendLog(
              'Vision OCR',
              `[Checkpoint Restored] Merged ${reMergeRes.keptVisualCount} preserved Stage 2B spatial caption(s) (${reMergeRes.discardedDuplicatesCount} duplicate(s) filtered) with ${reMergeRes.audioCount} completed spoken line(s).`,
              'info'
            );
          }
        } finally {
          visionAbortControllerRef.current = null;
        }
      }

      if (abortRef.current) {
        throw new Error('PIPELINE_PAUSED_BY_USER');
      }

      // STAGE 3: Zero-Click Auto-Glossary Pre-Pass + Context-Aware Burmese / Slang Localization
      activeStageNumber = 3;
      let effectiveGlossaryEntries = activeGlossaryEntries;
      const stage3GlossaryKey = buildAutoGlossaryTranscriptKey(
        currentSegments,
        checkpoint.mediaFileName
      );
      const shouldRunAutoGlossary =
        onAutoExtractAndMergeGlossary &&
        currentSegments.length >= 4 &&
        (!resumeMode || autoGlossaryTranscriptKeyRef.current !== stage3GlossaryKey);
      if (shouldRunAutoGlossary) {
        setProgress({
          stage: 'stage3_gemini',
          stageNumber: 3,
          percent: 52,
          currentTask:
            settings.uiLanguage === 'my'
              ? resumeMode
                ? 'အဆင့် ၃/၄ (Resume): ဇာတ်ကောင်အမည်နှင့် နာမ်စားများ (Auto-Glossary) စစ်ထုတ်နေသည်...'
                : 'အဆင့် ၃/၄: ဇာတ်ကောင်အမည်နှင့် နာမ်စားများ (Auto-Glossary) အလိုအလျောက် စစ်ထုတ်နေသည်...'
              : resumeMode
              ? 'Stage 3/4 (Resume): Auto-extracting character glossary & pronouns before translation...'
              : 'Stage 3/4: Auto-extracting character glossary & pronouns before translation...',
        });
        effectiveGlossaryEntries = await onAutoExtractAndMergeGlossary(currentSegments);
        autoGlossaryTranscriptKeyRef.current = stage3GlossaryKey;
        if (resumeMode) {
          appendLog(
            'Auto-Glossary',
            settings.uiLanguage === 'my'
              ? 'Stage 2 နောက်ပိုင်း Resume ဖြင့် Stage 3 စမီက Auto-Glossary ပြန်လည် စစ်ထုတ်ပြီးပါပြီ။'
              : 'Auto-Glossary re-ran before Stage 3 resume (post–Stage 2 pause).',
            'info'
          );
        }
      }

      if (abortRef.current) {
        throw new Error('PIPELINE_PAUSED_BY_USER');
      }

      setProgress({
        stage: 'stage3_gemini',
        stageNumber: 3,
        percent: 55,
        currentTask: `Stage 3/4: Localizing ${currentSegments.length} lines via ${settings.geminiModel}...`,
      });
      appendLog(
        'Stage 3',
        `${resumeMode ? 'Resuming' : 'Starting'} ${settings.geminiBatchSize ?? 70}-line chunk translation (${settings.genre}${
          settings.slangMode ? ' + Myanmar Slang Mode' : ''
        } · Cooldown: ${settings.chunkCooldownSeconds ?? 2}s · Glossary: ${effectiveGlossaryEntries.length} terms)...`,
        'info'
      );

      const localizedSegments = await translateSubtitlesInBatches(
        currentSegments,
        settings.geminiModel,
        settings.genre,
        settings.slangMode,
        settings.targetLanguage,
        (msg, lvl) => appendLog('Stage 3', msg, lvl),
        (pct, subText) =>
          setProgress({
            stage: 'stage3_gemini',
            stageNumber: 3,
            percent: 55 + Math.round(pct * 0.45),
            currentTask: 'Stage 3/4: Context-Aware Localization via Gemini',
            subProgressText: subText,
          }),
        (partialSegments) => {
          setSegments(partialSegments);
          setCheckpoint((prev) => ({
            ...prev,
            lastUpdatedAt: new Date().toISOString(),
          }));
        },
        {
          onlyUntranslated: resumeMode,
          shouldAbort: () => abortRef.current,
          glossaryEntries: effectiveGlossaryEntries,
          batchSize: settings.geminiBatchSize ?? 70,
          interChunkDelaySeconds: settings.chunkCooldownSeconds ?? 2,
          visualSceneLog: activeVisualSceneLog || undefined,
        }
      );

      const polishedSegments = applyQualityEngine(
        localizedSegments,
        undefined,
        effectiveGlossaryEntries
      );
      const remainingAfterStage3 = polishedSegments.filter((s) => !s.burmeseText.trim()).length;
      setSegments(polishedSegments);
      setCheckpoint((prev) => ({
        ...prev,
        stage3Completed: remainingAfterStage3 === 0,
        lastUpdatedAt: new Date().toISOString(),
      }));

      // STAGE 4: Ready in Interactive Editor
      setProgress({
        stage: 'stage4_ready',
        stageNumber: 4,
        percent: 100,
        currentTask:
          settings.uiLanguage === 'my'
            ? `အဆင့် ၄/၄ ပြီးဆုံးပါပြီ! စာတန်းထိုး ${polishedSegments.length} ကြောင်း အသင့်ဖြစ်ပါပြီ။`
            : `Stage 4/4: Complete! ${polishedSegments.length} subtitles ready for review and UTF-8 .srt export.`,
        subProgressText: 'All 4 stages finished and auto-saved. Review lines below or click "Download .srt".',
      });
      appendLog(
        'Stage 4',
        `Pipeline completed! ${polishedSegments.length} subtitle lines localized, polished, and saved.`,
        'success'
      );
      return polishedSegments;
    } catch (err) {
      if (err instanceof RateLimitGracefulPauseError) {
        if (err.segments.length > 0) {
          setSegments(err.segments);
          saveTranscriptBackupToLocalStorage(err.segments, activeBaseName);
        }
        setCheckpoint((prev) => ({
          ...prev,
          totalAudioChunks: err.totalChunks,
          completedWhisperChunks: err.completedChunks,
          stage1Completed: true,
          stage2Completed: false,
          lastUpdatedAt: new Date().toISOString(),
        }));
        const diagnosis = classifyPipelineStopReason(err.message, activeStageNumber);
        setProgress((prev) => ({
          ...prev,
          stage: 'error',
          stageNumber: activeStageNumber,
          currentTask:
            settings.uiLanguage === 'my' ? diagnosis.titleMy : diagnosis.titleEn,
          subProgressText:
            settings.uiLanguage === 'my'
              ? `Chunk ${err.completedChunks}/${err.totalChunks} ပြီးစီးပြီး (${err.segments.length} ကြောင်း သိမ်းပြီး) — "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန်" ဖြင့် ဆက်လုပ်နိုင်ပါသည်။`
              : `Checkpoint saved at chunk ${err.completedChunks}/${err.totalChunks} (${err.segments.length} lines) — ready to resume.`,
          errorDetail: err.message,
        }));
        appendLog(
          'Checkpoint',
          `${diagnosis.titleMy} — Chunk ${err.completedChunks}/${err.totalChunks} (${err.segments.length} lines saved).`,
          'warn'
        );
        return;
      }

      const msg = err instanceof Error ? err.message : String(err);
      const diagnosis = classifyPipelineStopReason(msg, activeStageNumber);
      setProgress((prev) => ({
        ...prev,
        stage: 'error',
        stageNumber: activeStageNumber,
        currentTask:
          settings.uiLanguage === 'my' ? diagnosis.titleMy : diagnosis.titleEn,
        subProgressText:
          settings.uiLanguage === 'my' ? diagnosis.reasonMy : diagnosis.reasonEn,
        errorDetail: msg,
      }));
      if (msg === 'PIPELINE_PAUSED_BY_USER') {
        appendLog(
          'Checkpoint',
          `${diagnosis.titleMy} — ${diagnosis.reasonMy}`,
          'warn'
        );
      } else {
        appendLog(
          'ရပ်တန့်ရသည့် အကြောင်းအရင်း',
          `${diagnosis.titleMy} — ${diagnosis.reasonMy} | ဖြေရှင်းနည်း: ${diagnosis.solutionMy} [Raw: ${msg}]`,
          'error'
        );
      }
    } finally {
      setIsProcessing(false);
      abortRef.current = false;
      await releasePipelineKeepAlive();
    }
  };

  const handleRunGeminiOnly = async (
    onlyUntranslated = false,
    explicitSegments?: SubtitleSegment[]
  ): Promise<SubtitleSegment[] | null> => {
    const sourceSegments = explicitSegments ?? segments;
    if (sourceSegments.length === 0) return null;

    abortRef.current = false;
    setIsProcessing(true);
    await acquirePipelineKeepAlive();
    try {
      let effectiveGlossaryEntries = activeGlossaryEntries;
      const geminiOnlyGlossaryKey = buildAutoGlossaryTranscriptKey(
        sourceSegments,
        checkpoint.mediaFileName
      );
      const shouldRunAutoGlossary =
        onAutoExtractAndMergeGlossary &&
        sourceSegments.length >= 4 &&
        (!onlyUntranslated || autoGlossaryTranscriptKeyRef.current !== geminiOnlyGlossaryKey);
      if (shouldRunAutoGlossary) {
        setProgress({
          stage: 'stage3_gemini',
          stageNumber: 3,
          percent: 3,
          currentTask:
            settings.uiLanguage === 'my'
              ? onlyUntranslated
                ? 'အဆင့် ၃/၄ (Resume): Auto-Glossary စစ်ထုတ်နေသည်...'
                : 'အဆင့် ၃/၄: ဇာတ်ကောင်အမည်နှင့် နာမ်စားများ (Auto-Glossary) အလိုအလျောက် စစ်ထုတ်နေသည်...'
              : onlyUntranslated
              ? 'Stage 3/4 (Resume): Auto-extracting glossary before translation...'
              : 'Stage 3/4: Auto-extracting character glossary & pronouns before translation...',
        });
        effectiveGlossaryEntries = await onAutoExtractAndMergeGlossary(sourceSegments);
        autoGlossaryTranscriptKeyRef.current = geminiOnlyGlossaryKey;
      }

      setProgress({
        stage: 'stage3_gemini',
        stageNumber: 3,
        percent: 5,
        currentTask: `Stage 3/4: Translating ${sourceSegments.length} lines via ${settings.geminiModel} (Glossary: ${effectiveGlossaryEntries.length} terms)...`,
      });

      const updated = await translateSubtitlesInBatches(
        sourceSegments,
        settings.geminiModel,
        settings.genre,
        settings.slangMode,
        settings.targetLanguage,
        (msg, lvl) => appendLog('Stage 3', msg, lvl),
        (pct, subText) =>
          setProgress({
            stage: 'stage3_gemini',
            stageNumber: 3,
            percent: pct,
            currentTask: 'Stage 3/4: Context-Aware Localization via Gemini',
            subProgressText: subText,
          }),
        (partial) => {
          setSegments(partial);
          setCheckpoint((prev) => ({
            ...prev,
            stage2Completed: true,
            lastUpdatedAt: new Date().toISOString(),
          }));
        },
        {
          onlyUntranslated,
          shouldAbort: () => abortRef.current,
          glossaryEntries: effectiveGlossaryEntries,
          batchSize: settings.geminiBatchSize ?? 70,
          interChunkDelaySeconds: settings.chunkCooldownSeconds ?? 2,
          visualSceneLog:
            selectedFile &&
            masterAnalysisCache?.videoFingerprint === getVideoFingerprint(selectedFile)
              ? masterAnalysisCache.visualSceneLog
              : undefined,
        }
      );

      const polishedUpdated = applyQualityEngine(updated, undefined, effectiveGlossaryEntries);
      const remainingBlank = polishedUpdated.filter((s) => !s.burmeseText.trim()).length;
      setSegments(polishedUpdated);
      setCheckpoint((prev) => ({
        ...prev,
        stage2Completed: true,
        stage3Completed: remainingBlank === 0,
        lastUpdatedAt: new Date().toISOString(),
      }));
      setProgress({
        stage: 'stage4_ready',
        stageNumber: 4,
        percent: 100,
        currentTask:
          settings.uiLanguage === 'my'
            ? remainingBlank > 0
              ? `စာကြောင်း ${polishedUpdated.length - remainingBlank}/${polishedUpdated.length} ပြန်ပြီး (ကျန် ${remainingBlank} ကြောင်းကို ပြန်ဆက်နိုင်ပါသည်)`
              : `ဘာသာပြန်ခြင်း ပြီးဆုံးပါပြီ! စာကြောင်း ${polishedUpdated.length} ကြောင်း အသင့်ဖြစ်ပါပြီ။`
            : remainingBlank > 0
            ? `Localized ${polishedUpdated.length - remainingBlank}/${polishedUpdated.length} lines (${remainingBlank} remaining to resume).`
            : `Complete! Localized ${polishedUpdated.length} subtitle lines.`,
      });
      return polishedUpdated;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const diagnosis = classifyPipelineStopReason(msg, 3);
      setProgress((prev) => ({
        ...prev,
        stage: 'error',
        stageNumber: 3,
        currentTask:
          settings.uiLanguage === 'my' ? diagnosis.titleMy : diagnosis.titleEn,
        subProgressText:
          settings.uiLanguage === 'my' ? diagnosis.reasonMy : diagnosis.reasonEn,
        errorDetail: msg,
      }));
      if (msg === 'PIPELINE_PAUSED_BY_USER') {
        appendLog('Checkpoint', `${diagnosis.titleMy} — ${diagnosis.reasonMy}`, 'warn');
      } else {
        appendLog(
          'Stage 3 ရပ်တန့်ရသည့် အကြောင်းအရင်း',
          `${diagnosis.titleMy} — ${diagnosis.reasonMy} | ဖြေရှင်းနည်း: ${diagnosis.solutionMy} [Raw: ${msg}]`,
          'error'
        );
      }
      return null;
    } finally {
      setIsProcessing(false);
      abortRef.current = false;
      await releasePipelineKeepAlive();
    }
  };

  const handleSelectMediaFile = async (
    file: File,
    options?: {
      autoStart?: boolean;
      customTitle?: string;
      preserveExistingSubtitles?: boolean;
    }
  ) => {
    const targetProjectId = activeProjectIdRef.current;
    if (options?.preserveExistingSubtitles && segments.length > 0) {
      if (options.customTitle?.trim()) {
        setBaseFileName(options.customTitle.trim());
      }
      await handleAttachPreviewMediaFile(file);
      return;
    }

    setSelectedFile(file);
    setCachedAudioChunks([]);
    autoGlossaryTranscriptKeyRef.current = null;
    setSegments([]);
    const stripped = file.name.replace(/\.[^/.]+$/, '');
    const nextBaseName = options?.customTitle?.trim() || stripped || 'subtitles';
    setBaseFileName(nextBaseName);
    const freshCheckpoint: PipelineCheckpoint = {
      mediaFileName: file.name,
      mediaFileSize: file.size,
      totalAudioChunks: 0,
      completedWhisperChunks: 0,
      stage1Completed: false,
      stage2Completed: false,
      visualOcrCompleted: false,
      stage3Completed: false,
      lastUpdatedAt: new Date().toISOString(),
    };
    setCheckpoint(freshCheckpoint);
    await saveMediaFileToIDB(file, targetProjectId);
    await saveAudioChunksToIDB([], targetProjectId);
    if (activeProjectIdRef.current !== targetProjectId) {
      return;
    }

    // Automatically run zero-token AI Auto-Blur bounding box detection when a video file is loaded
    void handleRunAutoBlurDetection(file);

    setProgress({
      stage: 'idle',
      stageNumber: 0,
      percent: 0,
      currentTask:
        settings.uiLanguage === 'my'
          ? `"${file.name}" (${(file.size / (1024 * 1024)).toFixed(2)} MB) အသင့်ရှိပါသည်။ "${t.startPipelineBtn}" ကိုနှိပ်ပါ။`
          : `Selected "${file.name}" (${(file.size / (1024 * 1024)).toFixed(2)} MB). Click "Start Full Pipeline" to begin.`,
    });
    appendLog(
      'Media',
      `Loaded media file "${file.name}" (${(file.size / (1024 * 1024)).toFixed(2)} MB) and saved to browser IndexedDB.`,
      'info'
    );

    if (options?.autoStart) {
      appendLog(
        'Hybrid Mode',
        `Auto-starting full subtitle pipeline for "${nextBaseName}"...`,
        'info'
      );
      void executePipeline(false, file, nextBaseName);
    }
  };

  const handleImportSrtFile = async (
    file: File,
    options?: {
      autoStartGemini?: boolean;
      customTitle?: string;
    }
  ) => {
    try {
      const text = await file.text();
      const parsed = filterOutDemoSegments(parseSrtString(text));
      if (parsed.length === 0) {
        appendLog('SRT Import', `No valid subtitle blocks found in "${file.name}".`, 'error');
        return;
      }
      const stripped = file.name.replace(/\.[^/.]+$/, '');
      const nextBaseName = options?.customTitle?.trim() || stripped || 'imported_subtitles';
      setBaseFileName(nextBaseName);
      autoGlossaryTranscriptKeyRef.current = null;
      setSegments(parsed);
      saveTranscriptBackupToLocalStorage(parsed, nextBaseName);
      setCheckpoint({
        mediaFileName: selectedFile?.name || file.name,
        mediaFileSize: selectedFile?.size || file.size,
        totalAudioChunks: 0,
        completedWhisperChunks: 0,
        stage1Completed: true,
        stage2Completed: true,
        stage3Completed: false,
        lastUpdatedAt: new Date().toISOString(),
      });
      setProgress({
        stage: 'stage3_gemini',
        stageNumber: 3,
        percent: 50,
        currentTask:
          settings.uiLanguage === 'my'
            ? `"${file.name}" မှ စာကြောင်း ${parsed.length} ကြောင်း တင်သွင်းပြီးပါပြီ။ Gemini ဖြင့် ဘာသာပြန်နိုင်ပါပြီ။`
            : `Imported ${parsed.length} lines from "${file.name}". Ready to translate with Gemini.`,
      });
      appendLog(
        'SRT Import',
        `Imported ${parsed.length} subtitle lines from "${file.name}". Saved to browser storage for Stage 3 Gemini localization.`,
        'success'
      );

      if (options?.autoStartGemini) {
        appendLog(
          'Hybrid Mode',
          `Auto-starting Stage 3 Gemini translation for ${parsed.length} CC subtitle lines (0% Groq Whisper quota used)...`,
          'info'
        );
        void handleRunGeminiOnly(false, parsed);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      appendLog('SRT Import', `Failed to read SRT file: ${msg}`, 'error');
    }
  };

  /**
   * Method 1 + Method 3 Combined:
   * Fetches a YouTube / Bilibili / TikTok / Direct MP4 link via backend yt-dlp + Cookie Auth.
   * - If built-in CC/AI subtitles are found on the video, skips Stage 1 (FFmpeg) and Stage 2 (Groq Whisper)
   *   and immediately translates with Stage 3 (Gemini), while also attaching the downloaded MP4 video if requested.
   * - If no built-in CC subtitles exist on the video, downloads the MP4/audio and runs the full 4-stage pipeline.
   */
  const handleFetchFromUrl = async (
    url: string,
    fetchMode: UrlFetchMode,
    preferredResolution: UrlPreferredResolution,
    cookiesText: string,
    bilibiliSessdata: string,
    cookiesFromBrowser?: BrowserCookieSource
  ) => {
    abortRef.current = false;
    setIsProcessing(true);
    await acquirePipelineKeepAlive();

    // Immediately clear previous video's subtitles, cached audio chunks, and checkpoint
    // so the Video Preview & Editor never display stale subtitles from an earlier video.
    setSegments([]);
    setCachedAudioChunks([]);
    await saveAudioChunksToIDB([], activeProjectId);

    try {
      appendLog(
        'URL Fetcher',
        `Fetching video link via yt-dlp (Mode: ${fetchMode}, Resolution: ${preferredResolution}, Browser Cookie: ${
          cookiesFromBrowser || 'none'
        }, Cookie Auth: ${cookiesText.trim() || bilibiliSessdata.trim() ? 'Enabled' : 'None'})...`,
        'info'
      );

      setProgress({
        stage: 'stage1_ffmpeg',
        stageNumber: 1,
        percent: 10,
        currentTask:
          settings.uiLanguage === 'my'
            ? 'Video Link မှ မူရင်း CC Subtitle နှင့် ဗီဒီယိုဖိုင်ကို ဆွဲထုတ်နေပါသည်...'
            : 'Extracting built-in CC subtitles & media stream from URL...',
      });

      const result = await fetchRemoteVideoAndSubtitles(
        url,
        fetchMode,
        preferredResolution,
        cookiesText,
        bilibiliSessdata,
        (statusText, pct) => {
          setProgress({
            stage: 'stage1_ffmpeg',
            stageNumber: 1,
            percent: pct ?? 35,
            currentTask: statusText,
          });
        },
        cookiesFromBrowser
      );

      const cleanTitle = result.title || 'remote_video';
      setBaseFileName(cleanTitle);

      const freshCheckpoint: PipelineCheckpoint = {
        mediaFileName: result.mediaFile?.name || `${cleanTitle}.mp4`,
        mediaFileSize: result.mediaFile?.size || 0,
        totalAudioChunks: 0,
        completedWhisperChunks: 0,
        stage1Completed: false,
        stage2Completed: false,
        visualOcrCompleted: false,
        stage3Completed: false,
        lastUpdatedAt: new Date().toISOString(),
      };
      setCheckpoint(freshCheckpoint);

      if (result.mediaFile) {
        setSelectedFile(result.mediaFile);
        await saveMediaFileToIDB(result.mediaFile, activeProjectId);
        appendLog(
          'URL Fetcher',
          `Downloaded "${result.mediaFile.name}" (${(
            result.mediaFile.size /
            (1024 * 1024)
          ).toFixed(2)} MB) into Studio Memory.`,
          'success'
        );
      }

      // PATH 1 (Method 3): Built-in CC/AI subtitles were extracted directly from the link!
      if (result.hasSubtitles && result.srtContent) {
        const parsed = filterOutDemoSegments(parseSrtString(result.srtContent));
        if (parsed.length > 0) {
          setSegments(parsed);
          saveTranscriptBackupToLocalStorage(parsed, cleanTitle);
          setCheckpoint({
            mediaFileName: result.mediaFile?.name || `${cleanTitle}.srt`,
            mediaFileSize: result.mediaFile?.size || result.srtContent.length,
            totalAudioChunks: 0,
            completedWhisperChunks: 0,
            stage1Completed: true,
            stage2Completed: true,
            stage3Completed: false,
            lastUpdatedAt: new Date().toISOString(),
          });

          appendLog(
            'Auto CC Subtitle',
            `Extracted ${parsed.length} built-in CC subtitle lines (${
              result.subtitleLang || 'CC'
            }) directly from ${result.extractor}! Skipped Stage 1 & Stage 2 (0% Groq Whisper quota used). Starting Stage 3 Gemini localization...`,
            'success'
          );

          setProgress({
            stage: 'stage3_gemini',
            stageNumber: 3,
            percent: 55,
            currentTask:
              settings.uiLanguage === 'my'
                ? `မူရင်း CC စာတန်းထိုး (${parsed.length} ကြောင်း) ရရှိပြီး! Groq Whisper မလိုဘဲ Gemini ဖြင့် တိုက်ရိုက် ဘာသာပြန်နေပါသည်...`
                : `Extracted ${parsed.length} CC lines! Translating directly via Gemini (Groq Whisper skipped)...`,
          });

          const localized = await translateSubtitlesInBatches(
            parsed,
            settings.geminiModel,
            settings.genre,
            settings.slangMode,
            settings.targetLanguage,
            (msg, lvl) => appendLog('Stage 3', msg, lvl),
            (pct, subText) =>
              setProgress({
                stage: 'stage3_gemini',
                stageNumber: 3,
                percent: 55 + Math.round(pct * 0.45),
                currentTask: 'Stage 3/4: Context-Aware Localization via Gemini',
                subProgressText: subText,
              }),
            (partial) => {
              setSegments(partial);
            },
            {
              onlyUntranslated: false,
              shouldAbort: () => abortRef.current,
              glossaryEntries: activeGlossaryEntries,
              batchSize: settings.geminiBatchSize ?? 70,
              interChunkDelaySeconds: settings.chunkCooldownSeconds ?? 2,
            }
          );

          const polishedLocalized = applyQualityEngine(localized);
          setSegments(polishedLocalized);
          setCheckpoint((prev) => ({
            ...prev,
            stage3Completed: true,
            lastUpdatedAt: new Date().toISOString(),
          }));
          setProgress({
            stage: 'stage4_ready',
            stageNumber: 4,
            percent: 100,
            currentTask:
              settings.uiLanguage === 'my'
                ? `အဆင့် ၄/၄ ပြီးဆုံးပါပြီ! Video Link မှ စာတန်းထိုး ${polishedLocalized.length} ကြောင်း ဘာသာပြန်ပြီး အသင့်ဖြစ်ပါပြီ။`
                : `Stage 4/4 Complete! Localized ${polishedLocalized.length} lines from video link.`,
          });
          setIsProcessing(false);
          return;
        }
      }

      // PATH 2 (Method 1): No built-in CC subtitles on the video — run Stage 1 (FFmpeg) -> Stage 2 (Groq Whisper) -> Stage 3 (Gemini) on the downloaded media file
      if (!result.mediaFile) {
        throw new Error(
          'Neither CC subtitles nor a downloadable media stream were found at this URL.'
        );
      }

      appendLog(
        'URL Fetcher',
        `No built-in CC subtitles found on video. Starting full Whisper + Gemini pipeline on downloaded file "${result.mediaFile.name}"...`,
        'info'
      );

      // Pass `result.mediaFile` and `cleanTitle` explicitly so `executePipeline` never reads the stale `selectedFile` from the previous React render closure!
      await executePipeline(false, result.mediaFile, cleanTitle);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const diagnosis = classifyPipelineStopReason(msg, 1);
      appendLog(
        'URL Fetcher',
        `${diagnosis.titleMy} — ${diagnosis.reasonMy} (${msg})`,
        'error'
      );
      setProgress({
        stage: 'error',
        stageNumber: 1,
        percent: 0,
        currentTask: settings.uiLanguage === 'my' ? diagnosis.titleMy : diagnosis.titleEn,
        subProgressText: settings.uiLanguage === 'my' ? diagnosis.reasonMy : diagnosis.reasonEn,
        errorDetail: msg,
      });
      setIsProcessing(false);
      throw err;
    } finally {
      await releasePipelineKeepAlive();
    }
  };

  /**
   * Translates any segments that are missing the secondary output language
   * (English for Chinese dramas, or Simplified Chinese for English movies)
   * while preserving the user's existing Myanmar (`burmeseText`) translations.
   */
  const handleEnsureEnglishTranslations = useCallback(async (): Promise<SubtitleSegment[]> => {
    const clean = filterOutDemoSegments(segments);
    if (clean.length === 0 || isProcessing) return clean;
    const srcLang = detectTranscriptSourceLanguage(clean);
    const missingCount = clean.filter((s) => segmentNeedsSecondaryTranslation(s, srcLang)).length;
    if (missingCount === 0) return clean;

    const secondaryLabel = srcLang === 'en' ? 'တရုတ်စာ (中文)' : 'English စာ';
    const pairLabel = srcLang === 'en' ? 'MY+ZH' : 'MY+EN';

    abortRef.current = false;
    setIsProcessing(true);
    try {
      setProgress({
        stage: 'stage3_gemini',
        stageNumber: 3,
        percent: 10,
        currentTask:
          settings.uiLanguage === 'my'
            ? `${secondaryLabel} စာတန်းထိုး (${missingCount} ကြောင်း) ကို မြန်မာ+${secondaryLabel} နှစ်ဘာသာအတွက် Gemini ဖြင့် ဘာသာပြန်နေပါသည်...`
            : `Translating ${missingCount} missing ${secondaryLabel} subtitle lines for ${pairLabel} Bilingual mode...`,
      });
      appendLog(
        `Bilingual (${pairLabel})`,
        `Generating ${secondaryLabel} translations for ${missingCount} subtitle line(s) while preserving existing Myanmar translations (Original ${srcLang.toUpperCase()} excluded)...`,
        'info'
      );

      const updated = await translateSubtitlesInBatches(
        clean,
        settings.geminiModel,
        settings.genre,
        settings.slangMode,
        settings.targetLanguage,
        (msg, lvl) => appendLog(`Bilingual (${pairLabel})`, msg, lvl),
        (pct, subText) =>
          setProgress({
            stage: 'stage3_gemini',
            stageNumber: 3,
            percent: pct,
            currentTask:
              settings.uiLanguage === 'my'
                ? `မြန်မာ + ${secondaryLabel} (${pairLabel}) နှစ်ဘာသာအတွက် စာကြောင်းများ ဘာသာပြန်နေပါသည်`
                : `Generating ${secondaryLabel} translations for ${pairLabel} Bilingual subtitles`,
            subProgressText: subText,
          }),
        (partial) => {
          setSegments(partial);
        },
        {
          onlyMissingEnglish: true,
          shouldAbort: () => abortRef.current,
          glossaryEntries: activeGlossaryEntries,
          batchSize: settings.geminiBatchSize ?? 70,
          interChunkDelaySeconds: settings.chunkCooldownSeconds ?? 2,
        }
      );

      const polishedUpdated = applyQualityEngine(updated, `Bilingual ${pairLabel}`);
      setSegments(polishedUpdated);
      setProgress({
        stage: 'stage4_ready',
        stageNumber: 4,
        percent: 100,
        currentTask:
          settings.uiLanguage === 'my'
            ? `မြန်မာ + ${secondaryLabel} (${pairLabel}) နှစ်ဘာသာ စာတန်းထိုး ${polishedUpdated.length} ကြောင်းလုံး အသင့်ဖြစ်ပါပြီ!`
            : `All ${polishedUpdated.length} Bilingual (${pairLabel}) subtitle lines are ready!`,
      });
      return polishedUpdated;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const diagnosis = classifyPipelineStopReason(msg, 3);
      setProgress((prev) => ({
        ...prev,
        stage: 'error',
        stageNumber: 3,
        currentTask:
          settings.uiLanguage === 'my' ? diagnosis.titleMy : diagnosis.titleEn,
        subProgressText:
          settings.uiLanguage === 'my' ? diagnosis.reasonMy : diagnosis.reasonEn,
        errorDetail: msg,
      }));
      appendLog(
        `Bilingual (${pairLabel}) ရပ်တန့်ရသည့် အကြောင်းအရင်း`,
        `${diagnosis.titleMy} — ${diagnosis.reasonMy} [Raw: ${msg}]`,
        'error'
      );
      return segments;
    } finally {
      setIsProcessing(false);
      abortRef.current = false;
    }
  }, [
    segments,
    isProcessing,
    settings.uiLanguage,
    settings.geminiModel,
    settings.genre,
    settings.slangMode,
    settings.targetLanguage,
    settings.geminiBatchSize,
    settings.chunkCooldownSeconds,
    activeGlossaryEntries,
    appendLog,
    applyQualityEngine,
    setProgress,
    setSegments,
  ]);

  /**
   * Generates Myanmar Slang (`slangBurmeseText`) for all subtitle lines in batches
   * so the user never has to click Slang conversion line-by-line.
   */
  const handleEnsureSlangTranslations = useCallback(
    async (forceAll = false): Promise<SubtitleSegment[]> => {
      const clean = filterOutDemoSegments(segments);
      if (clean.length === 0 || isProcessing) return clean;

      const targetSegments = forceAll
        ? clean.map((s) => ({
            ...s,
            perfectBurmeseText: s.perfectBurmeseText?.trim() || s.burmeseText?.trim() || undefined,
            slangBurmeseText: undefined,
          }))
        : clean;

      const missingCount = targetSegments.filter((s) => segmentNeedsSlangTranslation(s)).length;
      if (missingCount === 0) {
        const synced = targetSegments.map((s) => ({
          ...s,
          perfectBurmeseText: s.perfectBurmeseText?.trim() || s.burmeseText,
          burmeseText: s.slangBurmeseText?.trim() || s.burmeseText,
        }));
        setSegments(synced);
        return synced;
      }

      abortRef.current = false;
      setIsProcessing(true);
      try {
        setProgress({
          stage: 'stage3_gemini',
          stageNumber: 3,
          percent: 10,
          currentTask:
            settings.uiLanguage === 'my'
              ? `စာကြောင်းအားလုံး (${missingCount} ကြောင်း) ကို မြန်မာ Slang (ဗန်းစကားပုံစံ) သို့ တစ်ပြိုင်နက် ပြောင်းလဲနေပါသည်...`
              : `Converting ${missingCount} subtitle lines into natural Myanmar Slang in batches...`,
        });
        appendLog(
          'Myanmar Slang',
          `Batch-generating Myanmar Slang (ဗန်းစကားပုံစံ) for ${missingCount} subtitle line(s) while preserving Perfect Myanmar versions...`,
          'info'
        );

        const updated = await translateSubtitlesInBatches(
          targetSegments,
          settings.geminiModel,
          settings.genre,
          true,
          settings.targetLanguage,
          (msg, lvl) => appendLog('Myanmar Slang', msg, lvl),
          (pct, subText) =>
            setProgress({
              stage: 'stage3_gemini',
              stageNumber: 3,
              percent: pct,
              currentTask:
                settings.uiLanguage === 'my'
                  ? 'စာကြောင်းအားလုံးကို မြန်မာ Slang (ဗန်းစကားပုံစံ) သို့ ပြောင်းလဲနေပါသည်'
                  : 'Converting all subtitle lines into Myanmar Slang',
              subProgressText: subText,
            }),
          (partial) => {
            setSegments(partial);
          },
          {
            onlyMissingSlang: true,
            shouldAbort: () => abortRef.current,
            glossaryEntries: activeGlossaryEntries,
            batchSize: settings.geminiBatchSize ?? 70,
            interChunkDelaySeconds: settings.chunkCooldownSeconds ?? 2,
          }
        );

        const polishedUpdated = applyQualityEngine(updated, 'Myanmar Slang');
        setSegments(polishedUpdated);
        setProgress({
          stage: 'stage4_ready',
          stageNumber: 4,
          percent: 100,
          currentTask:
            settings.uiLanguage === 'my'
              ? `မြန်မာ Slang (ဗန်းစကားပုံစံ) စာတန်းထိုး ${polishedUpdated.length} ကြောင်းလုံး အသင့်ဖြစ်ပါပြီ!`
              : `All ${polishedUpdated.length} Myanmar Slang subtitle lines are ready!`,
        });
        return polishedUpdated;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const diagnosis = classifyPipelineStopReason(msg, 3);
        setProgress((prev) => ({
          ...prev,
          stage: 'error',
          stageNumber: 3,
          currentTask:
            settings.uiLanguage === 'my' ? diagnosis.titleMy : diagnosis.titleEn,
          subProgressText:
            settings.uiLanguage === 'my' ? diagnosis.reasonMy : diagnosis.reasonEn,
          errorDetail: msg,
        }));
        appendLog(
          'Myanmar Slang ရပ်တန့်ရသည့် အကြောင်းအရင်း',
          `${diagnosis.titleMy} — ${diagnosis.reasonMy} [Raw: ${msg}]`,
          'error'
        );
        return segments;
      } finally {
        setIsProcessing(false);
        abortRef.current = false;
      }
    },
    [
      segments,
      isProcessing,
      settings.uiLanguage,
      settings.geminiModel,
      settings.genre,
      settings.targetLanguage,
      settings.geminiBatchSize,
      settings.chunkCooldownSeconds,
      activeGlossaryEntries,
      appendLog,
      applyQualityEngine,
      setProgress,
      setSegments,
    ]
  );

  const handleStartFullPipeline = () => {
    void executePipeline(false);
  };

  const handleResumePipeline = () => {
    if (isProcessing) return;

    // 1. If Stage 2 still has pending Whisper audio chunks, resume Stage 2 -> Stage 3 seamlessly
    if (
      checkpoint.stage1Completed &&
      !checkpoint.stage2Completed &&
      checkpoint.totalAudioChunks > 0 &&
      checkpoint.completedWhisperChunks < checkpoint.totalAudioChunks
    ) {
      void executePipeline(true);
      return;
    }

    // 1.5 If Vision OCR is enabled and was not completed yet (e.g. paused/incomplete Stage 2B),
    // resume via executePipeline(true) so Stage 2B completes before Stage 3 translation.
    if (
      settings.enableVisionOcr &&
      !checkpoint.visualOcrCompleted &&
      (hasPartialVisionOcrResume || checkpoint.stage2Completed)
    ) {
      void executePipeline(true);
      return;
    }

    // 2. If transcript segments exist and Stage 2 is done (or imported .srt), resume Stage 3 precisely where it stopped
    if (
      segments.length > 0 &&
      (checkpoint.stage2Completed || checkpoint.totalAudioChunks === 0)
    ) {
      const hasBlankBurmese = segments.some((s) => !s.burmeseText.trim());
      if (!hasBlankBurmese) {
        // Preserve existing Myanmar text when only Slang or Secondary language lines remain
        if (
          settings.slangMode &&
          settings.targetLanguage !== 'english' &&
          segments.some((s) => segmentNeedsSlangTranslation(s))
        ) {
          void handleEnsureSlangTranslations(false);
          return;
        }
        if (
          (settings.targetLanguage === 'bilingual' || settings.targetLanguage === 'english') &&
          segments.some((s) => segmentNeedsSecondaryTranslation(s, episodeSourceLang))
        ) {
          void handleEnsureEnglishTranslations();
          return;
        }
      }
      void handleRunGeminiOnly(true);
      return;
    }

    // 3. Otherwise resume from Stage 1 / Stage 2 using saved media file or IndexedDB chunks
    void executePipeline(true);
  };

  // Undo History Stack (stores up to 30 snapshots of SubtitleSegment[])
  const MAX_UNDO_SNAPSHOTS = 30;
  const undoStackRef = useRef<SubtitleSegment[][]>([]);
  const lastInlineEditPushRef = useRef<{ segmentId: number; timestamp: number }>({
    segmentId: -1,
    timestamp: 0,
  });
  const [undoCount, setUndoCount] = useState<number>(0);

  const pushUndoSnapshot = useCallback((snapshot: SubtitleSegment[]) => {
    if (!Array.isArray(snapshot) || snapshot.length === 0) return;
    const cloned = snapshot.map((seg) => ({
      ...seg,
      position: seg.position ? { ...seg.position } : undefined,
    }));
    const stack = undoStackRef.current;
    stack.push(cloned);
    if (stack.length > MAX_UNDO_SNAPSHOTS) {
      stack.shift();
    }
    setUndoCount(stack.length);
  }, []);

  const handleUndoSegments = useCallback(() => {
    const stack = undoStackRef.current;
    if (stack.length === 0) return;
    const previousSnapshot = stack.pop();
    setUndoCount(stack.length);
    if (previousSnapshot) {
      setSegments(previousSnapshot);
      appendLog(
        'Undo',
        settings.uiLanguage === 'my'
          ? `နောက်ဆုံးပြင်ဆင်မှုကို နောက်ပြန်ဆုတ်ပြီးပါပြီ (Undo ကျန်ရှိ: ${stack.length})။`
          : `Reverted last subtitle edit (${stack.length} undo step(s) remaining).`,
        'info'
      );
    }
  }, [appendLog, setSegments, settings.uiLanguage]);

  const handleUpdateSegment = (id: number, changes: Partial<SubtitleSegment>) => {
    setSegments((prev) => {
      // Group rapid keystrokes on the same segment within 2.5 seconds into a single Undo snapshot
      const isTransientFlagOnly =
        Object.keys(changes).every((k) => k === 'isRetranslating' || k === 'error');
      if (!isTransientFlagOnly) {
        const now = Date.now();
        if (
          lastInlineEditPushRef.current.segmentId !== id ||
          now - lastInlineEditPushRef.current.timestamp > 2500
        ) {
          pushUndoSnapshot(prev);
          lastInlineEditPushRef.current = { segmentId: id, timestamp: now };
        }
      }
      return prev.map((seg) => (seg.id === id ? { ...seg, ...changes } : seg));
    });
  };

  const handleDeleteSegment = (id: number) => {
    setSegments((prev) => {
      pushUndoSnapshot(prev);
      return prev
        .filter((seg) => seg.id !== id)
        .map((seg, index) => ({ ...seg, id: index + 1 }));
    });
  };

  const handleAddSegment = () => {
    setSegments((prev) => {
      pushUndoSnapshot(prev);
      const last = prev[prev.length - 1];
      const nextId = prev.length + 1;
      const startTime = last ? Number((last.endTime + 0.5).toFixed(2)) : 0;
      const endTime = Number((startTime + 3.5).toFixed(2));
      return [
        ...prev,
        {
          id: nextId,
          startTime,
          endTime,
          originalText: 'New subtitle line...',
          burmeseText: '',
        },
      ];
    });
  };

  const handleShiftAllTimestamps = (offsetSeconds: number) => {
    setSegments((prev) => {
      pushUndoSnapshot(prev);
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
    onRecordTimingOffset?.(offsetSeconds);
    const sign = offsetSeconds >= 0 ? '+' : '';
    appendLog(
      'Sync Shift',
      `Shifted all ${segments.length} subtitle timestamps by ${sign}${offsetSeconds}s.`,
      'success'
    );
  };

  const handleAutoSplitLongSegments = useCallback(
    (maxCharsPerScreen: number) => {
      const effectiveLimit = maxCharsPerScreen > 0 ? maxCharsPerScreen : 48;
      setSegments((prev) => {
        const beforeCount = prev.length;
        const expanded = expandSegmentsForPagedDisplay(prev, effectiveLimit, episodeSourceLang);
        const addedCount = expanded.length - beforeCount;
        if (addedCount > 0) {
          pushUndoSnapshot(prev);
          appendLog(
            'Auto-Split',
            settings.uiLanguage === 'my'
              ? `စာကြောင်းရှည်များကို တစ်ခါပြလျှင် အများဆုံး ${effectiveLimit} လုံး စံနှုန်းဖြင့် ပိုင်းဖြတ်ပြီးပါပြီ (${beforeCount} ကြောင်း -> ${expanded.length} ကြောင်း၊ +${addedCount} ကြောင်း တိုးလာသည်)။`
              : `Auto-split long subtitle segments at <=${effectiveLimit} chars/screen (${beforeCount} -> ${expanded.length} lines, +${addedCount} split segments).`,
            'success'
          );
        } else {
          appendLog(
            'Auto-Split',
            settings.uiLanguage === 'my'
              ? `စာကြောင်းအားလုံးသည် ${effectiveLimit} လုံးအောက် ကျစ်လျစ်ပြီးသား ဖြစ်ပါသည်။`
              : `All subtitle segments are already within ${effectiveLimit} chars.`,
            'info'
          );
        }
        return expanded;
      });
    },
    [episodeSourceLang, appendLog, settings.uiLanguage, setSegments, pushUndoSnapshot]
  );

  const handleSplitSingleSegment = useCallback(
    (segmentId: number) => {
      setSegments((prev) => {
        const beforeCount = prev.length;
        const updated = splitSingleSegmentInTwo(prev, segmentId);
        if (updated.length > beforeCount) {
          pushUndoSnapshot(prev);
          appendLog(
            'Split Line',
            settings.uiLanguage === 'my'
              ? `စာကြောင်း #${segmentId} ကို အချိန်အချိုးကျ ၂ ကြောင်းအဖြစ် ပိုင်းဖြတ်ပြီးပါပြီ။`
              : `Split subtitle segment #${segmentId} into 2 proportional timed segments.`,
            'success'
          );
        }
        return updated;
      });
    },
    [appendLog, settings.uiLanguage, setSegments, pushUndoSnapshot]
  );

  const handleMergeSegmentWithNext = useCallback(
    (segmentId: number) => {
      setSegments((prev) => {
        const beforeCount = prev.length;
        const updated = mergeSegmentWithNext(prev, segmentId);
        if (updated.length < beforeCount) {
          pushUndoSnapshot(prev);
          appendLog(
            'Merge Lines',
            settings.uiLanguage === 'my'
              ? `စာကြောင်း #${segmentId} နှင့် အောက်ကပ်လျက်စာကြောင်းကို တစ်ကြောင်းတည်းအဖြစ် ပေါင်းစည်းပြီးပါပြီ။`
              : `Merged subtitle segment #${segmentId} with the following line.`,
            'success'
          );
        }
        return updated;
      });
    },
    [appendLog, settings.uiLanguage, setSegments, pushUndoSnapshot]
  );

  const handleFindAndReplaceAll = useCallback(
    (findQuery: string, replaceWith: string, scope: 'burmese' | 'all' = 'burmese'): number => {
      const target = findQuery;
      if (!target) return 0;

      let replacedLinesCount = 0;
      setSegments((prev) => {
        const replaceInStr = (val?: string): { next?: string; changed: boolean } => {
          if (!val || !val.includes(target)) return { next: val, changed: false };
          return {
            next: val.split(target).join(replaceWith),
            changed: true,
          };
        };

        const nextSegments = prev.map((seg) => {
          const rBurm = replaceInStr(seg.burmeseText);
          const rPerf = replaceInStr(seg.perfectBurmeseText);
          const rSlang = replaceInStr(seg.slangBurmeseText);
          const rOrig =
            scope === 'all'
              ? replaceInStr(seg.originalText)
              : { next: seg.originalText, changed: false };
          const rEng =
            scope === 'all'
              ? replaceInStr(seg.englishText)
              : { next: seg.englishText, changed: false };
          const rZh =
            scope === 'all'
              ? replaceInStr(seg.chineseText)
              : { next: seg.chineseText, changed: false };

          const anyChanged =
            rBurm.changed ||
            rPerf.changed ||
            rSlang.changed ||
            rOrig.changed ||
            rEng.changed ||
            rZh.changed;

          if (!anyChanged) return seg;
          replacedLinesCount++;
          return {
            ...seg,
            burmeseText: rBurm.next ?? seg.burmeseText,
            perfectBurmeseText: rPerf.next,
            slangBurmeseText: rSlang.next,
            originalText: rOrig.next ?? seg.originalText,
            englishText: rEng.next,
            chineseText: rZh.next,
          };
        });

        if (replacedLinesCount > 0) {
          pushUndoSnapshot(prev);
        }
        return replacedLinesCount > 0 ? nextSegments : prev;
      });

      if (replacedLinesCount > 0) {
        appendLog(
          'Find & Replace',
          settings.uiLanguage === 'my'
            ? `"${target}" ကို "${replaceWith}" ဖြင့် စာကြောင်း ${replacedLinesCount} ကြောင်းတွင် အစားထိုးပြီးပါပြီ။`
            : `Replaced "${target}" with "${replaceWith}" across ${replacedLinesCount} subtitle line(s).`,
          'success'
        );
      }
      return replacedLinesCount;
    },
    [appendLog, settings.uiLanguage, setSegments, pushUndoSnapshot]
  );

  const handleRetranslateLine = async (id: number, forceSlang = false) => {
    handleUpdateSegment(id, { isRetranslating: true, error: undefined });

    try {
      const workingSegments = segmentsRef.current;
      const result = await retranslateSingleSubtitleLine(
        id,
        workingSegments,
        settings.geminiModel,
        settings.genre,
        settings.slangMode,
        settings.targetLanguage,
        forceSlang,
        activeGlossaryEntries,
        (msg, lvl) => appendLog('Re-translate', msg, lvl)
      );
      const targetSeg = workingSegments.find((s) => s.id === id);
      let candidateSeg: SubtitleSegment = {
        ...(targetSeg || {
          id,
          startTime: 0,
          endTime: 1,
          originalText: '',
          burmeseText: '',
        }),
        burmeseText: result.burmese || targetSeg?.burmeseText || '',
        perfectBurmeseText: result.perfectBurmese || targetSeg?.perfectBurmeseText,
        slangBurmeseText: result.slangBurmese || targetSeg?.slangBurmeseText,
        englishText: result.english || targetSeg?.englishText,
        chineseText: result.chinese || targetSeg?.chineseText,
      };
      const polishSingle = polishTranslatedSegments([candidateSeg], activeGlossaryEntries, {
        enforceTimestamps: false,
      });
      let polishedLine = polishSingle.segments[0] ?? candidateSeg;

      if (polishSingle.glossaryFixes > 0 || polishSingle.burmeseWrapped > 0 || polishSingle.secondaryWrapped > 0) {
        appendLog(
          'Quality Engine',
          `[Quality Engine] Polished re-translated line #${id} (glossary fixes: ${polishSingle.glossaryFixes}, smart line-wrap: ${
            polishSingle.burmeseWrapped + polishSingle.secondaryWrapped
          }).`,
          'info'
        );
      }

      const burmeseFields = [
        polishedLine.burmeseText,
        polishedLine.perfectBurmeseText,
        polishedLine.slangBurmeseText,
      ];
      const hasLeak = burmeseFields.some(
        (text) => Boolean(text?.trim()) && hasForeignScriptLeak(text!, activeGlossaryEntries)
      );
      if (hasLeak) {
        const cleanedLine = await runSingleLinePureBurmeseCleanup(
          polishedLine,
          segmentsRef.current,
          settings,
          activeGlossaryEntries,
          appendLog
        );
        if (cleanedLine !== polishedLine) {
          const rePolish = polishTranslatedSegments([cleanedLine], activeGlossaryEntries, {
            enforceTimestamps: false,
          });
          polishedLine = rePolish.segments[0] ?? cleanedLine;
        }
      }

      pushUndoSnapshot(segmentsRef.current);
      setSegments((prev) => {
        const liveTarget = prev.find((s) => s.id === id);
        if (!liveTarget) return prev;
        return prev.map((seg) =>
          seg.id === id
            ? {
                ...seg,
                burmeseText: polishedLine.burmeseText?.trim() || seg.burmeseText || '',
                perfectBurmeseText: polishedLine.perfectBurmeseText || undefined,
                slangBurmeseText: polishedLine.slangBurmeseText || undefined,
                englishText: polishedLine.englishText || undefined,
                chineseText: polishedLine.chineseText || undefined,
                isRetranslating: false,
                error: undefined,
              }
            : seg
        );
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      appendLog('Re-translate', msg, 'error');
      setSegments((prev) =>
        prev.map((seg) =>
          seg.id === id ? { ...seg, isRetranslating: false, error: msg } : seg
        )
      );
    }
  };

  /**
   * Switches between Perfect Myanmar (useSlang = false) and Myanmar Slang (useSlang = true)
   * across all subtitle lines immediately, and triggers batch Slang generation if needed.
   */
  const handleSelectMyanmarStyle = useCallback(
    (useSlang: boolean) => {
      const SLANG_GENRE = 'Myanmar Slang / Street & Youth (မြန်မာဗန်းစကား)' as const;
      setSettings((prev) => {
        const nextGenre = useSlang
          ? SLANG_GENRE
          : prev.genre === SLANG_GENRE
          ? ('Movie / Drama (Natural Spoken)' as const)
          : prev.genre;
        localStorage.setItem(STORAGE_KEYS.GENRE, nextGenre);
        return {
          ...prev,
          slangMode: useSlang,
          genre: nextGenre,
        };
      });
      localStorage.setItem(STORAGE_KEYS.SLANG_MODE, String(useSlang));

      setSegments((prev) =>
        prev.map((seg) => {
          const currentBurmese = seg.burmeseText?.trim() || '';
          const perfectText =
            seg.perfectBurmeseText?.trim() ||
            (!seg.slangBurmeseText || currentBurmese !== seg.slangBurmeseText.trim()
              ? currentBurmese
              : '');
          const slangText = seg.slangBurmeseText?.trim() || '';

          if (useSlang) {
            return {
              ...seg,
              perfectBurmeseText: perfectText || seg.perfectBurmeseText,
              burmeseText: slangText || currentBurmese,
            };
          } else {
            return {
              ...seg,
              perfectBurmeseText: perfectText || seg.perfectBurmeseText,
              burmeseText: perfectText || currentBurmese,
            };
          }
        })
      );

      appendLog(
        'Style Switch',
        useSlang
          ? 'Switched all subtitle lines to Myanmar Slang (မြန်မာ Slang / ဗန်းစကားပုံစံ).'
          : 'Switched all subtitle lines to Perfect Myanmar (သဘာဝ မြန်မာစကားပြော အချောမွေ့ဆုံးပုံစံ).',
        'info'
      );
    },
    [appendLog, setSettings, setSegments]
  );

  const handleConvertAllLinesStyle = useCallback(
    async (useSlang: boolean) => {
      handleSelectMyanmarStyle(useSlang);
      if (segments.length === 0 || isProcessing) return;

      if (useSlang) {
        await handleEnsureSlangTranslations(false);
      } else {
        // Ensure all lines have Perfect Myanmar populated
        const hasMissingPerfect = segments.some(
          (s) => !s.perfectBurmeseText?.trim() && !s.burmeseText?.trim()
        );
        if (hasMissingPerfect) {
          await handleRunGeminiOnly();
        }
      }
    },
    [handleSelectMyanmarStyle, segments, isProcessing, handleEnsureSlangTranslations]
  );

  /**
   * 1-Click Standalone Vision OCR Pass:
   * Scans on-screen text from the active video file, merges with existing audio segments
   * (replacing any older visual_ocr lines cleanly), and translates only the newly added
   * untranslated OCR captions via Stage 3 without re-running Audio STT.
   */
  const handleRunVisionOcrOnly = useCallback(async () => {
    if (isProcessing) return;
    if (settings.enableVisionOcr !== true) return;

    const visionVideoSource = selectedFile || (await loadMediaFileFromIDB(activeProjectId));
    const isVideoFile =
      visionVideoSource &&
      (visionVideoSource.type.startsWith('video/') ||
        /\.(mp4|mkv|mov|webm|avi)$/i.test(visionVideoSource.name));

    if (!visionVideoSource || !isVideoFile) {
      appendLog(
        'Vision OCR',
        settings.uiLanguage === 'my'
          ? 'ဖန်သားပြင်ပေါ်က စာတန်း (OCR) ဖတ်ရန် ဗီဒီယိုဖိုင် (.mp4/.mkv/.webm) အရင်ရွေးချယ်ထားရန် လိုအပ်ပါသည်။'
          : 'Please select or attach a video file (.mp4/.mkv/.webm) first to scan on-screen OCR captions.',
        'warn'
      );
      return;
    }

    if (segments.length > 0) {
      pushUndoSnapshot(segments);
    }

    setIsProcessing(true);
    abortRef.current = false;
    const visionController = new AbortController();
    visionAbortControllerRef.current = visionController;

    try {
      setProgress({
        stage: 'stage2_whisper',
        stageNumber: 2,
        percent: 5,
        currentTask:
          settings.uiLanguage === 'my'
            ? 'အဆင့် ၂B: ဖန်သားပြင်ပေါ်က စာတန်းများ (Vision OCR) သီးသန့်ဖတ်နေသည်...'
            : 'Stage 2B: Scanning on-screen captions (Vision OCR Only)...',
        subProgressText: 'Sampling 1.25s video keyframes...',
      });

      const standaloneAudioGuide = segments.filter(
        (s) => !(s.source === 'visual_ocr' || s.isVisualOcr)
      );
      const visionFingerprint = getVideoFingerprint(visionVideoSource);

      appendLog(
        'Vision OCR',
        `[Standalone 1-Pass Unified Vision] Audio-guided adaptive sampling (1.0s silent / 1.25s dialogue) from "${visionVideoSource.name}"...`,
        'info'
      );

      const visionConcurrency = getVisionConcurrencyCapacity();
      const ocrResult = await streamExtractOnScreenDialogueFromVideo(
        visionVideoSource,
        {
          audioSegments: standaloneAudioGuide,
          silentIntervalSec: 1.0,
          dialogueIntervalSec: 1.25,
          maxWidth: 640,
          signal: visionController.signal,
        },
        {
          auto6PanelGrid: true,
          intervalSec: 1.1,
          concurrency: visionConcurrency,
          interBatchDelaySeconds: Math.min(12, settings.chunkCooldownSeconds ?? 6),
          geminiApiKey: settings.geminiApiKey,
          geminiApiKeyPool: settings.geminiApiKeyPool,
          groqApiKey: settings.groqApiKey,
          groqApiKeyPool: settings.groqApiKeyPool,
          onSheetCompleted: (partial) => {
            if (visionFingerprint && onUpdateMasterCache) {
              onUpdateMasterCache(
                {
                  videoFingerprint: visionFingerprint,
                  videoName: visionVideoSource.name,
                  visualOcrSegments: partial.visualOcrSegments,
                  visualOcrScanned: false,
                  visualLastScannedSec: partial.lastScannedSec,
                  ...(partial.visualSceneLog
                    ? {
                        visualSceneLog: partial.visualSceneLog,
                        visualSceneLogMode: 'unified_ocr_6panel',
                      }
                    : {}),
                },
                visionVideoSource
              );
            }
          },
          shouldAbort: () => abortRef.current,
          signal: visionController.signal,
          onLog: (msg, lvl) => appendLog('Stage 2B', msg, lvl),
          onProgress: (ocrPct, subText) => {
            setProgress({
              stage: 'stage2_whisper',
              stageNumber: 2,
            percent: 25 + Math.round(ocrPct * 0.45),
            currentTask:
              settings.uiLanguage === 'my'
                ? 'အဆင့် ၂B: 4-Panel Unified Master Vision (OCR + Scene Log) ဖတ်နေသည်...'
                : 'Stage 2B: Scanning 4-Panel Contact Sheets (Spatial OCR + Scene Log)...',
            subProgressText: subText || `4-Panel Unified Vision: ${ocrPct}%`,
          });
        },
      });

      if (abortRef.current || visionController.signal.aborted) {
        throw new Error('PIPELINE_PAUSED_BY_USER');
      }

      const standaloneTooManyFailed =
        ocrResult.contactSheetsCount > 0 &&
        (ocrResult.succeededSheets === 0 ||
          ocrResult.failedSheets / ocrResult.contactSheetsCount > 0.3);

      const baseAudioSegments = segments.filter(
        (s) => !(s.source === 'visual_ocr' || s.isVisualOcr)
      );
      const mergeRes = mergeAudioAndVisualDialogue(baseAudioSegments, ocrResult.captions);
      let currentSegments = mergeRes.mergedSegments;
      setSegments(currentSegments);
      saveTranscriptBackupToLocalStorage(currentSegments, baseFileName);

      if (visionFingerprint && onUpdateMasterCache) {
        onUpdateMasterCache(
          {
            videoFingerprint: visionFingerprint,
            videoName: visionVideoSource.name,
            visualOcrSegments: ocrResult.visualOcrSegments,
            visualOcrScanned: !standaloneTooManyFailed,
            ...(!standaloneTooManyFailed ? { visualLastScannedSec: undefined } : {}),
            ...(ocrResult.visualSceneLog
              ? {
                  visualSceneLog: ocrResult.visualSceneLog,
                  visualSceneLogMode: 'unified_ocr_6panel',
                }
              : {}),
          },
          visionVideoSource
        );
      }

      appendLog(
        'Vision OCR',
        standaloneTooManyFailed
          ? `Vision OCR ပြီးစီး (မပြည့်စုံပါ): ${ocrResult.succeededSheets}/${ocrResult.contactSheetsCount} sheets အောင်မြင်, Floating captions ${mergeRes.keptVisualCount} ခု တွေ့ရှိ (Failed: ${ocrResult.failedSheets} > 30% — Resume ဖြင့် ဆက်ဖတ်နိုင်ပါသည်)`
          : `Vision OCR ပြီးစီး: ${ocrResult.succeededSheets}/${ocrResult.contactSheetsCount} sheets အောင်မြင်, Floating captions ${mergeRes.keptVisualCount} ခု တွေ့ရှိ (Failed: ${ocrResult.failedSheets} · Filtered duplicates: ${mergeRes.discardedDuplicatesCount})`,
        standaloneTooManyFailed ? 'warn' : mergeRes.keptVisualCount > 0 ? 'success' : 'info'
      );

      // Auto-align Blur Box to the detected burned-in subtitle coordinates from Vision OCR
      applyAutoBlurFromOcr(ocrResult.captions);
      if (mergeRes.keptVisualCount > 0 && onChangeOverlayStyle) {
        onChangeOverlayStyle((prev) =>
          prev.showVisualCaptions === false ? { ...prev, showVisualCaptions: true } : prev
        );
      }

      setCheckpoint((prev) => ({
        ...prev,
        visualOcrCompleted: !standaloneTooManyFailed,
        lastUpdatedAt: new Date().toISOString(),
      }));

      const hasBlankLines = currentSegments.some((s) => !s.burmeseText.trim());
      if (hasBlankLines && !abortRef.current) {
        setProgress({
          stage: 'stage3_gemini',
          stageNumber: 3,
          percent: 72,
          currentTask:
            settings.uiLanguage === 'my'
              ? 'အဆင့် ၃: အသစ်တွေ့ရှိသော OCR စာတန်းများကို ဘာသာပြန်နေသည်...'
              : 'Stage 3: Translating newly discovered OCR captions...',
        });

        const localized = await translateSubtitlesInBatches(
          currentSegments,
          settings.geminiModel,
          settings.genre,
          settings.slangMode,
          settings.targetLanguage,
          (msg, lvl) => appendLog('Stage 3', msg, lvl),
          (pct, subText) =>
            setProgress({
              stage: 'stage3_gemini',
              stageNumber: 3,
              percent: 72 + Math.round(pct * 0.28),
              currentTask:
                settings.uiLanguage === 'my'
                  ? 'အဆင့် ၃: OCR စာတန်းများကို ဘာသာပြန်နေသည်...'
                  : 'Stage 3: Translating OCR captions...',
              subProgressText: subText,
            }),
          (partialSegments) => {
            setSegments(partialSegments);
          },
          {
            onlyUntranslated: true,
            shouldAbort: () => abortRef.current,
            glossaryEntries: activeGlossaryEntries,
            batchSize: settings.geminiBatchSize ?? 70,
            interChunkDelaySeconds: settings.chunkCooldownSeconds ?? 2,
            visualSceneLog: ocrResult.visualSceneLog || undefined,
          }
        );

        currentSegments = applyQualityEngine(localized);
        setSegments(currentSegments);
        saveTranscriptBackupToLocalStorage(currentSegments, baseFileName);
      }

      setProgress({
        stage: 'stage4_ready',
        stageNumber: 4,
        percent: 100,
        currentTask:
          settings.uiLanguage === 'my'
            ? `OCR ဖတ်ခြင်း ပြီးဆုံးပါပြီ! OCR စာတန်း ${mergeRes.keptVisualCount} ကြောင်း ပေါင်းထည့်ပြီးပါပြီ။`
            : `Vision OCR complete! Merged ${mergeRes.keptVisualCount} on-screen caption(s).`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const diagnosis = classifyPipelineStopReason(msg, 2);
      setProgress((prev) => ({
        ...prev,
        stage: 'error',
        stageNumber: 2,
        currentTask: settings.uiLanguage === 'my' ? diagnosis.titleMy : diagnosis.titleEn,
        subProgressText: settings.uiLanguage === 'my' ? diagnosis.reasonMy : diagnosis.reasonEn,
        errorDetail: msg,
      }));
      appendLog('Vision OCR', `${diagnosis.titleMy} — ${diagnosis.reasonMy} [Raw: ${msg}]`, 'error');
    } finally {
      visionAbortControllerRef.current = null;
      setIsProcessing(false);
      abortRef.current = false;
    }
  }, [
    isProcessing,
    selectedFile,
    segments,
    pushUndoSnapshot,
    setProgress,
    appendLog,
    settings.uiLanguage,
    settings.enableVisionOcr,
    settings.chunkCooldownSeconds,
    settings.geminiModel,
    settings.genre,
    settings.slangMode,
    settings.targetLanguage,
    settings.geminiBatchSize,
    setSegments,
    baseFileName,
    setCheckpoint,
    activeGlossaryEntries,
    applyQualityEngine,
    applyAutoBlurFromOcr,
    onUpdateMasterCache,
  ]);

  /**
   * Recommendation #1: Multi-Episode Batch Queue Engine (Zero-Click Sequential Automation)
   * Processes multiple dropped/selected video, audio, or .srt files sequentially,
   * sharing the accumulated Series Glossary across episodes, saving each episode project
   * to IndexedDB, and automatically downloading the localized .srt file upon completion.
   */
  const autoExportBatchEpisodeSrt = useCallback(
    (episodeSegments: SubtitleSegment[], episodeBaseName: string) => {
      const clean = filterOutDemoSegments(episodeSegments);
      if (clean.length === 0) return;
      const styling: SrtStylingConfig | undefined = srtStylingConfig.applyToStandardExports
        ? { ...srtStylingConfig, enabled: true }
        : undefined;

      if (settings.targetLanguage === 'bilingual') {
        const srcLang = detectTranscriptSourceLanguage(clean);
        const pairCode = srcLang === 'en' ? 'my-zh' : 'my-en';
        const suffix = settings.slangMode
          ? `bilingual.slang.${pairCode}.srt`
          : `bilingual.${pairCode}.srt`;
        const srtContent = buildSrtContent(clean, 'bilingual', settings.slangMode, styling);
        downloadSrtFile(srtContent, `${episodeBaseName}.${suffix}`);
      } else if (settings.targetLanguage === 'english') {
        const srcLang = detectTranscriptSourceLanguage(clean);
        const ext = srcLang === 'en' ? 'zh.srt' : 'en.srt';
        const srtContent = buildSrtContent(clean, 'english', undefined, styling);
        downloadSrtFile(srtContent, `${episodeBaseName}.${ext}`);
      } else {
        const suffix = settings.slangMode ? 'slang.my.srt' : 'my.srt';
        const srtContent = buildSrtContent(clean, 'burmese', settings.slangMode, styling);
        downloadSrtFile(srtContent, `${episodeBaseName}.${suffix}`);
      }
    },
    [settings.slangMode, settings.targetLanguage, srtStylingConfig]
  );

  const processBatchQueueLoop = useCallback(async () => {
    if (isBatchLoopActiveRef.current) return;
    isBatchLoopActiveRef.current = true;
    setIsBatchRunning(true);

    try {
      while (!abortRef.current) {
        const nextItem = batchQueueRef.current.find((item) => item.status === 'queued');
        if (!nextItem) break;

        updateBatchQueueState((prev) =>
          prev.map((item) =>
            item.id === nextItem.id ? { ...item, status: 'processing', error: undefined } : item
          )
        );

        const epBaseName = nextItem.episodeName || nextItem.file.name.replace(/\.[^/.]+$/, '') || 'episode';
        appendLog(
          'Batch Queue',
          settings.uiLanguage === 'my'
            ? `[Batch Queue] "${epBaseName}" ကို အလိုအလျောက် စတင်လုပ်ဆောင်နေပါသည်...`
            : `[Batch Queue] Auto-processing episode "${epBaseName}"...`,
          'info'
        );

        try {
          let finishedSegments: SubtitleSegment[] | null = null;

          if (nextItem.fileType === 'srt') {
            const rawText = await nextItem.file.text();
            const parsed = filterOutDemoSegments(parseSrtString(rawText));
            if (parsed.length === 0) {
              throw new Error(`No valid subtitle lines in "${nextItem.file.name}"`);
            }
            setBaseFileName(epBaseName);
            setSegments(parsed);
            saveTranscriptBackupToLocalStorage(parsed, epBaseName);
            finishedSegments = await handleRunGeminiOnly(false, parsed);
          } else {
            setSelectedFile(nextItem.file);
            setCachedAudioChunks([]);
            setSegments([]);
            setBaseFileName(epBaseName);
            await saveMediaFileToIDB(nextItem.file, activeProjectId);
            await saveAudioChunksToIDB([], activeProjectId);
            void handleRunAutoBlurDetection(nextItem.file);
            finishedSegments = (await executePipeline(false, nextItem.file, epBaseName)) ?? null;
          }

          if (abortRef.current) {
            updateBatchQueueState((prev) =>
              prev.map((item) =>
                item.id === nextItem.id
                  ? { ...item, status: 'queued', error: 'Paused by user' }
                  : item
              )
            );
            break;
          }

          const hasTranslated =
            Array.isArray(finishedSegments) &&
            finishedSegments.length > 0 &&
            finishedSegments.some((s) => Boolean(s.burmeseText?.trim()));

          if (hasTranslated && finishedSegments) {
            const doneCheckpoint: PipelineCheckpoint = {
              mediaFileName: nextItem.file.name,
              mediaFileSize: nextItem.file.size,
              totalAudioChunks: 0,
              completedWhisperChunks: 0,
              stage1Completed: true,
              stage2Completed: true,
              visualOcrCompleted: true,
              stage3Completed: true,
              lastUpdatedAt: new Date().toISOString(),
            };

            if (onSaveBatchEpisodeSnapshot) {
              await onSaveBatchEpisodeSnapshot({
                episodeName: epBaseName,
                mediaFileName: nextItem.file.name,
                baseFileName: epBaseName,
                segments: finishedSegments,
                checkpoint: doneCheckpoint,
                createNewId: true,
              });
            }

            autoExportBatchEpisodeSrt(finishedSegments, epBaseName);

            updateBatchQueueState((prev) =>
              prev.map((item) =>
                item.id === nextItem.id
                  ? {
                      ...item,
                      status: 'completed',
                      segmentCount: finishedSegments?.length ?? 0,
                    }
                  : item
              )
            );

            appendLog(
              'Batch Queue',
              settings.uiLanguage === 'my'
                ? `[Batch Queue] "${epBaseName}" (${finishedSegments.length} ကြောင်း) ပြီးစီးပါပြီ — Project သိမ်းဆည်းပြီး .SRT ဖိုင် အလိုအလျောက် ဒေါင်းလုဒ်ထုတ်ပေးပြီးပါပြီ။`
                : `[Batch Queue] Completed "${epBaseName}" (${finishedSegments.length} lines) — saved to Projects & auto-downloaded .SRT.`,
              'success'
            );
          } else {
            updateBatchQueueState((prev) =>
              prev.map((item) =>
                item.id === nextItem.id
                  ? {
                      ...item,
                      status: 'error',
                      error: 'Translation incomplete or interrupted',
                    }
                  : item
              )
            );
          }
        } catch (batchErr) {
          const errMsg = batchErr instanceof Error ? batchErr.message : String(batchErr);
          updateBatchQueueState((prev) =>
            prev.map((item) =>
              item.id === nextItem.id ? { ...item, status: 'error', error: errMsg } : item
            )
          );
          appendLog('Batch Queue', `[Batch Queue] Failed on "${epBaseName}": ${errMsg}`, 'error');
        }
      }
    } finally {
      isBatchLoopActiveRef.current = false;
      setIsBatchRunning(false);
    }
  }, [
    appendLog,
    autoExportBatchEpisodeSrt,
    executePipeline,
    handleRunAutoBlurDetection,
    handleRunGeminiOnly,
    onSaveBatchEpisodeSnapshot,
    setBaseFileName,
    setCachedAudioChunks,
    setSegments,
    setSelectedFile,
    settings.uiLanguage,
    updateBatchQueueState,
  ]);

  const handleEnqueueBatchFiles = useCallback(
    (files: File[]) => {
      if (!Array.isArray(files) || files.length === 0) return;

      const newItems: BatchQueueItem[] = files.map((file, idx) => {
        const isSrt = /\.srt$/i.test(file.name);
        const episodeName = file.name.replace(/\.[^/.]+$/, '').trim() || `Episode ${idx + 1}`;
        return {
          id: `batch-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
          file,
          episodeName,
          fileType: isSrt ? 'srt' : 'media',
          status: 'queued',
        };
      });

      updateBatchQueueState((prev) => [...prev, ...newItems]);
      appendLog(
        'Batch Queue',
        settings.uiLanguage === 'my'
          ? `[Batch Queue] ဖိုင် ${newItems.length} ဖိုင် တန်းစီစနစ်သို့ ထည့်သွင်းပြီး အလိုအလျောက် စတင်နေပါသည်...`
          : `[Batch Queue] Enqueued ${newItems.length} episode file(s) for automated sequential localization.`,
        'info'
      );

      window.setTimeout(() => {
        void processBatchQueueLoop();
      }, 60);
    },
    [appendLog, processBatchQueueLoop, settings.uiLanguage, updateBatchQueueState]
  );

  const handleRemoveBatchQueueItem = useCallback(
    (id: string) => {
      updateBatchQueueState((prev) => prev.filter((item) => item.id !== id));
    },
    [updateBatchQueueState]
  );

  const handleClearCompletedBatchItems = useCallback(() => {
    updateBatchQueueState((prev) =>
      prev.filter((item) => item.status === 'queued' || item.status === 'processing')
    );
  }, [updateBatchQueueState]);

  // Automatically populate missing secondary translations when targetLanguage is 'bilingual' or 'english'
  const autoEnglishSignatureRef = useRef<string>('');
  useEffect(() => {
    if (isProcessing || segments.length === 0) return;
    if (settings.targetLanguage !== 'bilingual' && settings.targetLanguage !== 'english') return;

    const missingIds = segments
      .filter((s) => segmentNeedsSecondaryTranslation(s, episodeSourceLang))
      .map((s) => s.id)
      .join(',');
    if (!missingIds) return;

    const signature = `${settings.targetLanguage}:${episodeSourceLang}:${missingIds}`;
    if (autoEnglishSignatureRef.current === signature) return;
    autoEnglishSignatureRef.current = signature;

    void handleEnsureEnglishTranslations();
  }, [
    settings.targetLanguage,
    segments,
    episodeSourceLang,
    isProcessing,
    handleEnsureEnglishTranslations,
  ]);

  // Automatically populate missing Myanmar Slang translations when slangMode is enabled
  const autoSlangSignatureRef = useRef<string>('');
  useEffect(() => {
    if (isProcessing || segments.length === 0) return;
    if (!settings.slangMode || settings.targetLanguage === 'english') return;

    const translatedLines = segments.filter((s) =>
      Boolean(s.burmeseText?.trim() || s.perfectBurmeseText?.trim())
    );
    if (translatedLines.length === 0) return;

    const missingIds = translatedLines
      .filter((s) => segmentNeedsSlangTranslation(s))
      .map((s) => s.id)
      .join(',');
    if (!missingIds) return;

    const signature = `slang:${missingIds}`;
    if (autoSlangSignatureRef.current === signature) return;
    autoSlangSignatureRef.current = signature;

    void handleEnsureSlangTranslations(false);
  }, [
    settings.slangMode,
    settings.targetLanguage,
    segments,
    isProcessing,
    handleEnsureSlangTranslations,
  ]);

  const getStandardExportStyling = (): SrtStylingConfig | undefined =>
    srtStylingConfig.applyToStandardExports ? { ...srtStylingConfig, enabled: true } : undefined;

  const handleDownloadBurmeseSrt = async () => {
    let clean = filterOutDemoSegments(segments);
    if (clean.length === 0) return;
    if (settings.slangMode && clean.some((s) => segmentNeedsSlangTranslation(s)) && !isProcessing) {
      clean = await handleEnsureSlangTranslations(false);
    }
    const styling = getStandardExportStyling();
    const srtContent = buildSrtContent(clean, 'burmese', settings.slangMode, styling);
    const suffix = settings.slangMode ? 'slang.my.srt' : 'my.srt';
    downloadSrtFile(srtContent, `${baseFileName}.${suffix}`);
    appendLog(
      'Export',
      `Downloaded ${settings.slangMode ? 'Myanmar Slang' : 'Perfect Myanmar'}${
        styling ? ' (Custom Styled)' : ''
      } UTF-8 BOM subtitle file "${baseFileName}.${suffix}" (${clean.length} lines).`,
      'success'
    );
  };

  const handleDownloadPerfectMyanmarSrt = () => {
    const clean = filterOutDemoSegments(segments);
    if (clean.length === 0) return;
    const styling = getStandardExportStyling();
    const srtContent = buildSrtContent(clean, 'perfect_myanmar', false, styling);
    downloadSrtFile(srtContent, `${baseFileName}.perfect.my.srt`);
    appendLog(
      'Export',
      `Downloaded Perfect Myanmar${styling ? ' (Custom Styled)' : ''} subtitle file "${baseFileName}.perfect.my.srt" (${clean.length} lines).`,
      'success'
    );
  };

  const handleDownloadSlangMyanmarSrt = async () => {
    let clean = filterOutDemoSegments(segments);
    if (clean.length === 0) return;
    if (clean.some((s) => segmentNeedsSlangTranslation(s)) && !isProcessing) {
      clean = await handleEnsureSlangTranslations(false);
    }
    const styling = getStandardExportStyling();
    const srtContent = buildSrtContent(clean, 'slang_myanmar', true, styling);
    downloadSrtFile(srtContent, `${baseFileName}.slang.my.srt`);
    appendLog(
      'Export',
      `Downloaded Myanmar Slang${styling ? ' (Custom Styled)' : ''} subtitle file "${baseFileName}.slang.my.srt" (${clean.length} lines).`,
      'success'
    );
  };

  const handleDownloadEnglishSrt = async () => {
    let clean = filterOutDemoSegments(segments);
    if (clean.length === 0) return;
    const srcLang = detectTranscriptSourceLanguage(clean);
    if (clean.some((s) => segmentNeedsSecondaryTranslation(s, srcLang)) && !isProcessing) {
      clean = await handleEnsureEnglishTranslations();
    }
    const styling = getStandardExportStyling();
    const srtContent = buildSrtContent(clean, 'english', undefined, styling);
    const ext = srcLang === 'en' ? 'zh.srt' : 'en.srt';
    const langLabel = srcLang === 'en' ? 'Chinese (中文)' : 'English';
    downloadSrtFile(srtContent, `${baseFileName}.${ext}`);
    appendLog(
      'Export',
      `Downloaded ${langLabel}${styling ? ' (Custom Styled)' : ''} subtitle file "${baseFileName}.${ext}" (${clean.length} lines, original ${srcLang.toUpperCase()} excluded).`,
      'success'
    );
  };

  const handleDownloadBilingualSrt = async () => {
    let clean = filterOutDemoSegments(segments);
    if (clean.length === 0) return;
    const srcLang = detectTranscriptSourceLanguage(clean);
    if (clean.some((s) => segmentNeedsSecondaryTranslation(s, srcLang)) && !isProcessing) {
      clean = await handleEnsureEnglishTranslations();
    }
    if (settings.slangMode && clean.some((s) => segmentNeedsSlangTranslation(s)) && !isProcessing) {
      clean = await handleEnsureSlangTranslations(false);
    }
    const styling = getStandardExportStyling();
    const srtContent = buildSrtContent(clean, 'bilingual', settings.slangMode, styling);
    const pairCode = srcLang === 'en' ? 'my-zh' : 'my-en';
    const pairLabel = srcLang === 'en' ? 'MY + 中文' : 'MY + EN';
    const suffix = settings.slangMode
      ? `bilingual.slang.${pairCode}.srt`
      : `bilingual.${pairCode}.srt`;
    downloadSrtFile(srtContent, `${baseFileName}.${suffix}`);
    appendLog(
      'Export',
      `Downloaded Bilingual (${settings.slangMode ? `Myanmar Slang + ${pairLabel}` : `Perfect ${pairLabel}`}${
        styling ? ' · Custom Styled' : ''
      }) subtitle file "${baseFileName}.${suffix}" (${clean.length} lines).`,
      'success'
    );
  };

  const handleDownloadCustomStyledSrt = async (activeConfig: SrtStylingConfig) => {
    let clean = filterOutDemoSegments(segments);
    if (clean.length === 0) return;
    const srcLang = detectTranscriptSourceLanguage(clean);

    if (
      (activeConfig.exportLanguage === 'bilingual' || activeConfig.exportLanguage === 'english') &&
      clean.some((s) => segmentNeedsSecondaryTranslation(s, srcLang)) &&
      !isProcessing
    ) {
      clean = await handleEnsureEnglishTranslations();
    }
    if (
      activeConfig.exportLanguage === 'slang_myanmar' &&
      clean.some((s) => segmentNeedsSlangTranslation(s)) &&
      !isProcessing
    ) {
      clean = await handleEnsureSlangTranslations(false);
    }

    const preferSlang =
      activeConfig.exportLanguage === 'slang_myanmar'
        ? true
        : activeConfig.exportLanguage === 'perfect_myanmar'
        ? false
        : settings.slangMode;

    const effectiveConfig: SrtStylingConfig = { ...activeConfig, enabled: true };
    const srtContent = buildSrtContent(
      clean,
      activeConfig.exportLanguage,
      preferSlang,
      effectiveConfig
    );

    const syntaxTag = activeConfig.tagSyntax === 'markdown' ? 'md' : 'styled';
    const langSuffix =
      activeConfig.exportLanguage === 'bilingual'
        ? `bilingual.${srcLang === 'en' ? 'my-zh' : 'my-en'}`
        : activeConfig.exportLanguage === 'slang_myanmar'
        ? 'slang.my'
        : activeConfig.exportLanguage === 'english'
        ? srcLang === 'en'
          ? 'zh'
          : 'en'
        : 'perfect.my';

    const filename = `${baseFileName}.${syntaxTag}.${langSuffix}.srt`;
    const activeRuleCount = activeConfig.rules.filter((r) => r.enabled).length;
    downloadSrtFile(srtContent, filename);
    appendLog(
      'Export',
      `Exported Custom Styled SRT "${filename}" (${clean.length} lines · ${activeRuleCount} active rule(s) · ${
        activeConfig.tagSyntax === 'markdown' ? 'Markdown (*, **)' : 'SRT HTML (<i>, <b>)'
      }).`,
      'success'
    );
  };

  const handleDownloadCustomStyledAss = async (
    activeConfig: SrtStylingConfig,
    videoDimensions?: { width: number; height: number } | null
  ) => {
    let clean = filterOutDemoSegments(segments);
    if (clean.length === 0) return;
    const srcLang = detectTranscriptSourceLanguage(clean);

    if (
      (activeConfig.exportLanguage === 'bilingual' || activeConfig.exportLanguage === 'english') &&
      clean.some((s) => segmentNeedsSecondaryTranslation(s, srcLang)) &&
      !isProcessing
    ) {
      clean = await handleEnsureEnglishTranslations();
    }
    if (
      activeConfig.exportLanguage === 'slang_myanmar' &&
      clean.some((s) => segmentNeedsSlangTranslation(s)) &&
      !isProcessing
    ) {
      clean = await handleEnsureSlangTranslations(false);
    }

    const preferSlang =
      activeConfig.exportLanguage === 'slang_myanmar'
        ? true
        : activeConfig.exportLanguage === 'perfect_myanmar'
        ? false
        : settings.slangMode;

    const assContent = buildStyledAssContent(clean, activeConfig, preferSlang, videoDimensions);
    const langSuffix =
      activeConfig.exportLanguage === 'bilingual'
        ? `bilingual.${srcLang === 'en' ? 'my-zh' : 'my-en'}`
        : activeConfig.exportLanguage === 'slang_myanmar'
        ? 'slang.my'
        : activeConfig.exportLanguage === 'english'
        ? srcLang === 'en'
          ? 'zh'
          : 'en'
        : 'perfect.my';

    const filename = `${baseFileName}.styled.${langSuffix}.ass`;
    const activeRuleCount = activeConfig.rules.filter((r) => r.enabled).length;
    const resLabel =
      videoDimensions && videoDimensions.width > 0 && videoDimensions.height > 0
        ? `${Math.round(videoDimensions.width)}×${Math.round(videoDimensions.height)}`
        : '1920×1080';
    downloadAssFile(assContent, filename);
    appendLog(
      'Export',
      `Exported Pro Styled ASS "${filename}" (${clean.length} lines · PlayRes ${resLabel} · ${activeRuleCount} active rule(s) · full Bold/Italic/Color ASS overrides).`,
      'success'
    );
  };

  const handleCopyCustomStyledSrt = async (activeConfig: SrtStylingConfig): Promise<boolean> => {
    const clean = filterOutDemoSegments(segments);
    if (clean.length === 0) return false;

    const preferSlang =
      activeConfig.exportLanguage === 'slang_myanmar'
        ? true
        : activeConfig.exportLanguage === 'perfect_myanmar'
        ? false
        : settings.slangMode;

    const effectiveConfig: SrtStylingConfig = { ...activeConfig, enabled: true };
    const srtContent = buildSrtContent(
      clean,
      activeConfig.exportLanguage,
      preferSlang,
      effectiveConfig
    );

    try {
      await navigator.clipboard.writeText(srtContent);
      appendLog(
        'Export',
        `Copied Custom Styled SRT (${clean.length} lines) to clipboard.`,
        'success'
      );
      return true;
    } catch {
      appendLog('Export', 'Clipboard copy was blocked by browser permissions.', 'warn');
      return false;
    }
  };

  const handleApplyStylingToEditorLines = (activeConfig: SrtStylingConfig) => {
    const effectiveConfig: SrtStylingConfig = { ...activeConfig, enabled: true };
    let updatedCount = 0;

    setSegments((prev) =>
      prev.map((seg) => {
        const cleanMy = stripSrtFormattingTags(seg.burmeseText || '');
        const cleanPerfect = stripSrtFormattingTags(seg.perfectBurmeseText || '');
        const cleanSlang = stripSrtFormattingTags(seg.slangBurmeseText || '');
        const cleanEn = stripSrtFormattingTags(seg.englishText || '');
        const cleanZh = stripSrtFormattingTags(seg.chineseText || '');

        const nextMy = cleanMy ? applySrtStylingToText(cleanMy, effectiveConfig).text : seg.burmeseText;
        const nextPerfect = cleanPerfect
          ? applySrtStylingToText(cleanPerfect, effectiveConfig).text
          : seg.perfectBurmeseText;
        const nextSlang = cleanSlang
          ? applySrtStylingToText(cleanSlang, effectiveConfig).text
          : seg.slangBurmeseText;
        const nextEn = cleanEn
          ? applySrtStylingToText(cleanEn, effectiveConfig, { isSecondaryLanguage: true }).text
          : seg.englishText;
        const nextZh = cleanZh
          ? applySrtStylingToText(cleanZh, effectiveConfig, { isSecondaryLanguage: true }).text
          : seg.chineseText;

        if (
          nextMy !== seg.burmeseText ||
          nextPerfect !== seg.perfectBurmeseText ||
          nextSlang !== seg.slangBurmeseText ||
          nextEn !== seg.englishText ||
          nextZh !== seg.chineseText
        ) {
          updatedCount++;
        }

        return {
          ...seg,
          burmeseText: nextMy,
          perfectBurmeseText: nextPerfect,
          slangBurmeseText: nextSlang,
          englishText: nextEn,
          chineseText: nextZh,
        };
      })
    );

    appendLog(
      'Custom Styling',
      `Baked custom styling tags directly into ${updatedCount} subtitle line(s) in the Editor.`,
      'success'
    );
  };

  const handleStripTagsFromEditorLines = () => {
    let cleanedCount = 0;

    setSegments((prev) =>
      prev.map((seg) => {
        const nextMy = seg.burmeseText ? stripSrtFormattingTags(seg.burmeseText) : seg.burmeseText;
        const nextPerfect = seg.perfectBurmeseText
          ? stripSrtFormattingTags(seg.perfectBurmeseText)
          : seg.perfectBurmeseText;
        const nextSlang = seg.slangBurmeseText
          ? stripSrtFormattingTags(seg.slangBurmeseText)
          : seg.slangBurmeseText;
        const nextEn = seg.englishText ? stripSrtFormattingTags(seg.englishText) : seg.englishText;
        const nextZh = seg.chineseText ? stripSrtFormattingTags(seg.chineseText) : seg.chineseText;

        if (
          nextMy !== seg.burmeseText ||
          nextPerfect !== seg.perfectBurmeseText ||
          nextSlang !== seg.slangBurmeseText ||
          nextEn !== seg.englishText ||
          nextZh !== seg.chineseText
        ) {
          cleanedCount++;
        }

        return {
          ...seg,
          burmeseText: nextMy,
          perfectBurmeseText: nextPerfect,
          slangBurmeseText: nextSlang,
          englishText: nextEn,
          chineseText: nextZh,
        };
      })
    );

    appendLog(
      'Custom Styling',
      `Removed all HTML/Markdown formatting tags from ${cleanedCount} subtitle line(s).`,
      'info'
    );
  };

  const handlePrimaryDownloadSrt = () => {
    if (settings.targetLanguage === 'bilingual') {
      void handleDownloadBilingualSrt();
    } else if (settings.targetLanguage === 'english') {
      void handleDownloadEnglishSrt();
    } else {
      void handleDownloadBurmeseSrt();
    }
  };

  const translatedSegmentsCount = useMemo(
    () =>
      segments.filter((s) => {
        if (!s.burmeseText.trim()) return false;
        if (
          settings.slangMode &&
          settings.targetLanguage !== 'english' &&
          segmentNeedsSlangTranslation(s)
        ) {
          return false;
        }
        if (
          (settings.targetLanguage === 'bilingual' || settings.targetLanguage === 'english') &&
          segmentNeedsSecondaryTranslation(s, episodeSourceLang)
        ) {
          return false;
        }
        return true;
      }).length,
    [segments, settings.targetLanguage, settings.slangMode, episodeSourceLang]
  );
  const hasUntranslatedSegments = translatedSegmentsCount < segments.length;

  const hasUnfinishedWhisperChunks =
    checkpoint.stage1Completed &&
    !checkpoint.stage2Completed &&
    checkpoint.completedWhisperChunks < checkpoint.totalAudioChunks;

  const partialVisionScannedSec =
    masterAnalysisCache &&
    !masterAnalysisCache.visualOcrScanned &&
    typeof masterAnalysisCache.visualLastScannedSec === 'number' &&
    masterAnalysisCache.visualLastScannedSec > 0
      ? masterAnalysisCache.visualLastScannedSec
      : 0;

  const hasPartialVisionOcrResume = partialVisionScannedSec > 0;

  const canResume =
    hasUnfinishedWhisperChunks ||
    hasPartialVisionOcrResume ||
    hasUntranslatedSegments ||
    progress.stage === 'error';

  const resumeSummaryText = useMemo(() => {
    if (hasUnfinishedWhisperChunks) {
      return settings.uiLanguage === 'my'
        ? `Whisper အသံအပိုင်း (${checkpoint.completedWhisperChunks}/${checkpoint.totalAudioChunks}) အသင့်ရှိနေပါသည် — "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန်" ကိုနှိပ်၍ စာသားထုတ်ပြီး ဘာသာပြန်နိုင်ပါသည်။`
        : `Checkpoint at Whisper chunk ${checkpoint.completedWhisperChunks}/${checkpoint.totalAudioChunks} — ready to resume.`;
    }
    if (hasPartialVisionOcrResume) {
      return settings.uiLanguage === 'my'
        ? `Vision OCR (${Math.round(partialVisionScannedSec)}s အထိ ဖတ်ပြီး) မှ ရပ်ထားပါသည် — Resume နှိပ်၍ ဆက်ဖတ်နိုင်ပါသည်။`
        : `Vision OCR paused at ${Math.round(partialVisionScannedSec)}s — click Resume to continue.`;
    }
    if (segments.length === 0) {
      return settings.uiLanguage === 'my'
        ? 'စာတန်းထိုး မရှိသေးပါ — ဗီဒီယို/အသံဖိုင် သို့မဟုတ် .srt ဖိုင် ရွေးချယ်၍ စတင်ပါ။'
        : 'No subtitles loaded yet — select a video/audio file or import an .srt file to begin.';
    }
    if (hasUntranslatedSegments) {
      const remaining = segments.length - translatedSegmentsCount;
      return settings.uiLanguage === 'my'
        ? `စာကြောင်း ${translatedSegmentsCount}/${segments.length} ပြန်ပြီး (${remaining} ကြောင်း ကျန်ရှိသည်)`
        : `${translatedSegmentsCount}/${segments.length} lines localized (${remaining} remaining to resume)`;
    }
    return settings.uiLanguage === 'my'
      ? `စာတန်းထိုး ${segments.length} ကြောင်းလုံး ဘာသာပြန်ပြီး သိမ်းဆည်းထားပါသည်။`
      : `All ${segments.length} subtitle lines localized and saved in browser storage.`;
  }, [
    hasUnfinishedWhisperChunks,
    hasPartialVisionOcrResume,
    partialVisionScannedSec,
    hasUntranslatedSegments,
    checkpoint.completedWhisperChunks,
    checkpoint.totalAudioChunks,
    segments.length,
    translatedSegmentsCount,
    settings.uiLanguage,
  ]);

  return {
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
    handleEnsureSlangTranslations,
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
    handleDownloadBurmeseSrt,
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
  };
}
