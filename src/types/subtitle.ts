import type { RecapSegment } from './recap';

export type UILanguage = 'my' | 'en';

export type TargetLanguageMode = 'myanmar' | 'english' | 'bilingual';

export type TranslationGenre =
  | 'Movie / Drama (Natural Spoken)'
  | 'Myanmar Slang / Street & Youth (မြန်မာဗန်းစကား)'
  | 'Anime / Donghua'
  | 'Documentary / Formal';

export type GeminiModelOption =
  | 'gemini-4-hydrogen'
  | 'gemini-3.8-flash'
  | 'gemini-3.6-flash'
  | 'gemini-3.5-flash-lite'
  | 'gemini-3.1-flash-lite';

export type SpeakerGender = 'female' | 'male' | 'child' | 'unknown';

export type WhisperModelOption =
  | 'whisper-large-v3-turbo'
  | 'whisper-large-v3';

export type SttEngineMode = 'balanced' | 'gemini_primary' | 'groq_only';

export type ProviderRoutingMode = 'smart_balanced' | 'gemini_first' | 'groq_openrouter_first';

export interface AppSettings {
  groqApiKey: string;
  groqApiKeyPool?: string[];
  geminiApiKey?: string;
  geminiApiKeyPool?: string[];
  /** @deprecated Legacy optional field retained only for .mmproj project backup backward compatibility */
  githubApiKey?: string;
  /** @deprecated Legacy optional field retained only for .mmproj project backup backward compatibility */
  githubApiKeyPool?: string[];
  providerRoutingMode?: ProviderRoutingMode;
  genre: TranslationGenre;
  slangMode: boolean;
  targetLanguage: TargetLanguageMode;
  uiLanguage: UILanguage;
  geminiModel: GeminiModelOption;
  whisperModel: WhisperModelOption;
  sttEngine?: SttEngineMode; // 'balanced' (Groq + Gemini alternating) | 'gemini_primary' | 'groq_only'
  chunkCooldownSeconds?: number; // Cooldown delay (e.g. 10-15s) between API chunks to prevent 1-min RPM/TPM limit
  geminiBatchSize?: number; // Subtitle lines per Gemini API chunk (e.g. 15, 20, 30, 35)
  groqChunkMinutes?: number; // Audio chunk length in minutes for Stage 1/2 audio chunking (e.g. 2, 3, 5, 10, 15)
  enableVisionOcr?: boolean; // Stage 2B: Scan on-screen captions/bubbles (default false to spend 0 extra quota)
  subtitleLeadInMs?: number; // Pre-roll ms before true speech onset (default 50ms, range 0-300)
  subtitleLingerMs?: number; // Post-roll hold ms after speech offset (default 450ms, range 100-1200)
}

export interface SubtitleSegment {
  id: number;
  startTime: number; // in seconds (e.g. 12.345)
  endTime: number;   // in seconds (e.g. 15.678)
  originalText: string;
  burmeseText: string;
  perfectBurmeseText?: string;
  slangBurmeseText?: string;
  englishText?: string;
  chineseText?: string;
  source?: 'audio' | 'visual_ocr';
  speakerHint?: string;
  /** Vocal speaker gender detected directly from audio voice timbre in Stage 2A Gemini Audio STT */
  speakerGender?: SpeakerGender;
  /** Optional visual character/speaker context from Vision OCR (e.g. "female speaker", "male speaker", "cat/animal") */
  sceneSpeakerHint?: string;
  isVisualOcr?: boolean;
  /** Normalized 0-100 percentage coordinates of a floating visual caption near its original text */
  position?: { xPct: number; yPct: number; nearResolved?: boolean };
  isRetranslating?: boolean;
  error?: string;
}

export type PipelineStageId = 'idle' | 'stage1_ffmpeg' | 'stage2_whisper' | 'stage3_gemini' | 'stage4_ready' | 'error';

export interface PipelineProgress {
  stage: PipelineStageId;
  stageNumber: number; // 0 to 4
  percent: number; // 0 to 100
  currentTask: string;
  subProgressText?: string;
  errorDetail?: string;
}

export type LogLevel = 'info' | 'success' | 'warn' | 'error';

export interface LogEntry {
  id: string;
  timestamp: string;
  stage: string;
  message: string;
  level: LogLevel;
}

export interface PipelineCheckpoint {
  mediaFileName: string | null;
  mediaFileSize: number | null;
  totalAudioChunks: number;
  completedWhisperChunks: number; // number of chunks already transcribed in Stage 2
  stage1Completed: boolean;
  stage2Completed: boolean;
  /** Explicit flag indicating Stage 2B Vision OCR has already finished (even when 0 captions were found) */
  visualOcrCompleted?: boolean;
  stage3Completed: boolean;
  lastUpdatedAt: string;
}

export interface GlossaryEntry {
  id: string;
  originalTerm: string;
  myanmarTranslation: string;
  pronounNote: string;
}

