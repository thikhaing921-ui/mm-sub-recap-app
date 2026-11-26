import type { SubtitleSegment } from './subtitle';

export type RecapVoiceId = 'my-MM-ThihaNeural' | 'my-MM-NilarNeural';

export type RecapDeliveryStyle = 'energetic' | 'natural';

export type RecapRenderSubtitleMode =
  | 'original_translated'
  | 'recap_script'
  | 'none';

export type RecapLogoPosition =
  | 'top-right'
  | 'top-left'
  | 'bottom-right'
  | 'bottom-left';

export type RecapAspectTemplate = 'original' | 'tiktok_9_16';

export interface RecapBrandingPayload {
  logoUploadId?: string;
  logoPosition?: RecapLogoPosition;
  logoScalePct?: number; // 5..25 (% of output video width)
  logoOpacity?: number; // 0.15..1.0
  channelHandle?: string; // Optional text watermark (e.g. "@MyRecapChannel")
  aspectTemplate?: RecapAspectTemplate;
  topTitleText?: string; // Optional top bar headline (especially for 9:16 template)
  bottomTagText?: string; // Optional bottom bar credit/tag
}

export type RecapVisualAnalysisMode =
  | 'dense_storyboard'
  | 'srt_only';

export interface RecapVisionSceneLogEntry {
  chunkIndex: number;
  chunkStart: number;
  chunkEnd: number;
  sceneLogText: string;
  characterNames?: string[];
  modelUsed?: string;
  mode?: RecapVisualAnalysisMode;
  sheetCount?: number;
  frameIntervalSec?: number;
  fromCache?: boolean;
}

export interface RecapSegment {
  id: number;
  sourceStart: number;
  sourceEnd: number;
  text: string;
  ttsStart?: number;
  ttsEnd?: number;
  audioDurationSec?: number;
}

export type RecapStreamEvent =
  | { type: 'progress'; pct: number; message: string }
  | {
      type: 'vision_log_done';
      chunkIndex: number;
      totalChunks: number;
      entry: RecapVisionSceneLogEntry;
    }
  | {
      type: 'chunk_done';
      chunkIndex: number;
      totalChunks: number;
      segments: RecapSegment[];
      characterNames?: string[];
      modelUsed?: string;
    }
  | {
      type: 'done';
      segments: RecapSegment[];
      modelUsed: string;
      visionSceneLogs?: RecapVisionSceneLogEntry[];
    }
  | { type: 'error'; message: string };

export type RecapRenderStreamEvent =
  | {
      type: 'progress';
      pct: number;
      message: string;
      phase?: 'upload' | 'tts' | 'ffmpeg';
      jobId?: string;
    }
  | {
      type: 'done';
      jobId: string;
      downloadUrl: string;
      syncedSegments: RecapSegment[];
      remappedOriginalSegments?: SubtitleSegment[];
      subtitleModeUsed?: RecapRenderSubtitleMode;
      burnedInSubtitles?: boolean;
      totalDurationSec: number;
    }
  | { type: 'error'; message: string; jobId?: string };

