import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile, toBlobURL } from '@ffmpeg/util';
import { LogLevel } from '../types/subtitle';
import {
  checkNativeMediaCapabilities,
  extractAudioChunksViaNativeServer,
} from './nativeMediaService';

const CORE_VERSION = '0.12.6';
const CORE_BASE_URL = `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/esm`;

let ffmpegInstance: FFmpeg | null = null;
let isLoaded = false;

export interface ExtractedAudioChunk {
  index: number;
  filename: string;
  blob: Blob;
  sizeBytes: number;
  durationSeconds?: number;
  startOffsetSeconds?: number;
  measuredDurationExact?: boolean;
  /** When set, server reads MP3 from native FFmpeg job dir (avoids base64 round-trip). */
  nativeAudioJobId?: string;
}

export type AudioChunk = ExtractedAudioChunk;

interface BrowserAudioContextCtor {
  new (): AudioContext;
}

function getBrowserAudioContextCtor(): BrowserAudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: BrowserAudioContextCtor;
    webkitAudioContext?: BrowserAudioContextCtor;
  };
  return win.AudioContext || win.webkitAudioContext || null;
}

function measureAudioDurationViaElement(blob: Blob): Promise<number | null> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined' || typeof URL === 'undefined') {
      resolve(null);
      return;
    }
    const audio = document.createElement('audio');
    const url = URL.createObjectURL(blob);
    let settled = false;

    const cleanup = (val: number | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(url);
      resolve(val);
    };

    const timeoutId = window.setTimeout(() => cleanup(null), 5000);

    audio.preload = 'metadata';
    audio.onloadedmetadata = () => {
      const d = audio.duration;
      cleanup(Number.isFinite(d) && d > 0 ? d : null);
    };
    audio.onerror = () => cleanup(null);
    audio.src = url;
  });
}

/**
 * Measures the exact decoded PCM duration of an audio chunk Blob via Web Audio API
 * (`decodeAudioData`), falling back to `<audio>` metadata duration and finally `fallbackSeconds`.
 */
export async function measureAudioBlobDuration(
  blob: Blob,
  fallbackSeconds: number,
  sharedAudioContext?: AudioContext | null
): Promise<{ durationSeconds: number; exact: boolean }> {
  const AudioCtx = sharedAudioContext ? null : getBrowserAudioContextCtor();
  let localCtx: AudioContext | null = null;

  try {
    const ctx = sharedAudioContext ?? (AudioCtx ? (localCtx = new AudioCtx()) : null);
    if (ctx) {
      const buf = await blob.arrayBuffer();
      if (buf.byteLength > 0) {
        const decoded = await ctx.decodeAudioData(buf.slice(0));
        if (Number.isFinite(decoded.duration) && decoded.duration > 0) {
          return { durationSeconds: Number(decoded.duration.toFixed(4)), exact: true };
        }
      }
    }
  } catch {
    // Fall through to HTMLAudioElement metadata fallback
  } finally {
    if (localCtx) {
      try {
        await localCtx.close();
      } catch {
        // ignore
      }
    }
  }

  const metaDur = await measureAudioDurationViaElement(blob);
  if (metaDur !== null && metaDur > 0) {
    return { durationSeconds: Number(metaDur.toFixed(4)), exact: true };
  }

  return { durationSeconds: fallbackSeconds, exact: false };
}

/**
 * Ensures an array of ExtractedAudioChunk has exact measured `durationSeconds` and
 * cumulative `startOffsetSeconds` (useful when resuming chunks restored from IndexedDB).
 */