export interface SeriesProfile {
  id: string;
  name: string;
  entries: GlossaryEntry[];
  updatedAt: string;
}

export type OverlayDisplayMode = 'myanmar' | 'bilingual' | 'english';
export type OverlayTextColorId = 'amber' | 'white' | 'yellow' | 'emerald' | 'cyan' | 'rose';
export type BlurBoxMode = 'auto_fit' | 'fixed_bar' | 'independent';
export type SubtitleMaskMode = 'frosted_blur' | 'solid_bar';
export type LogoCornerPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export interface OverlayStyleConfig {
  xStep: number; // legacy 0..16 (10% to 90% in 5% steps)
  yStep: number; // legacy 0..18 (5% to 95% in 5% steps)
  xPercent?: number; // 2..98 (1% fine resolution for Subtitle Text X)
  yPercent?: number; // 2..98 (1% fine resolution for Subtitle Text Y)
  blurBoxMode?: BlurBoxMode; // 'auto_fit' | 'fixed_bar' | 'independent'
  blurXPercent?: number; // 2..98 (1% fine resolution for Independent Blur Box X)
  blurYPercent?: number; // 2..98 (1% fine resolution for Independent Blur Box Y)
  blurWidthPercent?: number; // 15..100 (Width % of video for fixed_bar or independent blur box)
  blurHeightPercent?: number; // 4..35 (Height % of video for fixed_bar or independent blur box)
  maxCharsPerScreen?: number; // Max chars shown at once per screen page (e.g. 34, 48, 68, or 0 for unlimited)
  fontSizeStep: number; // 0..7
  fontWeightStep: number; // 0..4
  textColor: OverlayTextColorId;
  blurStep: number; // 0..7
  bgOpacityStep: number; // 0..7 (legacy quantized step)
  maskMode?: SubtitleMaskMode; // 'frosted_blur' (default) | 'solid_bar'
  maskDarkOpacity?: number; // 0..100 (default 85)
  mirrorVideo?: boolean; // Horizontal flip (default false)
  videoZoom?: number; // Centered crop zoom 1.00..1.50 (default 1.00)
  boxPaddingStep: number; // 0..5
  boxWidthStep: number; // 0..5
  autoFitByRatio?: boolean; // Automatically adapt Blur box & Subtitle text layout to detected video aspect ratio
  showVisualCaptions?: boolean; // Show or hide Track 2 On-Screen Visual OCR floating captions (default true)
  visualCaptionFontSizeStep?: number; // 0..7 independent font size step for Track 2 floating Visual OCR captions
  hideSubtitleText?: boolean; // Hide all rendered subtitle/caption text while keeping the persistent Blur Box active
  enableChannelBranding?: boolean; // Show Channel Logo PNG & Channel Name watermark on Hardsub Preview & MP4 render
  channelHandle?: string; // English or Myanmar Unicode channel name
  logoDataUrl?: string | null; // Persisted PNG/WebP data URL (quota-guarded)
  logoPosition?: LogoCornerPosition; // Corner placement: top-left | top-right | bottom-left | bottom-right
  logoScalePct?: number; // 6..25 (% of output video width, default 12)
  logoOpacity?: number; // 0.2..1.0 (default 0.85)
}

export type RenderTextSourceMode = 'subtitles' | 'recap' | 'none';

export type VideoExportResolution = 'original' | '1080p' | '720p' | '480p';
export type VideoExportQuality = 'high' | 'balanced' | 'compact';

export interface VideoExportProgress {
  stage: 'preparing' | 'rendering_frames' | 'encoding_audio' | 'muxing' | 'completed' | 'cancelled' | 'error';
  percent: number;
  currentFrame: number;
  totalFrames: number;
  statusText: string;
  estimatedSecondsLeft?: number;
  renderFps?: number;
  speedMultiplier?: number;
  engineLabel?: string;
}

export type SrtStyleFormat = 'italic' | 'bold' | 'bold_italic' | 'underline' | 'color';
export type SrtStyleMatchMode = 'keywords' | 'speaker_prefix' | 'brackets';
export type SrtStyleScope = 'matched_phrase' | 'whole_line';
export type SrtOutputTagSyntax = 'srt_html' | 'markdown';
export type SrtStylePresetId =
  | 'cinema_drama'
  | 'donghua_wuxia'
  | 'tiktok_shorts'
  | 'clean_bilingual'
  | 'custom';
export type SrtExportLanguageMode =
  | 'perfect_myanmar'
  | 'slang_myanmar'
  | 'bilingual'
  | 'english';

export interface SrtStyleRule {
  id: string;
  name: string;
  enabled: boolean;
  matchMode: SrtStyleMatchMode;
  /** Comma-separated pronouns, speaker roles, names, or keywords (used for 'keywords' and 'speaker_prefix') */
  patterns: string;
  format: SrtStyleFormat;
  /** Optional hex color when format === 'color' (e.g. '#fbbf24') */
  colorHex?: string;
  scope: SrtStyleScope;
  caseSensitive?: boolean;
}

