import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppSettings,
  GeminiModelOption,
  GlossaryEntry,
  LogEntry,
  LogLevel,
  MasterAnalysisCache,
  OverlayStyleConfig,
  PipelineCheckpoint,
  PipelineProgress,
  PreviewSourceMode,
  ProjectSummary,
  ProviderRoutingMode,
  SavedProject,
  SeriesProfile,
  SrtStylingConfig,
  SttEngineMode,
  SubtitleSegment,
  TargetLanguageMode,
  TranslationGenre,
  MasterPromoLock,
  PromoKitResult,
  ProjectSourceMetadata,
  UILanguage,
  WhisperModelOption,
  getVideoFingerprint,
} from '../types/subtitle';
import {
  generatePromoKit,
  resolvePromoSourceMode,
} from '../services/promoKitService';
import { loadRecapScriptSegmentsForProject } from '../utils/recapProjectStorage';
import {
  detectTranscriptSourceLanguage,
  filterOutDemoSegments,
  isSampleSubtitles,
} from '../utils/srt';
import {
  DEFAULT_SRT_STYLING_CONFIG,
  loadSrtStylingConfig,
  saveSrtStylingConfig,
} from '../utils/srtStyling';
import {
  DEFAULT_OVERLAY_STYLE,
  OVERLAY_STYLE_STORAGE_KEY,
  loadSavedOverlayStyle,
} from '../components/editor/overlayStyleConstants';
import {
  DEFAULT_CHECKPOINT,
  PersistedWorkspaceState,
  clearProjectMediaAndChunksFromIDB,
  clearRenderedRecapFileFromIDB,
  clearWorkspaceFromLocalStorage,
  purgeLegacyTranscriptBackupFromLocalStorage,
  createNewProject,
  deleteProject,
  downloadMmprojFile,
  generateProjectId,
  listProjects,
  loadAudioChunksFromIDB,
  loadMediaFileFromIDB,
  loadProjectSnapshot,
  loadRenderedRecapFileFromIDB,
  loadTranscriptBackupFromLocalStorage,
  loadWorkspaceFromIDB,
  loadWorkspaceFromLocalStorage,
  parseMmprojFile,
  saveProjectSnapshot,
  saveRenderedRecapFileToIDB,
  saveWorkspaceToIDB,
  sanitizeMasterPromoLock,
  sanitizeSourceMetadata,
} from '../utils/persistence';
import type { UrlInspectResult } from '../services/urlMediaService';
import { resetAllRouterCooldowns } from '../services/aiTaskRouter';
import { clearKeyHealth } from '../utils/keyHealthStore';
import { ExtractedAudioChunk } from '../services/ffmpegService';
import { extractGlossaryFromTranscript } from '../services/geminiService';
import { mergeDuplicateGlossaryEntries } from '../components/GlossaryDrawer';
import type { PlatformLayoutMode } from '../components/SubtitleEditor';

export const STORAGE_KEYS = {
  GROQ_KEY: 'groq_api_key',
  GROQ_KEY_POOL: 'groq_api_key_pool_v1',
  GEMINI_KEY: 'gemini_api_key',
  GEMINI_KEY_POOL: 'gemini_api_key_pool_v1',
  PROVIDER_ROUTING_MODE: 'subtitle_provider_routing_mode_v1',
  GENRE: 'subtitle_translation_genre',
  SLANG_MODE: 'subtitle_slang_mode',
  TARGET_LANG: 'subtitle_target_lang',
  UI_LANG: 'subtitle_ui_lang',
  GEMINI_MODEL: 'subtitle_gemini_model',
  WHISPER_MODEL: 'subtitle_whisper_model',
  SERIES_PROFILES: 'subtitle_series_profiles_v1',
  ACTIVE_PROFILE_ID: 'subtitle_active_profile_id_v1',
  PLATFORM_LAYOUT: 'subtitle_platform_layout_v1',
  CHUNK_COOLDOWN: 'subtitle_chunk_cooldown_sec',
  GEMINI_BATCH_SIZE: 'subtitle_gemini_batch_size',
  GROQ_CHUNK_MINUTES: 'subtitle_groq_chunk_minutes',
  STT_ENGINE: 'subtitle_stt_engine_v1',
  ENABLE_VISION_OCR: 'subtitle_enable_vision_ocr_v1',
  SUBTITLE_LEAD_IN_MS: 'subtitle_lead_in_ms_v1',
  SUBTITLE_LINGER_MS: 'subtitle_linger_ms_v1',
  ACTIVE_PROJECT_ID: 'subtitle_active_project_id_v1',
  ACTIVE_PROJECT_NAME: 'subtitle_active_project_name_v1',
  TIMING_OFFSET_SEC: 'subtitle_timing_offset_sec_v1',
};

const DEFAULT_SERIES_PROFILES: SeriesProfile[] = [
  {
    id: 'profile-none',
    name: 'None (Empty — No Glossary)',
    updatedAt: new Date().toISOString(),
    entries: [],
  },
  {
    id: 'profile-btth',
    name: 'Battle Through the Heavens (Donghua)',
    updatedAt: new Date().toISOString(),
    entries: [
      {
        id: 'btth-1',
        originalTerm: 'Xiao Yan',
        myanmarTranslation: 'ရှောင်ယန်',
        pronounNote: 'Male lead - uses ငါ/မင်း with peers, ကျွန်တော်/ဆရာ with Yao Lao & elders',
      },
      {
        id: 'btth-2',
        originalTerm: 'Yao Lao',
        myanmarTranslation: 'ဆရာယောင်လောင်',
        pronounNote: 'Master of Xiao Yan - speaks with wise mentor tone (ငါ/မင်း or တပည့်လေး)',
      },
      {
        id: 'btth-3',
        originalTerm: 'Sect Master',
        myanmarTranslation: 'ဂိုဏ်းချုပ်',
        pronounNote: 'Formal sect leader title - addressed respectfully as ဂိုဏ်းချုပ်ကြီး',
      },
      {
        id: 'btth-4',
        originalTerm: 'Qi',
        myanmarTranslation: 'ချီစွမ်းအင်',
        pronounNote: 'Spiritual cultivation energy (Dou Qi => ဒိုချီစွမ်းအင်)',
      },
    ],
  },
  {
    id: 'profile-default',
    name: 'Default (General)',
    updatedAt: new Date().toISOString(),
    entries: [
      {
        id: 'def-1',
        originalTerm: 'Captain',
        myanmarTranslation: 'ခေါင်းဆောင်',
        pronounNote: 'Team leader - subordinates use ကျွန်တော်/ခေါင်းဆောင်',
      },
    ],
  },
];

function loadInitialProfiles(): { profiles: SeriesProfile[]; activeId: string } {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.SERIES_PROFILES);
    const savedActiveId = localStorage.getItem(STORAGE_KEYS.ACTIVE_PROFILE_ID);
    if (raw) {
      const parsed = JSON.parse(raw) as SeriesProfile[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        const hasNone = parsed.some((p) => p.id === 'profile-none');
        const normalizedProfiles = hasNone
          ? parsed
          : [DEFAULT_SERIES_PROFILES[0], ...parsed];
        const activeExists = normalizedProfiles.some((p) => p.id === savedActiveId);
        return {
          profiles: normalizedProfiles,
          activeId: activeExists && savedActiveId ? savedActiveId : normalizedProfiles[0].id,
        };
      }
    }
  } catch {
    // fallback to defaults
  }
  return {
    profiles: DEFAULT_SERIES_PROFILES,
    activeId: DEFAULT_SERIES_PROFILES[0].id,
  };
}

function parsePoolJson(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed
        .map((k) => (typeof k === 'string' ? k.trim() : ''))
        .filter(Boolean);
    }
  } catch {
    // ignore
  }
  return [];
}