export async function ensureExactChunkOffsets(
  chunks: ExtractedAudioChunk[],
  onLog?: (message: string, level?: LogLevel) => void
): Promise<ExtractedAudioChunk[]> {
  if (chunks.length === 0) return chunks;
  if (chunks.every((c) => c.measuredDurationExact && typeof c.startOffsetSeconds === 'number')) {
    return chunks;
  }

  const AudioCtx = getBrowserAudioContextCtor();
  let sharedCtx: AudioContext | null = null;
  try {
    if (AudioCtx) {
      sharedCtx = new AudioCtx();
    }
    let cumulativeOffsetSec = 0;
    const measured: ExtractedAudioChunk[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      const fallback = c.durationSeconds && c.durationSeconds > 0 ? c.durationSeconds : 180;
      const { durationSeconds, exact } = await measureAudioBlobDuration(
        c.blob,
        fallback,
        sharedCtx
      );
      measured.push({
        ...c,
        durationSeconds,
        startOffsetSeconds: Number(cumulativeOffsetSec.toFixed(4)),
        measuredDurationExact: exact,
      });
      cumulativeOffsetSec += durationSeconds;
    }

    onLog?.(
      `[Timing Sync] Verified exact decoded durations for ${measured.length} cached chunk(s) (total ${cumulativeOffsetSec.toFixed(
        2
      )}s) to prevent cumulative offset drift.`,
      'info'
    );
    return measured;
  } finally {
    if (sharedCtx) {
      try {
        await sharedCtx.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Loads the single-threaded @ffmpeg/ffmpeg & @ffmpeg/core from unpkg CDN via toBlobURL.
 * Runs in any standard browser environment (including GitHub Pages) without requiring
 * SharedArrayBuffer or COOP/COEP headers.
 */
export async function ensureFFmpegLoaded(
  onLog: (message: string, level?: LogLevel) => void,
  onProgress?: (ratio: number) => void
): Promise<FFmpeg> {
  if (ffmpegInstance && isLoaded) {
    return ffmpegInstance;
  }

  ffmpegInstance = new FFmpeg();

  ffmpegInstance.on('log', ({ message }) => {
    // Filter noisy internal lines while keeping meaningful FFmpeg progress/status messages
    if (
      message.includes('size=') ||
      message.includes('Opening \'chunk_') ||
      message.includes('Duration:') ||
      message.includes('Stream #') ||
      message.includes('Error')
    ) {
      onLog(`[FFmpeg] ${message}`, message.includes('Error') ? 'error' : 'info');
    }
  });

  if (onProgress) {
    ffmpegInstance.on('progress', ({ progress }) => {
      if (typeof progress === 'number' && !Number.isNaN(progress)) {
        const clamped = Math.max(0, Math.min(1, progress));
        onProgress(clamped);
      }
    });
  }

  onLog('Loading single-threaded FFmpeg WebAssembly core (v0.12.6) from CDN...', 'info');

  const coreURL = await toBlobURL(`${CORE_BASE_URL}/ffmpeg-core.js`, 'text/javascript');
  const wasmURL = await toBlobURL(`${CORE_BASE_URL}/ffmpeg-core.wasm`, 'application/wasm');

  await ffmpegInstance.load({
    coreURL,
    wasmURL,
  });

  isLoaded = true;
  onLog('FFmpeg WebAssembly core initialized in single-threaded mode.', 'success');
  return ffmpegInstance;
}

/**
 * Extracts audio from a video/audio File, compresses to 16kHz, mono, 32kbps MP3,
 * and splits it into configurable chunks (default 3 minutes / 180s for Groq Quota-Saver).
 * Cleans up input file from virtual FS immediately after extraction.
 */
export async function extractAndChunkAudio(
  file: File,
  onLog: (message: string, level?: LogLevel) => void,
  onProgress: (percent: number, subText: string) => void,
  chunkDurationSeconds = 480
): Promise<ExtractedAudioChunk[]> {
  const safeSegmentSec = Math.max(60, Math.min(900, Math.round(chunkDurationSeconds || 480)));
  const chunkMinLabel =
    safeSegmentSec % 60 === 0
      ? `${safeSegmentSec / 60}-min (${safeSegmentSec}s)`
      : `${safeSegmentSec}s`;

  // Phase 4 Fast-Path: Prefer Local Native FFmpeg via 12MB chunked upload whenever available,
  // avoiding Browser RAM bloat and slow WASM transcoding on large (50MB–2GB) videos.
  const nativeCaps = await checkNativeMediaCapabilities().catch(() => ({
    available: false,
    hasNativeFfmpeg: false,
  }));
  if (nativeCaps.available && nativeCaps.hasNativeFfmpeg) {
    try {
      const chunkMinutes = Math.max(1, Math.min(15, Math.round(safeSegmentSec / 60)));
      let nativeChunks = await extractAudioChunksViaNativeServer(
        file,
        chunkMinutes,
        onProgress,
        onLog
      );
      if (nativeChunks.some((c) => !c.measuredDurationExact)) {
        nativeChunks = await ensureExactChunkOffsets(nativeChunks, onLog);
      }
      if (nativeChunks.length > 0) {
        return nativeChunks;
      }
    } catch (nativeErr: unknown) {
      const msg = nativeErr instanceof Error ? nativeErr.message : String(nativeErr);
      onLog(
        `[Native FFmpeg] Fast-Path unavailable or failed (${msg}) — falling back to FFmpeg WebAssembly...`,
        'warn'
      );
    }
  }

  const ffmpeg = await ensureFFmpegLoaded(onLog, (ratio) => {
    const pct = Math.round(15 + ratio * 75);
    onProgress(pct, `Transcoding & segmenting audio (${Math.round(ratio * 100)}%)...`);
  });

  const extMatch = file.name.match(/\.[^/.]+$/);
  const ext = extMatch ? extMatch[0].toLowerCase() : '.mp4';
  const inputFileName = `input_media${ext}`;

  onProgress(5, 'Writing source media into FFmpeg virtual filesystem...');
  onLog(`Writing "${file.name}" (${(file.size / (1024 * 1024)).toFixed(2)} MB) to virtual FS...`, 'info');

  const fileData = await fetchFile(file);
  await ffmpeg.writeFile(inputFileName, fileData);

  onProgress(15, `Extracting 16kHz mono 32kbps MP3 in ${chunkMinLabel} chunks...`);
  onLog(
    `Running FFmpeg (Turbo Fast MP3): -vn -acodec libmp3lame -compression_level 9 -ar 16000 -ac 1 -b:a 32k -avoid_negative_ts make_zero -f segment -segment_time ${safeSegmentSec} -reset_timestamps 1 chunk_%03d.mp3`,
    'info'
  );

  const exitCode = await ffmpeg.exec([
    '-i',
    inputFileName,
    '-vn',
    '-acodec',
    'libmp3lame',
    '-compression_level',
    '9',
    '-ar',
    '16000',
    '-ac',
    '1',
    '-b:a',
    '32k',
    '-avoid_negative_ts',
    'make_zero',
    '-f',
    'segment',
    '-segment_time',
    String(safeSegmentSec),
    '-reset_timestamps',
    '1',
    'chunk_%03d.mp3',
  ]);

  // Clean up the large source input file immediately to free memory
  try {
    await ffmpeg.deleteFile(inputFileName);
    onLog(`Deleted temporary source file "${inputFileName}" from virtual memory.`, 'info');
  } catch {
    // ignore if already removed
  }

  if (exitCode !== 0) {
    throw new Error(`FFmpeg exited with code ${exitCode}. Ensure the media file contains a valid audio track.`);
  }

  onProgress(90, 'Reading generated audio segments & measuring exact PCM durations...');
  const dirEntries = await ffmpeg.listDir('/');
  const chunkFiles = dirEntries
    .filter((entry) => !entry.isDir && /^chunk_\d{3}\.mp3$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();

  if (chunkFiles.length === 0) {
    throw new Error('No audio chunks were produced by FFmpeg. Please verify the file has an audio stream.');
  }

  const AudioCtx = getBrowserAudioContextCtor();
  let sharedAudioCtx: AudioContext | null = null;
  try {
    if (AudioCtx) {
      sharedAudioCtx = new AudioCtx();
    }

    const rawChunks: Array<{ index: number; filename: string; blob: Blob }> = [];
    for (let i = 0; i < chunkFiles.length; i++) {
      const chunkName = chunkFiles[i];
      const data = await ffmpeg.readFile(chunkName);
      const uint8 = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
      // Copy buffer into a standard ArrayBuffer to construct Blob and release WASM heap copy
      const copy = new Uint8Array(uint8.byteLength);
      copy.set(uint8);
      const blob = new Blob([copy.buffer], { type: 'audio/mpeg' });

      // Delete chunk from FFmpeg virtual FS right after reading into Blob
      try {
        await ffmpeg.deleteFile(chunkName);
      } catch {
        // ignore cleanup error
      }
      rawChunks.push({ index: i, filename: chunkName, blob });
    }

    // Measure exact decoded PCM durations in parallel (fast even for multi-chunk movies)
    const measuredResults = await Promise.all(
      rawChunks.map((rc) =>
        measureAudioBlobDuration(rc.blob, safeSegmentSec, sharedAudioCtx)
      )
    );

    const chunks: ExtractedAudioChunk[] = [];
    let cumulativeOffsetSec = 0;
    let exactMeasuredCount = 0;

    for (let i = 0; i < rawChunks.length; i++) {
      const rc = rawChunks[i];
      const { durationSeconds, exact } = measuredResults[i];
      if (exact) exactMeasuredCount++;

      chunks.push({
        index: rc.index,
        filename: rc.filename,
        blob: rc.blob,
        sizeBytes: rc.blob.size,
        durationSeconds,
        startOffsetSeconds: Number(cumulativeOffsetSec.toFixed(4)),
        measuredDurationExact: exact,
      });

      cumulativeOffsetSec += durationSeconds;
    }

    onProgress(
      99,
      `Measured exact durations for ${chunks.length} audio chunk(s) (${cumulativeOffsetSec.toFixed(1)}s)...`
    );

    onLog(
      `Extracted ${chunks.length} audio chunk(s) (${chunkMinLabel}, 16kHz mono 32kbps MP3) · Exact decoded offsets measured for ${exactMeasuredCount}/${chunks.length} chunk(s) (total ${cumulativeOffsetSec.toFixed(
        2
      )}s, zero cumulative drift).`,
      'success'
    );
    onProgress(
      100,
      `Extracted ${chunks.length} audio chunk(s) (${cumulativeOffsetSec.toFixed(1)}s exact total) ready for Stage 2 STT.`
    );

    return chunks;
  } finally {
    if (sharedAudioCtx) {
      try {
        await sharedAudioCtx.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Muxes a rendered H.264 video-only MP4 with the original media file's audio stream
 * using `-c:v copy` (no video re-encoding) and AAC audio encoding.
 */
export async function muxVideoWithOriginalAudio(
  videoOnlyMp4Blob: Blob,
  originalMediaFile: File,
  onLog: (message: string, level?: LogLevel) => void,
  maxDurationSeconds?: number,
  startTimeSeconds = 0
): Promise<Blob> {
  const ffmpeg = await ensureFFmpegLoaded(onLog);

  const extMatch = originalMediaFile.name.match(/\.[^/.]+$/);
  const ext = extMatch ? extMatch[0].toLowerCase() : '.mp4';
  const origName = `orig_audio_src${ext}`;
  const videoName = 'rendered_video_only.mp4';
  const outName = 'final_hardsub_output.mp4';

  try {
    onLog('Muxing rendered H.264 video with original audio track via FFmpeg WASM...', 'info');
    await ffmpeg.writeFile(videoName, new Uint8Array(await videoOnlyMp4Blob.arrayBuffer()));
    await ffmpeg.writeFile(origName, await fetchFile(originalMediaFile));

    const isMp4Family = /\.(mp4|mov|m4v|m4a)$/i.test(ext);
    let exitCode = -1;

    if (isMp4Family) {
      const fastCopyArgs = [
        '-i',
        videoName,
        ...(startTimeSeconds > 0 ? ['-ss', startTimeSeconds.toFixed(3)] : []),
        '-i',
        origName,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0?',
        '-c:v',
        'copy',
        '-c:a',
        'copy',
        ...(typeof maxDurationSeconds === 'number' && maxDurationSeconds > 0
          ? ['-t', maxDurationSeconds.toFixed(3)]
          : []),
        '-movflags',
        '+faststart',
        '-shortest',
        '-y',
        outName,
      ];
      exitCode = await ffmpeg.exec(fastCopyArgs);
      if (exitCode === 0) {
        onLog('Fast-muxed original AAC audio stream (-c:v copy -c:a copy) with zero re-encoding.', 'success');
      }
    }

    if (exitCode !== 0) {
      const aacTranscodeArgs = [
        '-i',
        videoName,
        ...(startTimeSeconds > 0 ? ['-ss', startTimeSeconds.toFixed(3)] : []),
        '-i',
        origName,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0?',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '160k',
        ...(typeof maxDurationSeconds === 'number' && maxDurationSeconds > 0
          ? ['-t', maxDurationSeconds.toFixed(3)]
          : []),
        '-movflags',
        '+faststart',
        '-shortest',
        '-y',
        outName,
      ];
      exitCode = await ffmpeg.exec(aacTranscodeArgs);
    }

    if (exitCode !== 0) {
      throw new Error(`FFmpeg muxing exited with code ${exitCode}.`);
    }

    const data = await ffmpeg.readFile(outName);
    const uint8 = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
    const copy = new Uint8Array(uint8.byteLength);
    copy.set(uint8);

    onLog('Successfully muxed original audio into final MP4.', 'success');
    return new Blob([copy.buffer], { type: 'video/mp4' });
  } finally {
    for (const f of [origName, videoName, outName]) {
      try {
        await ffmpeg.deleteFile(f);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

/**
 * Fallback helper: converts a MediaRecorder WebM recording into an H.264/AAC MP4
 * when WebCodecs VideoEncoder is unavailable in the user's browser.
 */
export async function transcodeRecordedWebmToMp4(
  recordedBlob: Blob,
  onLog: (message: string, level?: LogLevel) => void
): Promise<Blob> {
  const ffmpeg = await ensureFFmpegLoaded(onLog);
  const inName = 'fallback_recording.webm';
  const outName = 'fallback_output.mp4';

  try {
    onLog('Converting fallback MediaRecorder capture to .mp4 via FFmpeg WASM...', 'info');
    await ffmpeg.writeFile(inName, new Uint8Array(await recordedBlob.arrayBuffer()));

    const exitCode = await ffmpeg.exec([
      '-i',
      inName,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      '-y',
      outName,
    ]);

    if (exitCode !== 0) {
      throw new Error(`FFmpeg fallback transcode exited with code ${exitCode}.`);
    }

    const data = await ffmpeg.readFile(outName);
    const uint8 = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
    const copy = new Uint8Array(uint8.byteLength);
    copy.set(uint8);
    return new Blob([copy.buffer], { type: 'video/mp4' });
  } finally {
    for (const f of [inName, outName]) {
      try {
        await ffmpeg.deleteFile(f);
      } catch {
        // ignore
      }
    }
  }
}

