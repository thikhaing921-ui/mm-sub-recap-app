import type {
  RecapDeliveryStyle,
  RecapRenderSubtitleMode,
  RecapSegment,
  RecapVisualAnalysisMode,
  RecapVoiceId,
} from './recap';
import type { SubtitleSegment } from './subtitle';
import type { RenderRecapBrandingInput } from '../services/recapService';
import type { BrowserCookieSource, UrlPreferredResolution } from '../services/urlMediaService';

export type EpisodeSourceType = 'local_mp4' | 'local_mkv' | 'remote_url';

export type EpisodePartStatus =
  | 'pending'
  | 'slicing'
  | 'subtitling'
  | 'scripting'
  | 'rendering'
  | 'done'
  | 'error'
  | 'quota_paused';

export type EpisodeOutputMode =
  | 'subtitle_only'
  | 'subtitle_and_recap'
  | 'recap_only';

export type EpisodeRunState =
  | 'idle'
  | 'running'
  | 'paused'
  | 'quota_paused'
  | 'completed';

export interface EpisodeContinuityMemory {
  characterNames: string[];
  rollingStorySummary: string;
  lastEndingBeats: string[];
  lastPartEndingSubtitles: string[];
  lastCutSec: number;
}

export interface EpisodeRemoteSourceConfig {
  url: string;
  preferredResolution: UrlPreferredResolution;
  cookiesText: string;
  bilibiliSessdata: string;
  cookiesFromBrowser?: BrowserCookieSource;
}

export interface EpisodePartPartialCheckpoint {
  actualSliceStartSec: number;
  rawAudioSegments?: SubtitleSegment[];
  audioCompleted?: boolean;
  visualOcrSegments?: SubtitleSegment[];
  visualSceneLog?: string;
  visualLastScannedSec?: number;
  visualCompleted?: boolean;
  translatedSegments?: SubtitleSegment[];
  translationCompleted?: boolean;
  recapSegments?: RecapSegment[];
  recapCompletedChunks?: number;
  recapCharacterNames?: string[];
  recapCompleted?: boolean;
  savedAt: string;
}

export interface EpisodePartItem {
  partNumber: number;
  nominalStartSec: number;
  nominalEndSec: number;
  sliceStartSec: number;
  sliceEndSec: number;
  actualSliceStartSec?: number;
  actualCutSec?: number;
  status: EpisodePartStatus;
  stageProgressPct: number;
  stageMessage: string;
  checkpointSummary?: string;
  hasSavedSubtitles?: boolean;
  errorMessage?: string;
  subtitleCount: number;
  recapSegmentCount: number;
  renderedDurationSec?: number;
  renderedSizeBytes?: number;
  outputBlobKey?: string;
  updatedAt?: string;
}

export interface EpisodeSubtitleData {
  segments: SubtitleSegment[];
  srtReady: boolean;
}

export interface EpisodeRecapData {
  segments: RecapSegment[];
  voiceoverReady: boolean;
  recapVideoReady: boolean;
}

export interface EpisodePartOutputRecord {
  key: string;
  sessionId: string;
  partNumber: number;
  renderedMp4File: File | null;
  sourcePartFile?: File | null;
  subtitles: SubtitleSegment[];
  recapSegments: RecapSegment[];
  subtitleData?: EpisodeSubtitleData;
  recapData?: EpisodeRecapData;
  recapSyncedSegments: SubtitleSegment[];
  remappedOriginalSegments: SubtitleSegment[];
  subtitleModeUsed: RecapRenderSubtitleMode;
  burnedInSubtitles: boolean;
  renderedDurationSec: number;
  actualCutSec: number;
  partialCheckpoint?: EpisodePartPartialCheckpoint;
  savedAt: string;
}

export interface EpisodeSessionState {
  sessionId: string;
  projectId?: string;
  sourceType: EpisodeSourceType;
  sourceTitle: string;
  sourceFileName: string;
  sourceFileSizeBytes: number;
  totalDurationSec: number;
  serverUploadId?: string;
  remoteConfig?: EpisodeRemoteSourceConfig;
  partDurationSec: number; // 300 | 600 | 900 (default 600 = 10 min)
  overlapSec: number; // default 5 (5-second safety zone)
  outputMode?: EpisodeOutputMode; // default 'subtitle_and_recap'
  autoNextEnabled: boolean;
  runState: EpisodeRunState;
  activePartIndex: number;
  continuityMemory: EpisodeContinuityMemory;
  parts: EpisodePartItem[];
  createdAt: string;
  updatedAt: string;
}

export interface EpisodeRenderPreset {
  voice: RecapVoiceId;
  speed: number;
  deliveryStyle: RecapDeliveryStyle;
  subtitleMode: RecapRenderSubtitleMode;
  applyPermanentBlur: boolean;
  bgmFile: File | null;
  bgmVolume: number;
  branding?: RenderRecapBrandingInput;
  visualAnalysisMode: RecapVisualAnalysisMode;
}

export interface EpisodeContinuityPromptContext {
  partNumber: number;
  totalParts: number;
  characterNames: string[];
  rollingStorySummary: string;
  previousEndingBeats: string[];
}