function loadInitialSettings(): AppSettings {
  try {
    localStorage.removeItem('github_models_api_key');
    localStorage.removeItem('github_models_api_key_pool_v1');
  } catch {
    // ignore storage errors
  }
  const groqApiKey = (localStorage.getItem(STORAGE_KEYS.GROQ_KEY) ?? '').trim();
  const groqApiKeyPool = parsePoolJson(localStorage.getItem(STORAGE_KEYS.GROQ_KEY_POOL));
  const geminiApiKey = (localStorage.getItem(STORAGE_KEYS.GEMINI_KEY) ?? '').trim();
  const geminiApiKeyPool = parsePoolJson(localStorage.getItem(STORAGE_KEYS.GEMINI_KEY_POOL));
  const savedRoutingMode = localStorage.getItem(
    STORAGE_KEYS.PROVIDER_ROUTING_MODE
  ) as ProviderRoutingMode | null;
  const providerRoutingMode: ProviderRoutingMode =
    savedRoutingMode === 'gemini_first' || savedRoutingMode === 'groq_openrouter_first'
      ? savedRoutingMode
      : 'smart_balanced';
  const savedGenre = localStorage.getItem(STORAGE_KEYS.GENRE) as TranslationGenre | null;
  const savedSlang = localStorage.getItem(STORAGE_KEYS.SLANG_MODE) === 'true';
  const savedTargetLang = localStorage.getItem(
    STORAGE_KEYS.TARGET_LANG
  ) as TargetLanguageMode | null;
  const savedUiLang = localStorage.getItem(STORAGE_KEYS.UI_LANG) as UILanguage | null;
  const savedGeminiModel = localStorage.getItem(
    STORAGE_KEYS.GEMINI_MODEL
  ) as GeminiModelOption | null;
  const savedWhisperModel = localStorage.getItem(
    STORAGE_KEYS.WHISPER_MODEL
  ) as WhisperModelOption | null;

  const rawCooldown = Number(localStorage.getItem(STORAGE_KEYS.CHUNK_COOLDOWN));
  const chunkCooldownSeconds =
    Number.isFinite(rawCooldown) && localStorage.getItem(STORAGE_KEYS.CHUNK_COOLDOWN) !== null
      ? Math.max(0, Math.min(60, Math.round(rawCooldown)))
      : 2;

  const QUALITY_DEFAULTS_MIGRATION_KEY = 'subtitle_quality_first_defaults_v2_migrated';
  const alreadyMigratedQualityDefaults =
    localStorage.getItem(QUALITY_DEFAULTS_MIGRATION_KEY) === 'true';
  const QUALITY_ENGINE_V3_MIGRATION_KEY = 'subtitle_quality_engine_v3_migrated';
  const alreadyMigratedV3 = localStorage.getItem(QUALITY_ENGINE_V3_MIGRATION_KEY) === 'true';
  const STAGE3_BATCH70_MIGRATION_KEY = 'subtitle_stage3_batch70_v1_migrated';
  const alreadyMigratedBatch70 =
    localStorage.getItem(STAGE3_BATCH70_MIGRATION_KEY) === 'true';

  const rawGeminiBatch = Number(localStorage.getItem(STORAGE_KEYS.GEMINI_BATCH_SIZE));
  const hasSavedGeminiBatch =
    localStorage.getItem(STORAGE_KEYS.GEMINI_BATCH_SIZE) !== null &&
    Number.isFinite(rawGeminiBatch) &&
    rawGeminiBatch >= 10;
  let geminiBatchSize = hasSavedGeminiBatch
    ? Math.max(10, Math.min(80, Math.round(rawGeminiBatch)))
    : 70;
  if (!alreadyMigratedBatch70) {
    if (!hasSavedGeminiBatch || rawGeminiBatch === 20 || rawGeminiBatch === 30 || rawGeminiBatch === 35) {
      geminiBatchSize = 70;
      try {
        localStorage.setItem(STORAGE_KEYS.GEMINI_BATCH_SIZE, '70');
      } catch {
        // ignore storage quota errors
      }
    }
    try {
      localStorage.setItem(STAGE3_BATCH70_MIGRATION_KEY, 'true');
    } catch {
      // ignore storage quota errors
    }
  }

  const rawGroqChunkMin = Number(localStorage.getItem(STORAGE_KEYS.GROQ_CHUNK_MINUTES));
  const groqChunkMinutes =
    Number.isFinite(rawGroqChunkMin) && rawGroqChunkMin >= 1
      ? Math.max(1, Math.min(15, Math.round(rawGroqChunkMin)))
      : 5;

  const savedSttEngine = localStorage.getItem(STORAGE_KEYS.STT_ENGINE) as SttEngineMode | null;
  let sttEngine: SttEngineMode =
    savedSttEngine === 'groq_only'
      ? 'groq_only'
      : savedSttEngine === 'balanced'
      ? 'balanced'
      : 'gemini_primary';
  // One-time v3 upgrade: promote untouched 'balanced' default to Quality-First 'gemini_primary' (Gemini Audio + Vocal Gender)
  if (!alreadyMigratedV3 && sttEngine === 'balanced') {
    sttEngine = 'gemini_primary';
  }

  const AUTO_ENGINE_V4_MIGRATION_KEY = 'subtitle_auto_engine_v4_migrated';
  const alreadyMigratedV4 = localStorage.getItem(AUTO_ENGINE_V4_MIGRATION_KEY) === 'true';
  const rawVisionOcr = localStorage.getItem(STORAGE_KEYS.ENABLE_VISION_OCR);
  const enableVisionOcr = rawVisionOcr === 'true';
  if (!alreadyMigratedV4) {
    try {
      if (rawVisionOcr === null) {
        localStorage.setItem(STORAGE_KEYS.ENABLE_VISION_OCR, 'false');
      }
      localStorage.setItem(AUTO_ENGINE_V4_MIGRATION_KEY, 'true');
    } catch {
      // ignore storage quota errors
    }
  }

  const rawLeadIn = Number(localStorage.getItem(STORAGE_KEYS.SUBTITLE_LEAD_IN_MS));
  const subtitleLeadInMs =
    Number.isFinite(rawLeadIn) && localStorage.getItem(STORAGE_KEYS.SUBTITLE_LEAD_IN_MS) !== null
      ? Math.max(0, Math.min(300, Math.round(rawLeadIn)))
      : 50;

  const rawLinger = Number(localStorage.getItem(STORAGE_KEYS.SUBTITLE_LINGER_MS));
  const subtitleLingerMs =
    Number.isFinite(rawLinger) && localStorage.getItem(STORAGE_KEYS.SUBTITLE_LINGER_MS) !== null
      ? Math.max(100, Math.min(1200, Math.round(rawLinger)))
      : 450;

  const VALID_GEMINI_MODELS: GeminiModelOption[] = [
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
  ];
  let resolvedGeminiModel: GeminiModelOption =
    savedGeminiModel && VALID_GEMINI_MODELS.includes(savedGeminiModel)
      ? savedGeminiModel
      : 'gemini-4-hydrogen';
  if (!alreadyMigratedV3 && !VALID_GEMINI_MODELS.includes(resolvedGeminiModel)) {
    resolvedGeminiModel = 'gemini-4-hydrogen';
  }
  if (
    !alreadyMigratedQualityDefaults ||
    !alreadyMigratedV3 ||
    (savedGeminiModel && savedGeminiModel !== resolvedGeminiModel)
  ) {
    try {
      localStorage.setItem(STORAGE_KEYS.GEMINI_MODEL, resolvedGeminiModel);
      localStorage.setItem(STORAGE_KEYS.STT_ENGINE, sttEngine);
      localStorage.setItem(QUALITY_DEFAULTS_MIGRATION_KEY, 'true');
      localStorage.setItem(QUALITY_ENGINE_V3_MIGRATION_KEY, 'true');
    } catch {
      // ignore storage quota errors
    }
  }

  const resolvedInitialGenre: TranslationGenre = savedSlang
    ? 'Myanmar Slang / Street & Youth (မြန်မာဗန်းစကား)'
    : savedGenre || 'Movie / Drama (Natural Spoken)';
  const resolvedInitialSlang =
    savedSlang || resolvedInitialGenre === 'Myanmar Slang / Street & Youth (မြန်မာဗန်းစကား)';

  return {
    groqApiKey,
    groqApiKeyPool: Array.from(
      new Set([...(groqApiKey ? [groqApiKey] : []), ...groqApiKeyPool])
    ),
    geminiApiKey,
    geminiApiKeyPool: Array.from(
      new Set([...(geminiApiKey ? [geminiApiKey] : []), ...geminiApiKeyPool])
    ),
    githubApiKey: '',
    githubApiKeyPool: [],
    providerRoutingMode,
    genre: resolvedInitialGenre,
    slangMode: resolvedInitialSlang,
    targetLanguage: savedTargetLang || 'myanmar',
    uiLanguage: savedUiLang === 'en' ? 'en' : 'my',
    geminiModel: resolvedGeminiModel,
    whisperModel:
      savedWhisperModel === 'whisper-large-v3'
        ? 'whisper-large-v3'
        : 'whisper-large-v3-turbo',
    sttEngine,
    chunkCooldownSeconds,
    geminiBatchSize,
    groqChunkMinutes,
    enableVisionOcr,
    subtitleLeadInMs,
    subtitleLingerMs,
  };
}

function persistAppSettingsToLocalStorage(s: AppSettings): void {
  try {
    localStorage.setItem(STORAGE_KEYS.GROQ_KEY, s.groqApiKey || '');
    localStorage.setItem(
      STORAGE_KEYS.GROQ_KEY_POOL,
      JSON.stringify(s.groqApiKeyPool || [])
    );
    localStorage.setItem(STORAGE_KEYS.GEMINI_KEY, s.geminiApiKey || '');
    localStorage.setItem(
      STORAGE_KEYS.GEMINI_KEY_POOL,
      JSON.stringify(s.geminiApiKeyPool || [])
    );
    localStorage.setItem(
      STORAGE_KEYS.PROVIDER_ROUTING_MODE,
      s.providerRoutingMode || 'smart_balanced'
    );
    localStorage.setItem(STORAGE_KEYS.GENRE, s.genre);
    localStorage.setItem(STORAGE_KEYS.SLANG_MODE, String(s.slangMode));
    localStorage.setItem(STORAGE_KEYS.TARGET_LANG, s.targetLanguage);
    localStorage.setItem(STORAGE_KEYS.UI_LANG, s.uiLanguage);
    localStorage.setItem(STORAGE_KEYS.GEMINI_MODEL, s.geminiModel);
    localStorage.setItem(STORAGE_KEYS.WHISPER_MODEL, s.whisperModel);
    localStorage.setItem(
      STORAGE_KEYS.CHUNK_COOLDOWN,
      String(s.chunkCooldownSeconds ?? 2)
    );
    localStorage.setItem(
      STORAGE_KEYS.GEMINI_BATCH_SIZE,
      String(s.geminiBatchSize ?? 70)
    );
    localStorage.setItem(
      STORAGE_KEYS.GROQ_CHUNK_MINUTES,
      String(s.groqChunkMinutes ?? 5)
    );
    localStorage.setItem(
      STORAGE_KEYS.STT_ENGINE,
      s.sttEngine === 'groq_only'
        ? 'groq_only'
        : s.sttEngine === 'balanced'
        ? 'balanced'
        : 'gemini_primary'
    );
    localStorage.setItem(
      STORAGE_KEYS.ENABLE_VISION_OCR,
      String(Boolean(s.enableVisionOcr))
    );
    localStorage.setItem(
      STORAGE_KEYS.SUBTITLE_LEAD_IN_MS,
      String(Math.max(0, Math.min(300, Math.round(s.subtitleLeadInMs ?? 50))))
    );
    localStorage.setItem(
      STORAGE_KEYS.SUBTITLE_LINGER_MS,
      String(Math.max(100, Math.min(1200, Math.round(s.subtitleLingerMs ?? 450))))
    );
  } catch {
    // ignore storage quota or private browsing errors
  }
}

function normalizeRestoredProgress(savedProgress?: PipelineProgress): PipelineProgress {
  if (
    savedProgress &&
    (savedProgress.currentTask?.includes('gemini-2.5-') ||
      savedProgress.currentTask?.includes('gemini-4-argon') ||
      savedProgress.currentTask?.includes('gemini-4-carbon'))
  ) {
    return {
      ...savedProgress,
      stage: 'stage3_gemini',
      currentTask:
        'Gemini မော်ဒယ်ကို gemini-4-hydrogen (Quality-First) သို့ အဆင့်မြှင့်တင်ပြီးပါပြီ — "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန်" ကိုနှိပ်၍ ချက်ချင်း ပြန်ဆက်နိုင်ပါသည်။',
    };
  }
  if (
    savedProgress &&
    (savedProgress.stage === 'stage1_ffmpeg' ||
      savedProgress.stage === 'stage2_whisper' ||
      savedProgress.stage === 'stage3_gemini')
  ) {
    return {
      ...savedProgress,
      stage: 'error',
      errorDetail: 'PIPELINE_PAUSED_BY_USER',
      currentTask:
        'ယခင် လုပ်ငန်းစဉ် ခေတ္တရပ်တန့်သွားပါသည် — "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန်" ကိုနှိပ်၍ တန်းဆက်နိုင်ပါသည်။',
    };
  }
  return (
    savedProgress || {
      stage: 'idle',
      stageNumber: 0,
      percent: 0,
      currentTask:
        'အသင့်ရှိနေပါသည် — ဗီဒီယို/အသံဖိုင် ရွေးချယ်ပါ သို့မဟုတ် အောက်ပါ စာတန်းထိုးများကို စမ်းသပ်ပြင်ဆင်ပါ။',
    }
  );
}