export interface SrtStylingConfig {
  enabled: boolean;
  presetId?: SrtStylePresetId;
  tagSyntax: SrtOutputTagSyntax;
  exportLanguage: SrtExportLanguageMode;
  /** Automatically convert markdown-like syntax (**bold**, *italic*, __underline__) already present in text */
  convertInlineMarkdown: boolean;
  /** In Bilingual SRT exports, automatically italicize the secondary language line */
  italicizeSecondaryLanguage: boolean;
  /** When true, also apply these custom styling rules to the quick one-click SRT download buttons */
  applyToStandardExports: boolean;
  /** When true, render custom italic/bold/underline/color rules live on Video Preview and Hardsub MP4 Renders */
  applyToVideoPreviewAndRender: boolean;
  rules: SrtStyleRule[];
}

export type PreviewSourceMode = 'original' | 'recap';

export type ProjectSourceLanguage = 'zh' | 'en' | 'other';

export interface MasterAnalysisCache {
  videoFingerprint: string; // `${file.name}__${file.size}__${file.lastModified}`
  videoName: string;
  durationSec: number;
  updatedAt: number;
  audioSegments?: SubtitleSegment[]; // Stage 1 Groq STT raw segments
  visualOcrSegments?: SubtitleSegment[]; // Stage 2B spatial captions (exact xPct, yPct, isVisualOcr, source: 'visual_ocr', sceneSpeakerHint)
  visualOcrScanned?: boolean; // true even if 0 on-screen captions were found, preventing redundant re-scans
  visualOcrError?: string; // Non-empty if Stage 2B encountered a failure so StudioHub shows clear status instead of "(မဖတ်ရသေး)"
  visualLastScannedSec?: number; // Incremental sheet-by-sheet checkpoint timestamp (sec) for zero-repeat Resume across Subtitle & Recap
  visualSceneLog?: string; // Timestamped concise English scene action log for Recap & Stage 3 Subtitle context
  visualSceneLogMode?: string; // e.g. 'unified_ocr_6panel' | 'unified_ocr_2x2' | 'storyboard' | 'light_video_1.5fps'
}

export function getVideoFingerprint(file: File | null | undefined): string {
  if (!file) return '';
  return `${file.name}__${file.size}__${file.lastModified || 0}`;
}

export interface ProjectSourceMetadata {
  sourceUrl?: string;
  originalTitle?: string;
  originalDescription?: string;
  originalThumbnailUrl?: string;
  customCoverDataUrl?: string;
}

export interface MasterPromoLock {
  masterBurmeseTitle: string;
  coverHeadline: string;
  directTranslatedTitle?: string;
  directTranslatedDescription?: string;
}

export interface PromoDirectTranslation {
  title: string;
  description: string;
}

export interface PromoViralStyle {
  masterTitle: string;
  coverHeadline: string;
  partTitle: string;
  facebookPost: string;
  tiktokCaption: string;
  hashtags: string[];
}

export interface PromoKitResult {
  hookTitles: string[];
  coverHeadline: string;
  facebookSynopsis: string;
  tiktokCaption: string;
  hashtags: string[];
  bestCoverTimestampsSec: number[];
  generatedAt: number;
  sourceMode: 'subtitle' | 'recap';
  directTranslation?: PromoDirectTranslation;
  viralStyle?: PromoViralStyle;
}

export interface SavedProject {
  id: string;
  name: string;
  updatedAt: number; // epoch ms timestamp
  segmentCount: number;
  mediaFileName?: string;
  baseFileName: string;
  segments: SubtitleSegment[];
  recapSyncedSegments?: SubtitleSegment[];
  recapRemappedOriginalSegments?: SubtitleSegment[];
  recapBurnedInSubtitles?: boolean;
  recapScriptSegments?: RecapSegment[];
  masterAnalysisCache?: MasterAnalysisCache;
  checkpoint: PipelineCheckpoint;
  activeGlossaryId: string;
  blurBand: OverlayStyleConfig;
  stylingRules: SrtStylingConfig;
  sourceLang: ProjectSourceLanguage;
  targetGenre: TranslationGenre;
  targetLanguage: TargetLanguageMode;
  slangMode: boolean;
  timingOffsetSeconds: number;
  promoKit?: PromoKitResult | null;
  sourceMetadata?: ProjectSourceMetadata;
  masterPromoLock?: MasterPromoLock;
}

export interface ProjectSummary {
  id: string;
  name: string;
  updatedAt: number;
  segmentCount: number;
  mediaFileName?: string;
  sourceLang?: ProjectSourceLanguage;
  targetGenre: TranslationGenre;
  activeGlossaryId: string;
}

export interface MmprojFilePayload {
  version: 1;
  app: 'mm-ai-subtitle-studio';
  exportedAt: string;
  project: SavedProject;
  glossaryProfile?: SeriesProfile;
}