export function useWorkspacePersistence() {
  const [settings, setSettings] = useState<AppSettings>(loadInitialSettings);
  const initialPersisted = useMemo(() => loadWorkspaceFromLocalStorage(), []);
  const initialGlossaryState = useMemo(() => loadInitialProfiles(), []);

  const [seriesProfiles, setSeriesProfiles] = useState<SeriesProfile[]>(
    initialGlossaryState.profiles
  );
  const [activeProfileId, setActiveProfileId] = useState<string>(
    initialGlossaryState.activeId
  );
  const [isExtractingGlossary, setIsExtractingGlossary] = useState<boolean>(false);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [renderedRecapFile, setRenderedRecapFile] = useState<File | null>(null);
  const [previewSourceMode, setPreviewSourceMode] = useState<PreviewSourceMode>('original');
  const [cachedAudioChunks, setCachedAudioChunks] = useState<ExtractedAudioChunk[]>([]);
  const [baseFileName, setBaseFileName] = useState<string>(
    initialPersisted?.baseFileName || 'subtitles'
  );
  const [segments, setSegments] = useState<SubtitleSegment[]>(() => {
    const hasUserSource = Boolean(
      initialPersisted?.checkpoint?.mediaFileName ||
        initialPersisted?.checkpoint?.stage1Completed ||
        initialPersisted?.checkpoint?.stage2Completed
    );
    if (hasUserSource && initialPersisted?.segments && initialPersisted.segments.length > 0) {
      const cleaned = filterOutDemoSegments(initialPersisted.segments);
      if (cleaned.length > 0) {
        return cleaned;
      }
    }
    if (hasUserSource) {
      const backup = loadTranscriptBackupFromLocalStorage();
      if (backup && backup.segments.length > 0) {
        return filterOutDemoSegments(backup.segments);
      }
    }
    return [];
  });
  const [recapSyncedSegments, setRecapSyncedSegments] = useState<SubtitleSegment[]>(() => {
    const hasUserSource = Boolean(
      initialPersisted?.checkpoint?.mediaFileName ||
        initialPersisted?.checkpoint?.stage1Completed ||
        initialPersisted?.checkpoint?.stage2Completed
    );
    if (
      hasUserSource &&
      Array.isArray(initialPersisted?.recapSyncedSegments) &&
      initialPersisted.recapSyncedSegments.length > 0
    ) {
      return filterOutDemoSegments(initialPersisted.recapSyncedSegments);
    }
    return [];
  });
  const [recapRemappedOriginalSegments, setRecapRemappedOriginalSegments] = useState<
    SubtitleSegment[]
  >(() => {
    const hasUserSource = Boolean(
      initialPersisted?.checkpoint?.mediaFileName ||
        initialPersisted?.checkpoint?.stage1Completed ||
        initialPersisted?.checkpoint?.stage2Completed
    );
    if (
      hasUserSource &&
      Array.isArray(initialPersisted?.recapRemappedOriginalSegments) &&
      initialPersisted.recapRemappedOriginalSegments.length > 0
    ) {
      return filterOutDemoSegments(initialPersisted.recapRemappedOriginalSegments);
    }
    return [];
  });
  const [recapBurnedInSubtitles, setRecapBurnedInSubtitles] = useState<boolean>(() =>
    Boolean(initialPersisted?.recapBurnedInSubtitles)
  );
  const [masterAnalysisCache, setMasterAnalysisCache] = useState<MasterAnalysisCache | null>(
    () => initialPersisted?.masterAnalysisCache ?? null
  );
  const [promoKit, setPromoKit] = useState<PromoKitResult | null>(
    () => initialPersisted?.promoKit ?? null
  );
  const [sourceMetadata, setSourceMetadata] = useState<ProjectSourceMetadata | undefined>(
    () => initialPersisted?.sourceMetadata
  );
  const [masterPromoLock, setMasterPromoLock] = useState<MasterPromoLock | undefined>(
    () => initialPersisted?.masterPromoLock
  );
  const [isGeneratingPromoKit, setIsGeneratingPromoKit] = useState(false);
  const [checkpoint, setCheckpoint] = useState<PipelineCheckpoint>(
    initialPersisted?.checkpoint || DEFAULT_CHECKPOINT
  );
  const [progress, setProgress] = useState<PipelineProgress>(() => {
    const savedProgress = initialPersisted?.progress;
    if (
      savedProgress &&
      (savedProgress.currentTask?.includes('gemini-2.5-') ||
        savedProgress.currentTask?.includes('gemini-4-argon') ||
        savedProgress.currentTask?.includes('gemini-4-carbon'))
    ) {
      return {
        ...savedProgress,
        stage: 'stage3_gemini',
        currentTask:
          'Gemini မော်ဒယ်ကို gemini-4-hydrogen (Quality-First) သို့ အဆင့်မြှင့်တင်ပြီးပါပြီ — "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန်" ကိုနှိပ်၍ ချက်ချင်း ပြန်ဆက်နိုင်ပါသည်။',
      };
    }
    // If page refreshed or closed while a pipeline stage was actively running, surface a clear resumable state immediately
    if (
      savedProgress &&
      (savedProgress.stage === 'stage1_ffmpeg' ||
        savedProgress.stage === 'stage2_whisper' ||
        savedProgress.stage === 'stage3_gemini')
    ) {
      return {
        ...savedProgress,
        stage: 'error',
        errorDetail: 'PIPELINE_PAUSED_BY_USER',
        currentTask:
          'ယခင် လုပ်ငန်းစဉ် ခေတ္တရပ်တန့်သွားပါသည် — "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန်" ကိုနှိပ်၍ တန်းဆက်နိုင်ပါသည်။',
      };
    }
    return (
      savedProgress || {
        stage: 'idle',
        stageNumber: 0,
        percent: 0,
        currentTask:
          'အသင့်ရှိနေပါသည် — ဗီဒီယို/အသံဖိုင် ရွေးချယ်ပါ သို့မဟုတ် အောက်ပါ စာတန်းထိုးများကို စမ်းသပ်ပြင်ဆင်ပါ။',
      }
    );
  });
  const [logs, setLogs] = useState<LogEntry[]>(
    initialPersisted?.logs && initialPersisted.logs.length > 0
      ? initialPersisted.logs
      : [
          {
            id: 'init-1',
            timestamp: new Date().toLocaleTimeString('en-GB', { hour12: false }),
            stage: 'System',
            message:
              'Myanmar AI Subtitle Studio initialized with Series Glossary & Character Bible and Resumable Checkpoints.',
            level: 'info',
          },
        ]
  );

  const [srtStylingConfig, setSrtStylingConfig] = useState<SrtStylingConfig>(() =>
    loadSrtStylingConfig()
  );

  const [overlayStyle, setOverlayStyle] = useState<OverlayStyleConfig>(() =>
    loadSavedOverlayStyle()
  );

  const [timingOffsetSeconds, setTimingOffsetSeconds] = useState<number>(() => {
    const raw = Number(localStorage.getItem(STORAGE_KEYS.TIMING_OFFSET_SEC));
    return Number.isFinite(raw) ? raw : 0;
  });

  const [activeProjectId, setActiveProjectId] = useState<string>(() => {
    const stored = localStorage.getItem(STORAGE_KEYS.ACTIVE_PROJECT_ID)?.trim();
    return stored || generateProjectId();
  });

  const [activeProjectName, setActiveProjectName] = useState<string>(() => {
    const stored = localStorage.getItem(STORAGE_KEYS.ACTIVE_PROJECT_NAME)?.trim();
    if (stored) return stored;
    const mediaTitle = initialPersisted?.checkpoint?.mediaFileName?.replace(/\.[^/.]+$/, '').trim();
    if (mediaTitle) return mediaTitle;
    if (initialPersisted?.baseFileName && initialPersisted.baseFileName !== 'subtitles') {
      return initialPersisted.baseFileName;
    }
    return 'Episode 01';
  });

  const [savedProjects, setSavedProjects] = useState<ProjectSummary[]>([]);
  const [autoSaveStatus, setAutoSaveStatus] = useState<'saved' | 'saving'>('saved');
  const [hasHydratedProjects, setHasHydratedProjects] = useState<boolean>(false);
  const skipNextAutoSaveRef = useRef<boolean>(false);
  const binaryLoadSeqRef = useRef<number>(0);
  const activeProjectIdRef = useRef(activeProjectId);
  const workspaceAutoSaveTimerRef = useRef<number | null>(null);
  const projectSnapshotAutoSaveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    activeProjectIdRef.current = activeProjectId;
  }, [activeProjectId]);

  const cancelPendingAutoSaveTimers = useCallback(() => {
    if (workspaceAutoSaveTimerRef.current != null) {
      window.clearTimeout(workspaceAutoSaveTimerRef.current);
      workspaceAutoSaveTimerRef.current = null;
    }
    if (projectSnapshotAutoSaveTimerRef.current != null) {
      window.clearTimeout(projectSnapshotAutoSaveTimerRef.current);
      projectSnapshotAutoSaveTimerRef.current = null;
    }
  }, []);

  const [platformLayout, setPlatformLayout] = useState<PlatformLayoutMode>(() => {
    const saved = localStorage.getItem(STORAGE_KEYS.PLATFORM_LAYOUT);
    if (saved === 'android_apk' || saved === 'desktop_app' || saved === 'auto') {
      return saved;
    }
    return 'auto';
  });

  const activeProfile = useMemo(
    () => seriesProfiles.find((p) => p.id === activeProfileId) || seriesProfiles[0],
    [seriesProfiles, activeProfileId]
  );
  const activeGlossaryEntries = useMemo(
    () => activeProfile?.entries || [],
    [activeProfile]
  );

  const appendLog = useCallback((stage: string, message: string, level: LogLevel = 'info') => {
    const timestamp = new Date().toLocaleTimeString('en-GB', { hour12: false });
    setLogs((prev) => [
      ...prev,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp,
        stage,
        message,
        level,
      },
    ]);
  }, []);

  const buildCurrentProjectSnapshot = useCallback(
    (override?: Partial<SavedProject>): SavedProject => {
      const cleanSegments = filterOutDemoSegments(override?.segments ?? segments);
      const cleanRecapSynced = filterOutDemoSegments(
        override?.recapSyncedSegments ?? recapSyncedSegments
      );
      const cleanRecapRemapped = filterOutDemoSegments(
        override?.recapRemappedOriginalSegments ?? recapRemappedOriginalSegments
      );
      const sourceLang =
        override?.sourceLang ??
        (cleanSegments.length > 0 ? detectTranscriptSourceLanguage(cleanSegments) : 'other');
      const mediaFileName =
        override?.mediaFileName ??
        selectedFile?.name ??
        checkpoint.mediaFileName ??
        undefined;

      return createNewProject(override?.name ?? activeProjectName, {
        id: override?.id ?? activeProjectId,
        name: override?.name ?? activeProjectName,
        updatedAt: override?.updatedAt ?? Date.now(),
        mediaFileName,
        baseFileName: override?.baseFileName ?? baseFileName,
        segments: cleanSegments,
        recapSyncedSegments: cleanRecapSynced.length > 0 ? cleanRecapSynced : undefined,
        recapRemappedOriginalSegments:
          cleanRecapRemapped.length > 0 ? cleanRecapRemapped : undefined,
        recapBurnedInSubtitles:
          typeof override?.recapBurnedInSubtitles === 'boolean'
            ? override.recapBurnedInSubtitles
            : recapBurnedInSubtitles,
        masterAnalysisCache: override?.masterAnalysisCache ?? masterAnalysisCache ?? undefined,
        checkpoint: override?.checkpoint ?? checkpoint,
        activeGlossaryId: override?.activeGlossaryId ?? activeProfileId,
        blurBand: override?.blurBand ?? overlayStyle,
        stylingRules: override?.stylingRules ?? srtStylingConfig,
        sourceLang,
        targetGenre: override?.targetGenre ?? settings.genre,
        targetLanguage: override?.targetLanguage ?? settings.targetLanguage,
        slangMode: override?.slangMode ?? settings.slangMode,
        timingOffsetSeconds: override?.timingOffsetSeconds ?? timingOffsetSeconds,
        promoKit:
          override && 'promoKit' in override
            ? override.promoKit ?? undefined
            : promoKit ?? undefined,
        sourceMetadata:
          override && 'sourceMetadata' in override ? override.sourceMetadata : sourceMetadata,
        masterPromoLock:
          override && 'masterPromoLock' in override ? override.masterPromoLock : masterPromoLock,
      });
    },
    [
      activeProjectId,
      activeProjectName,
      activeProfileId,
      baseFileName,
      checkpoint,
      masterAnalysisCache,
      masterPromoLock,
      promoKit,
      sourceMetadata,
      overlayStyle,
      recapBurnedInSubtitles,
      recapRemappedOriginalSegments,
      recapSyncedSegments,
      segments,
      selectedFile?.name,
      settings.genre,
      settings.slangMode,
      settings.targetLanguage,
      srtStylingConfig,
      timingOffsetSeconds,
    ]
  );

  // Persist active project identity, overlayStyle, and timingOffsetSeconds to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.ACTIVE_PROJECT_ID, activeProjectId);
      localStorage.setItem(STORAGE_KEYS.ACTIVE_PROJECT_NAME, activeProjectName);
    } catch {
      // ignore quota errors
    }
  }, [activeProjectId, activeProjectName]);

  useEffect(() => {
    try {
      localStorage.setItem(OVERLAY_STYLE_STORAGE_KEY, JSON.stringify(overlayStyle));
    } catch {
      // ignore quota errors
    }
  }, [overlayStyle]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.TIMING_OFFSET_SEC, String(timingOffsetSeconds));
    } catch {
      // ignore quota errors
    }
  }, [timingOffsetSeconds]);

  // Persist Series Profiles and Active Profile ID to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.SERIES_PROFILES, JSON.stringify(seriesProfiles));
      localStorage.setItem(STORAGE_KEYS.ACTIVE_PROFILE_ID, activeProfileId);
    } catch {
      // ignore storage quota errors
    }
  }, [seriesProfiles, activeProfileId]);

  const restoreProjectBinaryFromIDB = useCallback(
    async (projectId: string, expectedMediaName?: string | null) => {
      const seq = ++binaryLoadSeqRef.current;
      const [restoredFile, restoredChunks, restoredRecapFile] = await Promise.all([
        loadMediaFileFromIDB(projectId),
        loadAudioChunksFromIDB(projectId),
        loadRenderedRecapFileFromIDB(expectedMediaName, projectId),
      ]);
      if (seq !== binaryLoadSeqRef.current) return;

      const mediaMatchesProject =
        !expectedMediaName || (restoredFile && restoredFile.name === expectedMediaName);

      if (restoredFile && mediaMatchesProject) {
        setSelectedFile(restoredFile);
        const stripped = restoredFile.name.replace(/\.[^/.]+$/, '');
        setBaseFileName((prev) =>
          prev === 'subtitles' ||
          prev === 'myanmar_subtitles' ||
          prev === 'myanmar_slang_subtitles'
            ? stripped || 'subtitles'
            : prev
        );
      } else {
        setSelectedFile((prevFile) =>
          prevFile && expectedMediaName && prevFile.name === expectedMediaName
            ? prevFile
            : null
        );
      }

      if (restoredRecapFile && mediaMatchesProject) {
        setRenderedRecapFile(restoredRecapFile);
      } else {
        setRenderedRecapFile(null);
      }

      if (restoredChunks && restoredChunks.length > 0 && mediaMatchesProject) {
        setCachedAudioChunks(restoredChunks);
        setSegments((currentSegs) => {
          if (currentSegs.length === 0) {
            setCheckpoint((prev) => ({
              ...prev,
              totalAudioChunks: restoredChunks.length,
              completedWhisperChunks: 0,
              stage1Completed: true,
              stage2Completed: false,
              stage3Completed: false,
            }));
            setProgress({
              stage: 'stage2_whisper',
              stageNumber: 2,
              percent: 25,
              currentTask:
                'နမူနာ စာကြောင်း ၅ ကြောင်းကို ဖယ်ရှားပြီးပါပြီ — အသံအပိုင်းများ သိမ်းဆည်းထားဆဲဖြစ်သဖြင့် "ရပ်သွားသည့်နေရာမှ ပြန်ဆက်ရန်" ကိုနှိပ်၍ စာသားပြန်ထုတ်ပြီး ဘာသာပြန်နိုင်ပါသည်။',
            });
          }
          return currentSegs;
        });
      } else {
        setCachedAudioChunks([]);
      }
    },
    []
  );

  // Hydrate Multi-Project list + project-scoped workspace from IndexedDB on mount,
  // migrating any legacy localStorage workspace safely without data loss.
  useEffect(() => {
    let mounted = true;
    async function hydrateProjectsFromIDB() {
      const [existing, idbWorkspace] = await Promise.all([
        listProjects(),
        loadWorkspaceFromIDB(activeProjectId),
      ]);
      if (!mounted) return;

      let resolvedExpectedMedia = initialPersisted?.checkpoint?.mediaFileName || null;

      if (!idbWorkspace) {
        // Zero-data-loss one-time migration from legacy localStorage workspace -> IndexedDB
        const legacyBackup = !initialPersisted ? loadTranscriptBackupFromLocalStorage() : null;
        if (initialPersisted) {
          await saveWorkspaceToIDB(activeProjectId, initialPersisted);
          clearWorkspaceFromLocalStorage();
        } else if (legacyBackup && legacyBackup.segments.length > 0) {
          const migrated: PersistedWorkspaceState = {
            baseFileName: legacyBackup.baseFileName,
            segments: legacyBackup.segments,
            progress,
            logs,
            checkpoint: {
              ...DEFAULT_CHECKPOINT,
              stage1Completed: true,
              stage2Completed: true,
              lastUpdatedAt: new Date().toISOString(),
            },
          };
          setBaseFileName(migrated.baseFileName);
          setSegments(migrated.segments);
          setCheckpoint(migrated.checkpoint);
          await saveWorkspaceToIDB(activeProjectId, migrated);
          clearWorkspaceFromLocalStorage();
        } else {
          // Fall back to SavedProject snapshot in `projects` store if present
          const projSnap = await loadProjectSnapshot(activeProjectId);
          if (!mounted) return;
          if (projSnap && (projSnap.segments.length > 0 || projSnap.checkpoint?.mediaFileName)) {
            setBaseFileName(projSnap.baseFileName || 'subtitles');
            setSegments(projSnap.segments);
            setRecapSyncedSegments(projSnap.recapSyncedSegments || []);
            setRecapRemappedOriginalSegments(projSnap.recapRemappedOriginalSegments || []);
            setRecapBurnedInSubtitles(Boolean(projSnap.recapBurnedInSubtitles));
            setMasterAnalysisCache(projSnap.masterAnalysisCache ?? null);
            setPromoKit(projSnap.promoKit ?? null);
            setSourceMetadata(projSnap.sourceMetadata);
            setMasterPromoLock(projSnap.masterPromoLock);
            setCheckpoint(projSnap.checkpoint);
            resolvedExpectedMedia =
              projSnap.mediaFileName || projSnap.checkpoint?.mediaFileName || null;
          }
        }
      } else {
        setBaseFileName(idbWorkspace.baseFileName || 'subtitles');
        setSegments(idbWorkspace.segments || []);
        setRecapSyncedSegments(idbWorkspace.recapSyncedSegments || []);
        setRecapRemappedOriginalSegments(idbWorkspace.recapRemappedOriginalSegments || []);
        setRecapBurnedInSubtitles(Boolean(idbWorkspace.recapBurnedInSubtitles));
        setMasterAnalysisCache(idbWorkspace.masterAnalysisCache ?? null);
        setPromoKit(idbWorkspace.promoKit ?? null);
        setSourceMetadata(idbWorkspace.sourceMetadata);
        setMasterPromoLock(idbWorkspace.masterPromoLock);
        setCheckpoint(idbWorkspace.checkpoint || DEFAULT_CHECKPOINT);
        setProgress(normalizeRestoredProgress(idbWorkspace.progress));
        if (Array.isArray(idbWorkspace.logs) && idbWorkspace.logs.length > 0) {
          setLogs(idbWorkspace.logs);
        }
        resolvedExpectedMedia = idbWorkspace.checkpoint?.mediaFileName || null;
        if (initialPersisted) {
          clearWorkspaceFromLocalStorage();
        }
      }

      if (!mounted) return;
      purgeLegacyTranscriptBackupFromLocalStorage();

      if (!mounted) return;
      const activeExists = existing.some((p) => p.id === activeProjectId);
      if (existing.length === 0 || !activeExists) {
        const initialSnapshot = buildCurrentProjectSnapshot({ updatedAt: Date.now() });
        await saveProjectSnapshot(initialSnapshot);
        const refreshed = await listProjects();
        if (!mounted) return;
        setSavedProjects(refreshed);
      } else {
        setSavedProjects(existing);
      }

      skipNextAutoSaveRef.current = true;
      setHasHydratedProjects(true);
      void restoreProjectBinaryFromIDB(activeProjectId, resolvedExpectedMedia);
    }
    void hydrateProjectsFromIDB();
    return () => {
      mounted = false;
    };
    // Run once on initial mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Debounced auto-save of the active project snapshot to IndexedDB `projects` store
  useEffect(() => {
    if (!hasHydratedProjects) return;
    if (skipNextAutoSaveRef.current) {
      skipNextAutoSaveRef.current = false;
      setAutoSaveStatus('saved');
      return;
    }

    setAutoSaveStatus('saving');
    const pid = activeProjectId;
    const timer = window.setTimeout(() => {
      if (activeProjectIdRef.current !== pid) {
        return;
      }
      const snapshot = buildCurrentProjectSnapshot({ updatedAt: Date.now() });
      void saveProjectSnapshot(snapshot).then(async () => {
        if (activeProjectIdRef.current !== pid) {
          return;
        }
        const list = await listProjects();
        setSavedProjects(list);
        setAutoSaveStatus('saved');
      });
    }, 650);
    projectSnapshotAutoSaveTimerRef.current = timer;

    return () => {
      window.clearTimeout(timer);
      if (projectSnapshotAutoSaveTimerRef.current === timer) {
        projectSnapshotAutoSaveTimerRef.current = null;
      }
    };
  }, [hasHydratedProjects, buildCurrentProjectSnapshot, activeProjectId]);

  // Strict runtime guard: if any legacy demo/sample segment ever enters `segments`, strip it immediately
  useEffect(() => {
    if (isSampleSubtitles(segments)) {
      const cleaned = filterOutDemoSegments(segments);
      setSegments(cleaned);
    }
  }, [segments]);

  // Debounced async persistence of heavy workspace state to IndexedDB `workspace_store` (650ms)
  useEffect(() => {
    if (!hasHydratedProjects) return;
    const pid = activeProjectId;
    const timer = window.setTimeout(() => {
      if (activeProjectIdRef.current !== pid) {
        return;
      }
      void saveWorkspaceToIDB(pid, {
        baseFileName,
        segments: filterOutDemoSegments(segments),
        recapSyncedSegments: filterOutDemoSegments(recapSyncedSegments),
        recapRemappedOriginalSegments: filterOutDemoSegments(recapRemappedOriginalSegments),
        recapBurnedInSubtitles,
        masterAnalysisCache: masterAnalysisCache ?? undefined,
        promoKit: promoKit ?? undefined,
        sourceMetadata,
        masterPromoLock,
        progress,
        logs,
        checkpoint,
      });
    }, 650);
    workspaceAutoSaveTimerRef.current = timer;

    return () => {
      window.clearTimeout(timer);
      if (workspaceAutoSaveTimerRef.current === timer) {
        workspaceAutoSaveTimerRef.current = null;
      }
    };
  }, [
    hasHydratedProjects,
    activeProjectId,
    baseFileName,
    segments,
    recapSyncedSegments,
    recapRemappedOriginalSegments,
    recapBurnedInSubtitles,
    masterAnalysisCache,
    promoKit,
    sourceMetadata,
    masterPromoLock,
    progress,
    logs,
    checkpoint,
  ]);

  // Sync lightweight settings to localStorage safely
  useEffect(() => {
    persistAppSettingsToLocalStorage(settings);
  }, [settings]);

  // Series Profile & Glossary Handlers
  const handleSelectProfile = (profileId: string) => {
    setActiveProfileId(profileId);
    const found = seriesProfiles.find((p) => p.id === profileId);
    if (found) {
      appendLog(
        'Glossary',
        `Switched active Series Profile to "${found.name}" (${found.entries.length} terms).`,
        'info'
      );
    }
  };

  const handleCreateProfile = (name: string) => {
    const newProfile: SeriesProfile = {
      id: `profile-${Date.now()}`,
      name,
      entries: [],
      updatedAt: new Date().toISOString(),
    };
    setSeriesProfiles((prev) => [...prev, newProfile]);
    setActiveProfileId(newProfile.id);
    appendLog('Glossary', `Created new Series Profile "${name}".`, 'success');
  };

  const handleRenameProfile = (profileId: string, newName: string) => {
    setSeriesProfiles((prev) =>
      prev.map((p) =>
        p.id === profileId ? { ...p, name: newName, updatedAt: new Date().toISOString() } : p
      )
    );
    appendLog('Glossary', `Renamed Series Profile to "${newName}".`, 'info');
  };

  const handleDeleteProfile = (profileId: string) => {
    setSeriesProfiles((prev) => {
      const remaining = prev.filter((p) => p.id !== profileId);
      if (remaining.length > 0 && activeProfileId === profileId) {
        setActiveProfileId(remaining[0].id);
      }
      return remaining;
    });
    appendLog('Glossary', 'Deleted Series Profile.', 'warn');
  };

  const handleUpdateGlossaryEntries = (entries: GlossaryEntry[]) => {
    if (!activeProfile) return;
    setSeriesProfiles((prev) =>
      prev.map((p) =>
        p.id === activeProfile.id
          ? { ...p, entries, updatedAt: new Date().toISOString() }
          : p
      )
    );
  };

  const handleImportProfileJson = (
    importedEntries: GlossaryEntry[],
    importedName?: string
  ) => {
    if (importedName && !seriesProfiles.some((p) => p.name === importedName)) {
      const newProf: SeriesProfile = {
        id: `profile-${Date.now()}`,
        name: importedName,
        entries: importedEntries,
        updatedAt: new Date().toISOString(),
      };
      setSeriesProfiles((prev) => [...prev, newProf]);
      setActiveProfileId(newProf.id);
      appendLog(
        'Glossary',
        `Imported Series Profile "${importedName}" with ${importedEntries.length} glossary rules.`,
        'success'
      );
    } else {
      handleUpdateGlossaryEntries([...activeGlossaryEntries, ...importedEntries]);
      appendLog(
        'Glossary',
        `Imported ${importedEntries.length} glossary rule(s) into "${activeProfile?.name}".`,
        'success'
      );
    }
  };

  const handleAutoExtractGlossary = async () => {
    if (segments.length === 0) return;
    setIsExtractingGlossary(true);
    try {
      const extracted = await extractGlossaryFromTranscript(
        segments,
        settings.genre,
        (msg, lvl) => appendLog('Glossary AI', msg, lvl)
      );

      const candidateEntries: GlossaryEntry[] = extracted
        .filter((item) => item.originalTerm.trim())
        .map((item) => ({
          id: `auto-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          originalTerm: item.originalTerm.trim(),
          myanmarTranslation: item.myanmarTranslation.trim(),
          pronounNote: item.pronounNote.trim(),
        }));

      const { mergedEntries, removedCount } = mergeDuplicateGlossaryEntries([
        ...activeGlossaryEntries,
        ...candidateEntries,
      ]);

      handleUpdateGlossaryEntries(mergedEntries);
      appendLog(
        'Glossary AI',
        `Extracted ${candidateEntries.length} character/term rule(s) into "${activeProfile?.name}"${
          removedCount > 0 ? ` (auto-merged ${removedCount} duplicate term(s) & pronoun notes)` : ''
        }. Review them before running Stage 3.`,
        'success'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      appendLog('Glossary AI', `Failed to auto-extract glossary terms: ${msg}`, 'error');
    } finally {
      setIsExtractingGlossary(false);
    }
  };

  /**
   * Zero-Click Pre-Translation Glossary Automation:
   * Automatically extracts character names, titles, and pronoun relationships from `targetSegments`
   * before Stage 3 begins, switches out of 'profile-none' to 'profile-default' if needed,
   * merges terms into the active Series Profile, and returns the merged GlossaryEntry[] immediately.
   */
  const handleAutoExtractAndMergeGlossaryForSegments = useCallback(
    async (targetSegments: SubtitleSegment[]): Promise<GlossaryEntry[]> => {
      if (!Array.isArray(targetSegments) || targetSegments.length < 4) {
        return activeGlossaryEntries;
      }
      setIsExtractingGlossary(true);
      try {
        const extracted = await extractGlossaryFromTranscript(
          targetSegments,
          settings.genre,
          (msg, lvl) => appendLog('Auto-Glossary AI', msg, lvl)
        );

        const candidateEntries: GlossaryEntry[] = extracted
          .filter((item) => item.originalTerm && item.originalTerm.trim())
          .map((item) => ({
            id: `auto-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            originalTerm: item.originalTerm.trim(),
            myanmarTranslation: (item.myanmarTranslation || '').trim(),
            pronounNote: (item.pronounNote || '').trim(),
          }));

        if (candidateEntries.length === 0) {
          return activeGlossaryEntries;
        }

        // If user was on 'profile-none', automatically switch to 'profile-default' (or first real profile)
        const targetProf =
          activeProfile && activeProfile.id !== 'profile-none'
            ? activeProfile
            : seriesProfiles.find((p) => p.id === 'profile-default') ||
              seriesProfiles.find((p) => p.id !== 'profile-none') ||
              activeProfile;

        const baseEntries = targetProf?.entries || activeGlossaryEntries;
        const { mergedEntries, removedCount } = mergeDuplicateGlossaryEntries([
          ...baseEntries,
          ...candidateEntries,
        ]);

        if (targetProf) {
          if (targetProf.id !== activeProfileId) {
            setActiveProfileId(targetProf.id);
          }
          setSeriesProfiles((prev) =>
            prev.map((p) =>
              p.id === targetProf.id
                ? { ...p, entries: mergedEntries, updatedAt: new Date().toISOString() }
                : p
            )
          );
        }

        appendLog(
          'Auto-Glossary AI',
          `[Auto-Glossary] ဇာတ်ကောင်အမည်နှင့် နာမ်စား ${candidateEntries.length} ခုကို "${targetProf?.name || 'Series Glossary'}" သို့ အလိုအလျောက် စစ်ထုတ်ပေါင်းထည့်ပြီးပါပြီ (စုစုပေါင်း ${mergedEntries.length} ခု${
            removedCount > 0 ? ` · ထပ်နေသော ${removedCount} ခု ပေါင်းစပ်ပြီး` : ''
          })။`,
          'success'
        );
        return mergedEntries;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendLog(
          'Auto-Glossary AI',
          `[Auto-Glossary] Skipped pre-pass glossary extraction (${msg}) — continuing with existing glossary.`,
          'warn'
        );
        return activeGlossaryEntries;
      } finally {
        setIsExtractingGlossary(false);
      }
    },
    [
      activeGlossaryEntries,
      activeProfile,
      activeProfileId,
      appendLog,
      seriesProfiles,
      settings.genre,
    ]
  );

  /**
   * Saves a completed episode in the Multi-Episode Batch Queue into IndexedDB `projects`
   * and updates the active project identity so every batch episode is stored in ProjectSwitcher.
   */
  const handleSaveBatchEpisodeSnapshot = useCallback(
    async (params: {
      episodeName: string;
      mediaFileName?: string;
      baseFileName: string;
      segments: SubtitleSegment[];
      checkpoint: PipelineCheckpoint;
      createNewId?: boolean;
    }): Promise<void> => {
      const targetId = params.createNewId ? generateProjectId() : activeProjectId;
      const cleanName = params.episodeName.trim() || params.baseFileName || 'Episode';
      setActiveProjectId(targetId);
      setActiveProjectName(cleanName);

      const snapshot = buildCurrentProjectSnapshot({
        id: targetId,
        name: cleanName,
        mediaFileName: params.mediaFileName,
        baseFileName: params.baseFileName,
        segments: params.segments,
        checkpoint: params.checkpoint,
        updatedAt: Date.now(),
      });
      await saveProjectSnapshot(snapshot);
      const refreshed = await listProjects();
      setSavedProjects(refreshed);
      setAutoSaveStatus('saved');
    },
    [activeProjectId, buildCurrentProjectSnapshot]
  );

  const handleSaveSettings = (newSettings: AppSettings) => {
    const mergedGroqPool = Array.from(
      new Set([
        ...(newSettings.groqApiKey?.trim() ? [newSettings.groqApiKey.trim()] : []),
        ...(newSettings.groqApiKeyPool || []),
      ])
    ).filter(Boolean);
    const mergedGeminiPool = Array.from(
      new Set([
        ...(newSettings.geminiApiKey?.trim() ? [newSettings.geminiApiKey.trim()] : []),
        ...(newSettings.geminiApiKeyPool || []),
      ])
    ).filter(Boolean);
    const normalizedSttEngine: SttEngineMode =
      newSettings.sttEngine === 'groq_only'
        ? 'groq_only'
        : newSettings.sttEngine === 'balanced'
        ? 'balanced'
        : 'gemini_primary';

    const normalizedRoutingMode: ProviderRoutingMode =
      newSettings.providerRoutingMode === 'gemini_first' ||
      newSettings.providerRoutingMode === 'groq_openrouter_first'
        ? newSettings.providerRoutingMode
        : 'smart_balanced';

    const SLANG_GENRE_VALUE: TranslationGenre =
      'Myanmar Slang / Street & Youth (မြန်မာဗန်းစကား)';
    const syncedSlangMode =
      newSettings.slangMode || newSettings.genre === SLANG_GENRE_VALUE;
    const syncedGenre: TranslationGenre = syncedSlangMode
      ? SLANG_GENRE_VALUE
      : newSettings.genre === SLANG_GENRE_VALUE
      ? 'Movie / Drama (Natural Spoken)'
      : newSettings.genre;

    const normalized: AppSettings = {
      ...newSettings,
      genre: syncedGenre,
      slangMode: syncedSlangMode,
      groqApiKey: (newSettings.groqApiKey || '').trim(),
      groqApiKeyPool: mergedGroqPool,
      geminiApiKey: (newSettings.geminiApiKey || '').trim(),
      geminiApiKeyPool: mergedGeminiPool,
      githubApiKey: '',
      githubApiKeyPool: [],
      providerRoutingMode: normalizedRoutingMode,
      chunkCooldownSeconds: Math.max(
        0,
        Math.min(60, Math.round(newSettings.chunkCooldownSeconds ?? 2))
      ),
      geminiBatchSize: Math.max(
        10,
        Math.min(80, Math.round(newSettings.geminiBatchSize ?? 70))
      ),
      groqChunkMinutes: Math.max(
        1,
        Math.min(15, Math.round(newSettings.groqChunkMinutes ?? 5))
      ),
      sttEngine: normalizedSttEngine,
      enableVisionOcr: Boolean(newSettings.enableVisionOcr),
      subtitleLeadInMs: Math.max(
        0,
        Math.min(300, Math.round(newSettings.subtitleLeadInMs ?? 50))
      ),
      subtitleLingerMs: Math.max(
        100,
        Math.min(1200, Math.round(newSettings.subtitleLingerMs ?? 450))
      ),
    };

    setSettings(normalized);
    persistAppSettingsToLocalStorage(normalized);
    appendLog('Settings', 'Saved personal API keys and localization profile.', 'success');
  };

  const handleClearKeys = () => {
    try {
      localStorage.removeItem(STORAGE_KEYS.GROQ_KEY);
      localStorage.removeItem(STORAGE_KEYS.GROQ_KEY_POOL);
      localStorage.removeItem(STORAGE_KEYS.GEMINI_KEY);
      localStorage.removeItem(STORAGE_KEYS.GEMINI_KEY_POOL);
      localStorage.removeItem('github_models_api_key');
      localStorage.removeItem('github_models_api_key_pool_v1');
    } catch {
      // ignore storage errors
    }
    setSettings((prev) => ({
      ...prev,
      groqApiKey: '',
      groqApiKeyPool: [],
      geminiApiKey: '',
      geminiApiKeyPool: [],
      githubApiKey: '',
      githubApiKeyPool: [],
    }));
    clearKeyHealth();
    resetAllRouterCooldowns(true);
    appendLog('Settings', 'Cleared saved personal Gemini and Groq API keys.', 'warn');
  };

  const handleChangeSrtStylingConfig = (next: SrtStylingConfig) => {
    setSrtStylingConfig(next);
    saveSrtStylingConfig(next);
  };

  const handleChangePlatformLayout = (mode: PlatformLayoutMode) => {
    setPlatformLayout(mode);
    try {
      localStorage.setItem(STORAGE_KEYS.PLATFORM_LAYOUT, mode);
    } catch {
      // ignore storage errors
    }
  };

  const handleRecordTimingOffset = useCallback((deltaSeconds: number) => {
    setTimingOffsetSeconds((prev) => Number((prev + deltaSeconds).toFixed(3)));
  }, []);

  const handleResetRecapOutputs = useCallback(async () => {
    setRenderedRecapFile(null);
    setRecapSyncedSegments([]);
    setRecapRemappedOriginalSegments([]);
    setRecapBurnedInSubtitles(false);
    setPreviewSourceMode('original');
    await clearRenderedRecapFileFromIDB(activeProjectId);
  }, [activeProjectId]);

  const handleUpdateMasterCache = useCallback(
    (patch: Partial<MasterAnalysisCache>, explicitFile?: File | null) => {
      setMasterAnalysisCache((prev) => {
        const targetFile = explicitFile ?? selectedFile;
        const nextFingerprint =
          patch.videoFingerprint ||
          (targetFile ? getVideoFingerprint(targetFile) : prev?.videoFingerprint || '');
        if (!nextFingerprint) return prev;

        const isSameVideo = prev && prev.videoFingerprint === nextFingerprint;
        const base: MasterAnalysisCache = isSameVideo
          ? prev
          : {
              videoFingerprint: nextFingerprint,
              videoName:
                patch.videoName ||
                targetFile?.name ||
                checkpoint.mediaFileName ||
                'video',
              durationSec: patch.durationSec ?? 0,
              updatedAt: Date.now(),
            };

        return {
          ...base,
          ...patch,
          videoFingerprint: nextFingerprint,
          videoName: patch.videoName || base.videoName,
          durationSec:
            typeof patch.durationSec === 'number' && patch.durationSec > 0
              ? patch.durationSec
              : base.durationSec,
          updatedAt: Date.now(),
        };
      });
    },
    [selectedFile, checkpoint.mediaFileName]
  );

  const handleSaveRenderedRecapOutput = useCallback(
    async (
      recapFile: File,
      syncedSubtitleSegments: SubtitleSegment[],
      meta?: {
        remappedOriginalSegments?: SubtitleSegment[];
        burnedInSubtitles?: boolean;
      }
    ) => {
      setRenderedRecapFile(recapFile);
      setRecapSyncedSegments(syncedSubtitleSegments);
      if (meta && Array.isArray(meta.remappedOriginalSegments)) {
        setRecapRemappedOriginalSegments(meta.remappedOriginalSegments);
      }
      if (meta && typeof meta.burnedInSubtitles === 'boolean') {
        setRecapBurnedInSubtitles(meta.burnedInSubtitles);
      }
      setPreviewSourceMode('recap');
      const sourceName = selectedFile?.name || checkpoint.mediaFileName || null;
      await saveRenderedRecapFileToIDB(recapFile, sourceName, activeProjectId);
    },
    [activeProjectId, selectedFile?.name, checkpoint.mediaFileName]
  );

  const handleClearSavedSession = async () => {
    clearWorkspaceFromLocalStorage();
    await clearProjectMediaAndChunksFromIDB(activeProjectId);
    await clearRenderedRecapFileFromIDB(activeProjectId);
    setSelectedFile(null);
    setRenderedRecapFile(null);
    setRecapSyncedSegments([]);
    setRecapRemappedOriginalSegments([]);
    setRecapBurnedInSubtitles(false);
    setMasterAnalysisCache(null);
    setPromoKit(null);
    setPreviewSourceMode('original');
    setCachedAudioChunks([]);
    setBaseFileName('subtitles');
    setSegments([]);
    setTimingOffsetSeconds(0);
    setCheckpoint({ ...DEFAULT_CHECKPOINT, lastUpdatedAt: new Date().toISOString() });
    setProgress({
      stage: 'idle',
      stageNumber: 0,
      percent: 0,
      currentTask:
        settings.uiLanguage === 'my'
          ? 'သိမ်းဆည်းထားသော မှတ်တမ်းများကို ရှင်းလင်းပြီး အသစ်ပြန်စထားပါသည်။'
          : 'Cleared saved checkpoint session and reset workspace.',
    });
    appendLog('Workspace', 'Cleared saved browser session and emptied subtitle workspace.', 'info');
  };

  // ============================================================================
  // Multi-Project / Episode Workspace & `.mmproj` Portability Handlers
  // ============================================================================

  const applyLoadedProjectToWorkspace = useCallback(
    (
      target: SavedProject,
      resolvedGlossaryId?: string,
      workspaceState?: PersistedWorkspaceState | null
    ) => {
      cancelPendingAutoSaveTimers();
      skipNextAutoSaveRef.current = true;
      setSelectedFile(null);
      setRenderedRecapFile(null);
      setCachedAudioChunks([]);
      setActiveProjectId(target.id);
      setActiveProjectName(target.name);
      setBaseFileName(target.baseFileName || 'subtitles');
      setSegments(target.segments);
      setRecapSyncedSegments(target.recapSyncedSegments || []);
      setRecapRemappedOriginalSegments(target.recapRemappedOriginalSegments || []);
      setRecapBurnedInSubtitles(Boolean(target.recapBurnedInSubtitles));
      setMasterAnalysisCache(target.masterAnalysisCache ?? null);
      setPromoKit(workspaceState?.promoKit ?? target.promoKit ?? null);
      setSourceMetadata(workspaceState?.sourceMetadata ?? target.sourceMetadata);
      setMasterPromoLock(workspaceState?.masterPromoLock ?? target.masterPromoLock);
      setPreviewSourceMode('original');
      setCheckpoint(target.checkpoint);
      setTimingOffsetSeconds(target.timingOffsetSeconds || 0);

      // Restore this project's isolated media, audio chunks, and rendered recap from IndexedDB
      void restoreProjectBinaryFromIDB(target.id, target.mediaFileName || null);

      const nextBlur = { ...DEFAULT_OVERLAY_STYLE, ...(target.blurBand || {}) };
      setOverlayStyle(nextBlur);

      const nextStyling = { ...DEFAULT_SRT_STYLING_CONFIG, ...(target.stylingRules || {}) };
      setSrtStylingConfig(nextStyling);
      saveSrtStylingConfig(nextStyling);

      const targetGlossaryId = resolvedGlossaryId || target.activeGlossaryId;
      if (targetGlossaryId && seriesProfiles.some((p) => p.id === targetGlossaryId)) {
        setActiveProfileId(targetGlossaryId);
      }

      setSettings((prev) => ({
        ...prev,
        genre: target.targetGenre || prev.genre,
        targetLanguage: target.targetLanguage || prev.targetLanguage,
        slangMode: typeof target.slangMode === 'boolean' ? target.slangMode : prev.slangMode,
      }));

      if (workspaceState?.logs && workspaceState.logs.length > 0) {
        setLogs(workspaceState.logs);
      }

      setProgress(
        workspaceState?.progress
          ? normalizeRestoredProgress(workspaceState.progress)
          : target.segments.length > 0
          ? {
              stage: 'stage4_ready',
              stageNumber: 4,
              percent: 100,
              currentTask:
                settings.uiLanguage === 'my'
                  ? `Project "${target.name}" (${target.segments.length} ကြောင်း) ဖွင့်ပြီးပါပြီ။`
                  : `Loaded project "${target.name}" (${target.segments.length} subtitle lines).`,
            }
          : {
              stage: 'idle',
              stageNumber: 0,
              percent: 0,
              currentTask:
                settings.uiLanguage === 'my'
                  ? `Project "${target.name}" အသင့်ရှိနေပါသည် — ဗီဒီယိုဖိုင် သို့မဟုတ် SRT တင်သွင်းနိုင်ပါသည်။`
                  : `Project "${target.name}" is ready — select a media file or import SRT.`,
            }
      );
      setAutoSaveStatus('saved');
    },
    [cancelPendingAutoSaveTimers, restoreProjectBinaryFromIDB, seriesProfiles, settings.uiLanguage]
  );

  const flushCurrentWorkspaceToIDB = useCallback(async () => {
    const currentSnapshot = buildCurrentProjectSnapshot({ updatedAt: Date.now() });
    await Promise.all([
      saveProjectSnapshot(currentSnapshot),
      saveWorkspaceToIDB(activeProjectId, {
        baseFileName,
        segments: filterOutDemoSegments(segments),
        recapSyncedSegments: filterOutDemoSegments(recapSyncedSegments),
        recapRemappedOriginalSegments: filterOutDemoSegments(recapRemappedOriginalSegments),
        recapBurnedInSubtitles,
        masterAnalysisCache: masterAnalysisCache ?? undefined,
        promoKit: promoKit ?? undefined,
        progress,
        logs,
        checkpoint,
      }),
    ]);
  }, [
    activeProjectId,
    baseFileName,
    buildCurrentProjectSnapshot,
    checkpoint,
    logs,
    masterAnalysisCache,
    promoKit,
    progress,
    recapBurnedInSubtitles,
    recapRemappedOriginalSegments,
    recapSyncedSegments,
    segments,
  ]);

  const handleCreateNewProject = async (
    rawName: string,
    keepSeriesPresets = true
  ): Promise<SavedProject> => {
    // 1. Flush-save the current active project (snapshot + workspace) before creating a fresh one;
    // NEVER wipe other projects' media/chunks in IndexedDB!
    await flushCurrentWorkspaceToIDB();
    cancelPendingAutoSaveTimers();

    const defaultNextNum = String(savedProjects.length + 1).padStart(2, '0');
    const finalName = rawName.trim() || `Episode ${defaultNextNum}`;

    const nextBlur = keepSeriesPresets ? { ...overlayStyle } : { ...DEFAULT_OVERLAY_STYLE };
    const nextStyling = keepSeriesPresets
      ? { ...srtStylingConfig }
      : { ...DEFAULT_SRT_STYLING_CONFIG };
    const nextGlossaryId = keepSeriesPresets
      ? activeProfileId
      : seriesProfiles.find((p) => p.id === 'profile-none')?.id ||
        seriesProfiles[0]?.id ||
        'profile-none';

    const freshProject = createNewProject(finalName, {
      segments: [],
      checkpoint: { ...DEFAULT_CHECKPOINT, lastUpdatedAt: new Date().toISOString() },
      activeGlossaryId: nextGlossaryId,
      blurBand: nextBlur,
      stylingRules: nextStyling,
      sourceLang: 'other',
      targetGenre: settings.genre,
      targetLanguage: settings.targetLanguage,
      slangMode: settings.slangMode,
      timingOffsetSeconds: 0,
    });

    const freshWorkspace: PersistedWorkspaceState = {
      baseFileName: freshProject.baseFileName,
      segments: [],
      promoKit: undefined,
      progress: {
        stage: 'idle',
        stageNumber: 0,
        percent: 0,
        currentTask:
          settings.uiLanguage === 'my'
            ? `Project "${freshProject.name}" အသင့်ရှိနေပါသည် — ဗီဒီယိုဖိုင် သို့မဟုတ် SRT တင်သွင်းနိုင်ပါသည်။`
            : `Project "${freshProject.name}" is ready — select a media file or import SRT.`,
      },
      logs: [],
      checkpoint: freshProject.checkpoint,
    };

    await Promise.all([
      saveProjectSnapshot(freshProject),
      saveWorkspaceToIDB(freshProject.id, freshWorkspace),
    ]);

    applyLoadedProjectToWorkspace(freshProject, nextGlossaryId, freshWorkspace);
    const updatedList = await listProjects();
    setSavedProjects(updatedList);

    appendLog(
      'Projects',
      `Created new episode project "${freshProject.name}"${
        keepSeriesPresets ? ' (kept Glossary, Blur & Styling presets)' : ' (fresh defaults)'
      }.`,
      'success'
    );
    return freshProject;
  };

  const handleSwitchProject = async (projectId: string): Promise<boolean> => {
    if (projectId === activeProjectId) return true;
    // Flush-save current project & workspace first so no edits are ever lost
    await flushCurrentWorkspaceToIDB();
    cancelPendingAutoSaveTimers();

    const [target, targetWorkspace] = await Promise.all([
      loadProjectSnapshot(projectId),
      loadWorkspaceFromIDB(projectId),
    ]);
    if (!target) return false;

    applyLoadedProjectToWorkspace(target, undefined, targetWorkspace);
    const updatedList = await listProjects();
    setSavedProjects(updatedList);
    appendLog(
      'Projects',
      `Switched active workspace to "${target.name}" (${target.segmentCount} lines).`,
      'info'
    );
    return true;
  };

  const handleRenameActiveProject = async (newName: string): Promise<void> => {
    const clean = newName.trim();
    if (!clean) return;
    setActiveProjectName(clean);
    const snapshot = buildCurrentProjectSnapshot({ name: clean, updatedAt: Date.now() });
    await saveProjectSnapshot(snapshot);
    const updatedList = await listProjects();
    setSavedProjects(updatedList);
    setAutoSaveStatus('saved');
    appendLog('Projects', `Renamed active project to "${clean}".`, 'info');
  };

  const handleDeleteSavedProject = async (projectId: string): Promise<void> => {
    const targetMeta = savedProjects.find((p) => p.id === projectId);
    await deleteProject(projectId);
    try {
      localStorage.removeItem(`mm_sub_recap_studio_v2_${projectId}`);
    } catch {
      // ignore storage cleanup errors
    }
    const remaining = await listProjects();
    setSavedProjects(remaining);

    if (projectId === activeProjectId) {
      if (remaining.length > 0) {
        const nextProject = await loadProjectSnapshot(remaining[0].id);
        if (nextProject) {
          applyLoadedProjectToWorkspace(nextProject);
        }
      } else {
        const fallback = createNewProject('Episode 01', {
          activeGlossaryId: activeProfileId,
          blurBand: overlayStyle,
          stylingRules: srtStylingConfig,
          targetGenre: settings.genre,
          targetLanguage: settings.targetLanguage,
          slangMode: settings.slangMode,
        });
        await saveProjectSnapshot(fallback);
        applyLoadedProjectToWorkspace(fallback);
        setSavedProjects(await listProjects());
      }
    }

    appendLog(
      'Projects',
      `Deleted saved project "${targetMeta?.name || projectId}" from IndexedDB.`,
      'warn'
    );
  };

  const handleExportMmproj = async (): Promise<{ filename: string }> => {
    const snapshot = buildCurrentProjectSnapshot({ updatedAt: Date.now() });
    await saveProjectSnapshot(snapshot);
    const filename = downloadMmprojFile(snapshot, activeProfile);
    appendLog(
      'Portability',
      `Exported portable project file "${filename}" (${snapshot.segmentCount} lines${
        activeProfile ? ` · Glossary: ${activeProfile.name}` : ''
      }).`,
      'success'
    );
    return { filename };
  };

  const handleImportMmproj = async (
    file: File
  ): Promise<{ ok: true; projectName: string; segmentCount: number } | { ok: false; error: string }> => {
    try {
      const rawText = await file.text();
      const { project: parsedProject, glossaryProfile } = parseMmprojFile(rawText);

      // Flush-save current workspace before loading the imported project
      await flushCurrentWorkspaceToIDB();
      cancelPendingAutoSaveTimers();

      let resolvedGlossaryId = parsedProject.activeGlossaryId;
      if (glossaryProfile) {
        const existingMatch = seriesProfiles.find(
          (p) =>
            p.id === glossaryProfile.id ||
            p.name.trim().toLowerCase() === glossaryProfile.name.trim().toLowerCase()
        );
        if (existingMatch) {
          resolvedGlossaryId = existingMatch.id;
          if (glossaryProfile.entries.length > 0) {
            const { mergedEntries } = mergeDuplicateGlossaryEntries([
              ...existingMatch.entries,
              ...glossaryProfile.entries,
            ]);
            setSeriesProfiles((prev) =>
              prev.map((p) =>
                p.id === existingMatch.id
                  ? { ...p, entries: mergedEntries, updatedAt: new Date().toISOString() }
                  : p
              )
            );
          }
        } else {
          resolvedGlossaryId = glossaryProfile.id;
          setSeriesProfiles((prev) => [...prev, glossaryProfile]);
        }
        setActiveProfileId(resolvedGlossaryId);
      }

      // Avoid overwriting an unrelated local project if an identical ID already exists
      const existingList = await listProjects();
      const idAlreadyExists = existingList.some((p) => p.id === parsedProject.id);
      const importedProject: SavedProject = {
        ...parsedProject,
        id: idAlreadyExists ? generateProjectId() : parsedProject.id,
        activeGlossaryId: resolvedGlossaryId,
        updatedAt: Date.now(),
        masterAnalysisCache:
          parsedProject.segments.length > 0 ? undefined : parsedProject.masterAnalysisCache,
      };

      await saveProjectSnapshot(importedProject);
      const importHasSegments = importedProject.segments.length > 0;
      const importFullyTranslated = Boolean(importedProject.checkpoint.stage3Completed);
      const importedWorkspace: PersistedWorkspaceState = {
        baseFileName: importedProject.baseFileName,
        segments: importedProject.segments,
        recapSyncedSegments: importedProject.recapSyncedSegments,
        recapRemappedOriginalSegments: importedProject.recapRemappedOriginalSegments,
        recapBurnedInSubtitles: importedProject.recapBurnedInSubtitles,
        recapScriptSegments: importedProject.recapScriptSegments,
        masterAnalysisCache: importHasSegments ? undefined : importedProject.masterAnalysisCache,
        promoKit: importedProject.promoKit ?? undefined,
        progress: !importHasSegments
          ? {
              stage: 'idle',
              stageNumber: 0,
              percent: 0,
              currentTask: `Imported "${importedProject.name}".`,
            }
          : importFullyTranslated
          ? {
              stage: 'stage4_ready',
              stageNumber: 4,
              percent: 100,
              currentTask: `Imported "${importedProject.name}" (${importedProject.segmentCount} lines).`,
            }
          : {
              stage: 'stage3_gemini',
              stageNumber: 3,
              percent: 0,
              currentTask:
                settings.uiLanguage === 'my'
                  ? `".mmproj" တင်ပြီးပါပြီ — ဗီဒီယိုပြန်ထည့်ပြီး ဘာသာပြန်ဆက်လုပ်နိုင်ပါသည် (${importedProject.segmentCount} စာကြောင်း)။`
                  : `Imported ".mmproj" — re-attach video if needed, then resume translation (${importedProject.segmentCount} lines).`,
            },
        logs: [],
        checkpoint: importedProject.checkpoint,
      };
      await saveWorkspaceToIDB(importedProject.id, importedWorkspace);
      applyLoadedProjectToWorkspace(importedProject, resolvedGlossaryId, importedWorkspace);
      setSavedProjects(await listProjects());

      appendLog(
        'Portability',
        `Imported "${file.name}" as project "${importedProject.name}" (${importedProject.segmentCount} lines${
          glossaryProfile ? ` · Glossary "${glossaryProfile.name}" synced` : ''
        }).`,
        'success'
      );

      return {
        ok: true,
        projectName: importedProject.name,
        segmentCount: importedProject.segmentCount,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      appendLog('Portability', `Failed to import .mmproj file: ${msg}`, 'error');
      return { ok: false, error: msg };
    }
  };

  const canGeneratePromoKit = useMemo(() => {
    const recapScript = loadRecapScriptSegmentsForProject(activeProjectId);
    return resolvePromoSourceMode(segments, recapScript) !== null;
  }, [activeProjectId, segments]);

  const resetPromoStateForNewSource = useCallback(
    async (options?: { clearSourceMetadata?: boolean }) => {
      const shouldClearMeta = Boolean(options?.clearSourceMetadata);
      setPromoKit(null);
      setMasterPromoLock(undefined);
      if (shouldClearMeta) {
        setSourceMetadata(undefined);
      }
      const snap = buildCurrentProjectSnapshot({
        promoKit: undefined,
        masterPromoLock: undefined,
        ...(shouldClearMeta ? { sourceMetadata: undefined } : {}),
        updatedAt: Date.now(),
      });
      await saveProjectSnapshot(snap);
    },
    [buildCurrentProjectSnapshot]
  );

  const applySourceMetadataFromInspect = useCallback(
    async (sourceUrl: string, inspect: UrlInspectResult) => {
      const cleanNewUrl = sourceUrl.trim();
      const prevUrl = (sourceMetadata?.sourceUrl || '').trim();
      const isDifferentSource =
        (Boolean(cleanNewUrl && prevUrl) && cleanNewUrl !== prevUrl) ||
        Boolean(cleanNewUrl && !prevUrl && (promoKit || masterPromoLock));

      if (isDifferentSource) {
        setPromoKit(null);
        setMasterPromoLock(undefined);
      }

      const nextMeta = sanitizeSourceMetadata(
        {
          sourceUrl: cleanNewUrl,
          originalTitle: inspect.originalTitle || inspect.title,
          originalDescription: inspect.originalDescription || '',
          originalThumbnailUrl: inspect.originalThumbnailUrl || inspect.thumbnail || '',
        },
        isDifferentSource ? undefined : sourceMetadata?.customCoverDataUrl
      );
      setSourceMetadata(nextMeta);
      const snap = buildCurrentProjectSnapshot({
        sourceMetadata: nextMeta,
        ...(isDifferentSource ? { promoKit: undefined, masterPromoLock: undefined } : {}),
        updatedAt: Date.now(),
      });
      await saveProjectSnapshot(snap);
    },
    [
      buildCurrentProjectSnapshot,
      masterPromoLock,
      promoKit,
      sourceMetadata?.customCoverDataUrl,
      sourceMetadata?.sourceUrl,
    ]
  );

  const updateSourceMetadata = useCallback(
    async (patch: Partial<ProjectSourceMetadata>) => {
      const nextMeta = sanitizeSourceMetadata(
        { ...sourceMetadata, ...patch },
        patch.customCoverDataUrl ?? sourceMetadata?.customCoverDataUrl
      );
      setSourceMetadata(nextMeta);
      const snap = buildCurrentProjectSnapshot({
        sourceMetadata: nextMeta,
        updatedAt: Date.now(),
      });
      await saveProjectSnapshot(snap);
    },
    [buildCurrentProjectSnapshot, sourceMetadata]
  );

  const updateMasterPromoLock = useCallback(
    async (patch: Partial<MasterPromoLock>) => {
      const nextLock = sanitizeMasterPromoLock({ ...masterPromoLock, ...patch });
      setMasterPromoLock(nextLock);
      const snap = buildCurrentProjectSnapshot({
        masterPromoLock: nextLock,
        updatedAt: Date.now(),
      });
      await saveProjectSnapshot(snap);
    },
    [buildCurrentProjectSnapshot, masterPromoLock]
  );

  const handleGeneratePromoKit = useCallback(
    async (options?: {
      preferRecap?: boolean;
      regenerate?: boolean;
      partNumber?: number;
      totalParts?: number;
    }) => {
      const recapScript = loadRecapScriptSegmentsForProject(activeProjectId);
      const sourceMode = resolvePromoSourceMode(
        segments,
        recapScript,
        options?.preferRecap
      );
      if (!sourceMode) {
        appendLog(
          'Promo Kit',
          settings.uiLanguage === 'my'
            ? 'မြန်မာဘာသာပြန် စာတန်း သို့မဟုတ် Recap စကရစ်ပ်ဖ် မရှိသေးပါ။'
            : 'No localized subtitles or recap script available yet.',
          'warn'
        );
        return;
      }

      const fromSegments = segments.reduce(
        (max, s) => Math.max(max, Number.isFinite(s.endTime) ? s.endTime : 0),
        0
      );
      const fromRecap = recapScript.reduce(
        (max, r) => Math.max(max, Number.isFinite(r.sourceEnd) ? r.sourceEnd : 0),
        0
      );
      const durationSec = Math.max(
        3,
        masterAnalysisCache?.durationSec ?? fromSegments ?? fromRecap ?? 120
      );

      if (options?.regenerate && promoKit) {
        appendLog('Promo Kit', 'Regenerating promo metadata…', 'info');
      }

      setIsGeneratingPromoKit(true);
      try {
        const result = await generatePromoKit({
          sourceMode,
          segments,
          recapScript,
          masterAnalysisCache,
          durationSec,
          seriesProfile: activeProfile,
          genreLabel: settings.genre,
          projectName: activeProjectName,
          preferRecap: options?.preferRecap,
          sourceMetadata,
          masterPromoLock,
          partNumber: options?.partNumber,
          totalParts: options?.totalParts,
          onLog: (message, level) => appendLog('Promo Kit', message, level),
        });
        setPromoKit(result);
        let nextLock = masterPromoLock;
        if (result.viralStyle?.masterTitle || result.viralStyle?.coverHeadline) {
          nextLock = sanitizeMasterPromoLock({
            masterBurmeseTitle:
              masterPromoLock?.masterBurmeseTitle ||
              result.viralStyle?.masterTitle ||
              result.hookTitles[0] ||
              '',
            coverHeadline:
              masterPromoLock?.coverHeadline ||
              result.viralStyle?.coverHeadline ||
              result.coverHeadline ||
              '',
            directTranslatedTitle:
              masterPromoLock?.directTranslatedTitle || result.directTranslation?.title,
            directTranslatedDescription:
              masterPromoLock?.directTranslatedDescription ||
              result.directTranslation?.description,
          });
          if (nextLock) {
            setMasterPromoLock(nextLock);
          }
        }
        const snap = buildCurrentProjectSnapshot({
          promoKit: result,
          masterPromoLock: nextLock,
          updatedAt: Date.now(),
        });
        await saveProjectSnapshot(snap);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendLog('Promo Kit', msg, 'error');
      } finally {
        setIsGeneratingPromoKit(false);
      }
    },
    [
      activeProfile,
      activeProjectId,
      activeProjectName,
      appendLog,
      buildCurrentProjectSnapshot,
      masterAnalysisCache,
      masterPromoLock,
      promoKit,
      segments,
      sourceMetadata,
      settings.genre,
      settings.uiLanguage,
    ]
  );

  return {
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
    setRenderedRecapFile,
    recapSyncedSegments,
    setRecapSyncedSegments,
    recapRemappedOriginalSegments,
    setRecapRemappedOriginalSegments,
    recapBurnedInSubtitles,
    setRecapBurnedInSubtitles,
    masterAnalysisCache,
    setMasterAnalysisCache,
    handleUpdateMasterCache,
    previewSourceMode,
    setPreviewSourceMode,
    handleResetRecapOutputs,
    handleSaveRenderedRecapOutput,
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
    timingOffsetSeconds,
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
    setPromoKit,
    isGeneratingPromoKit,
    canGeneratePromoKit,
    handleGeneratePromoKit,
    sourceMetadata,
    masterPromoLock,
    applySourceMetadataFromInspect,
    updateSourceMetadata,
    updateMasterPromoLock,
    resetPromoStateForNewSource,
  };
}
