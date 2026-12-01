import type { LogLevel } from '../types/subtitle';
import { parseApiJsonResponse } from '../utils/parseApiJsonResponse';
import type { ExtractedAudioChunk } from './ffmpegService';

function resolveMediaApiUrl(apiBase: string, apiPath: string): string {
  const path = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  if (apiBase) return `${apiBase.replace(/\/+$/, '')}${path}`;
  if (typeof window !== 'undefined') return `${window.location.origin}${path}`;
  return path;
}

export const NATIVE_UPLOAD_CHUNK_SIZE = 12 * 1024 * 1024; // 12 MB per sequential part
const CAPABILITY_CACHE_TTL_MS = 60_000;

export interface NativeMediaCapabilities {
  available: boolean;
  hasNativeFfmpeg: boolean;
  ffmpegVersion?: string;
  hardwareEncoder?: string;
  maxUploadChunkBytes?: number;
}

interface NativeCapabilityCacheEntry {
  fetchedAt: number;
  caps: NativeMediaCapabilities;
}

let cachedCapabilities: NativeCapabilityCacheEntry | null = null;

export function resetNativeMediaCapabilitiesCache(): void {
  cachedCapabilities = null;
}

/**
 * Checks `/api/media/capabilities` (with a 60s in-memory cache) to verify whether
 * the local Express server has Native FFmpeg ready for chunked upload + fast processing.
 */
export async function checkNativeMediaCapabilities(
  forceRefresh = false,
  apiBase = ''
): Promise<NativeMediaCapabilities> {
  const now = Date.now();
  if (!forceRefresh && cachedCapabilities && now - cachedCapabilities.fetchedAt < CAPABILITY_CACHE_TTL_MS) {
    return cachedCapabilities.caps;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 3000);
  const capabilitiesUrl = resolveMediaApiUrl(apiBase, '/api/media/capabilities');
  try {
    const res = await fetch(capabilitiesUrl, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) {
      const caps: NativeMediaCapabilities = { available: false, hasNativeFfmpeg: false };
      cachedCapabilities = { fetchedAt: now, caps };
      return caps;
    }

    const data = await parseApiJsonResponse<{
      hasNativeFfmpeg?: boolean;
      ffmpegVersion?: string;
      hardwareEncoder?: string;
      maxUploadChunkBytes?: number;
    }>(res, capabilitiesUrl);

    const caps: NativeMediaCapabilities = {
      available: true,
      hasNativeFfmpeg: Boolean(data.hasNativeFfmpeg),
      ffmpegVersion: data.ffmpegVersion,
      hardwareEncoder: data.hardwareEncoder,
      maxUploadChunkBytes: data.maxUploadChunkBytes,
    };
    cachedCapabilities = { fetchedAt: now, caps };
    return caps;
  } catch {
    const caps: NativeMediaCapabilities = { available: false, hasNativeFfmpeg: false };
    cachedCapabilities = { fetchedAt: now, caps };
    return caps;
  } finally {
    clearTimeout(timeoutId);
  }
}

export interface ChunkedUploadResult {
  uploadId: string;
  fileName: string;
  inputFileName: string;
  sizeBytes: number;
}

/**
 * Streams a large media File (1GB–2GB+) sequentially to the local Express server
 * in 12 MB binary slices via `/api/media/chunked-upload/*`, avoiding Browser RAM bloat.
 */
export async function uploadFileInChunksToMediaServer(
  file: File,
  onProgress?: (percent: number, subText: string) => void,
  apiBase = ''
): Promise<ChunkedUploadResult> {
  const totalBytes = Math.max(0, file.size || 0);
  const totalParts = Math.max(1, Math.ceil(totalBytes / NATIVE_UPLOAD_CHUNK_SIZE));
  const safeFileName = file.name || 'source_video.mp4';

  onProgress?.(1, `Initializing 12MB chunked upload (${(totalBytes / (1024 * 1024)).toFixed(1)} MB)...`);

  const initUrl = resolveMediaApiUrl(apiBase, '/api/media/chunked-upload/init');
  const initRes = await fetch(initUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName: safeFileName,
      fileSize: totalBytes,
      totalParts,
    }),
  });

  const initJson = await parseApiJsonResponse<{
    ok?: boolean;
    uploadId?: string;
    chunkSizeBytes?: number;
    error?: string;
  }>(initRes, initUrl);
  if (!initRes.ok || !initJson.uploadId) {
    throw new Error(
      initJson.error || `Failed to initialize chunked upload (HTTP ${initRes.status} at ${initUrl}).`
    );
  }

  const uploadId = initJson.uploadId;
  const partSize = Math.max(
    1024 * 1024,
    Math.min(NATIVE_UPLOAD_CHUNK_SIZE, initJson.chunkSizeBytes || NATIVE_UPLOAD_CHUNK_SIZE)
  );
  const actualTotalParts = Math.max(1, Math.ceil(totalBytes / partSize));

  for (let partIndex = 0; partIndex < actualTotalParts; partIndex++) {
    const start = partIndex * partSize;
    const end = Math.min(totalBytes, start + partSize);
    const slice = file.slice(start, end);

    const query = new URLSearchParams({
      uploadId,
      partIndex: String(partIndex),
      offset: String(start),
    });

    const partUrl = resolveMediaApiUrl(
      apiBase,
      `/api/media/chunked-upload/part?${query.toString()}`
    );
    const partRes = await fetch(partUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
      },
      body: slice,
    });

    if (!partRes.ok) {
      const errJson = await parseApiJsonResponse<{ error?: string }>(partRes, partUrl);
      throw new Error(
        errJson.error ||
          `Chunked upload failed at part ${partIndex + 1}/${actualTotalParts} (HTTP ${partRes.status} at ${partUrl}).`
      );
    }

    const uploadedMb = (end / (1024 * 1024)).toFixed(1);
    const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
    const pct = Math.round(((partIndex + 1) / actualTotalParts) * 95);
    onProgress?.(
      pct,
      `Uploading media chunks (${partIndex + 1}/${actualTotalParts} · ${uploadedMb}/${totalMb} MB)...`
    );
  }

  const completeUrl = resolveMediaApiUrl(apiBase, '/api/media/chunked-upload/complete');
  const completeRes = await fetch(completeUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      uploadId,
      expectedSize: totalBytes,
    }),
  });

  const completeJson = await parseApiJsonResponse<{
    ok?: boolean;
    uploadId?: string;
    fileName?: string;
    inputFileName?: string;
    sizeBytes?: number;
    error?: string;
  }>(completeRes, completeUrl);
  if (!completeRes.ok || !completeJson.uploadId) {
    throw new Error(
      completeJson.error ||
        `Failed to finalize chunked upload (HTTP ${completeRes.status} at ${completeUrl}).`
    );
  }

  onProgress?.(100, `Uploaded "${safeFileName}" (${(totalBytes / (1024 * 1024)).toFixed(1)} MB) to local server.`);

  return {
    uploadId: completeJson.uploadId,
    fileName: completeJson.fileName || safeFileName,
    inputFileName: completeJson.inputFileName || 'source_media.mp4',
    sizeBytes: completeJson.sizeBytes ?? totalBytes,
  };
}

interface NativeExtractChunkPayload {
  index: number;
  filename: string;
  sizeBytes: number;
  durationSeconds: number;
  startOffsetSeconds: number;
  measuredDurationExact: boolean;
  downloadUrl: string;
}

/**
 * Extracts 16kHz mono 32kbps MP3 audio chunks on the local Express server using Native FFmpeg,
 * downloads the compact MP3 segments as Blobs, and returns `ExtractedAudioChunk[]`.
 */
export async function extractAudioChunksViaNativeServer(
  file: File,
  chunkMinutes: number,
  onProgress?: (percent: number, subText: string) => void,
  onLog?: (message: string, level?: LogLevel) => void
): Promise<ExtractedAudioChunk[]> {
  const safeChunkMinutes =
    typeof chunkMinutes === 'number' && Number.isFinite(chunkMinutes) && chunkMinutes >= 1
      ? Math.max(1, Math.min(15, Math.round(chunkMinutes)))
      : 5;

  onLog?.(
    `Using Local Native FFmpeg Fast-Path for "${file.name}" (${(file.size / (1024 * 1024)).toFixed(2)} MB, ${safeChunkMinutes}-min chunks)...`,
    'info'
  );

  const upload = await uploadFileInChunksToMediaServer(file, (pct, msg) => {
    onProgress?.(Math.max(1, Math.min(55, Math.round(pct * 0.55))), msg);
  });

  onProgress?.(
    60,
    `Running Local Native FFmpeg (16kHz mono 32kbps MP3 · ${safeChunkMinutes}-min chunks)...`
  );

  const extractUrl = resolveMediaApiUrl('', '/api/media/extract-audio-chunks');
  const extractRes = await fetch(extractUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      uploadId: upload.uploadId,
      chunkMinutes: safeChunkMinutes,
    }),
  });

  const extractJson = await parseApiJsonResponse<{
    ok?: boolean;
    jobId?: string;
    chunks?: NativeExtractChunkPayload[];
    error?: string;
  }>(extractRes, extractUrl);

  if (!extractRes.ok || !extractJson.jobId || !Array.isArray(extractJson.chunks) || extractJson.chunks.length === 0) {
    throw new Error(
      extractJson.error ||
        `Native FFmpeg audio extraction failed (HTTP ${extractRes.status} at ${extractUrl}).`
    );
  }

  const jobId = extractJson.jobId;
  const serverChunks = extractJson.chunks;
  const downloaded: ExtractedAudioChunk[] = [];

  try {
    for (let i = 0; i < serverChunks.length; i++) {
      const meta = serverChunks[i];
      const dlRes = await fetch(meta.downloadUrl, { cache: 'no-store' });
      if (!dlRes.ok) {
        throw new Error(`Failed to fetch extracted audio chunk ${i + 1}/${serverChunks.length}.`);
      }
      const rawBlob = await dlRes.blob();
      if (rawBlob.size < 1024) {
        onLog?.(
          `[Native FFmpeg] Skipping tiny audio chunk "${meta.filename}" (${rawBlob.size} bytes).`,
          'warn'
        );
        continue;
      }
      const audioBlob = rawBlob.type === 'audio/mpeg' ? rawBlob : new Blob([rawBlob], { type: 'audio/mpeg' });
      const head = new Uint8Array(await audioBlob.slice(0, 4).arrayBuffer());
      const isId3 = head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33;
      const isMp3Sync = head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
      if (!isId3 && !isMp3Sync) {
        throw new Error(
          `Native FFmpeg chunk "${meta.filename}" is not a valid MP3 (header ${Array.from(head)
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('')}). Re-extract audio for this Part.`
        );
      }

      downloaded.push({
        index: meta.index,
        filename: meta.filename,
        blob: audioBlob,
        sizeBytes: audioBlob.size || meta.sizeBytes,
        durationSeconds: meta.durationSeconds,
        startOffsetSeconds: meta.startOffsetSeconds,
        measuredDurationExact: Boolean(meta.measuredDurationExact),
        nativeAudioJobId: jobId,
      });

      const pct = Math.round(65 + ((i + 1) / serverChunks.length) * 33);
      onProgress?.(
        pct,
        `Downloading extracted MP3 chunk ${i + 1}/${serverChunks.length} from Local FFmpeg...`
      );
    }
  } catch (downloadErr) {
    void fetch(`/api/media/extract-audio-chunks/${encodeURIComponent(jobId)}`, {
      method: 'DELETE',
    }).catch(() => {});
    throw downloadErr;
  }

  if (downloaded.length === 0) {
    void fetch(`/api/media/extract-audio-chunks/${encodeURIComponent(jobId)}`, {
      method: 'DELETE',
    }).catch(() => {});
    throw new Error('Native FFmpeg produced no audio chunks larger than 1024 bytes.');
  }

  const totalDurSec = downloaded.reduce((sum, c) => sum + (c.durationSeconds || 0), 0);
  onProgress?.(
    100,
    `Native FFmpeg extracted ${downloaded.length} audio chunk(s) (${totalDurSec.toFixed(1)}s total).`
  );
  onLog?.(
    `[Native FFmpeg] Extracted ${downloaded.length} chunk(s) (${safeChunkMinutes}-min, 16kHz mono 64kbps MP3, ${totalDurSec.toFixed(2)}s total) without WASM memory copy.`,
    'success'
  );

  return downloaded;
}

export interface NativeVisionExtractedFrame {
  timestampSec: number;
  width: number;
  height: number;
  dataUrl: string;
}

/**
 * Server-Side Native FFmpeg fallback for Vision OCR keyframe extraction when browser `<video>`
 * decoding/seeking fails (e.g. `.mkv`, H.265/HEVC, or stalled seek events).
 */
export async function extractVisionFramesViaNativeFfmpeg(
  file: File,
  options?: {
    intervalSec?: number;
    startAfterSec?: number;
    maxWidth?: number;
    maxFrames?: number;
    signal?: AbortSignal;
    onProgress?: (percent: number) => void;
    onLog?: (msg: string, level?: LogLevel) => void;
  }
): Promise<NativeVisionExtractedFrame[]> {
  if (options?.signal?.aborted) {
    throw new Error('PIPELINE_PAUSED_BY_USER');
  }

  const caps = await checkNativeMediaCapabilities();
  if (!caps.available || !caps.hasNativeFfmpeg) {
    return [];
  }
  if (options?.signal?.aborted) {
    throw new Error('PIPELINE_PAUSED_BY_USER');
  }

  options?.onLog?.(
    '[Native FFmpeg Vision Fallback] Browser video seek မရသဖြင့် Local Native FFmpeg ဖြင့် ဗီဒီယိုဖရိမ်များ အလိုအလျောက် ထုတ်ယူနေပါသည်...',
    'info'
  );

  const upload = await uploadFileInChunksToMediaServer(file, (pct) => {
    options?.onProgress?.(Math.max(5, Math.min(55, Math.round(pct * 0.55))));
  });
  if (options?.signal?.aborted) {
    throw new Error('PIPELINE_PAUSED_BY_USER');
  }

  const visionUrl = resolveMediaApiUrl('', '/api/media/extract-vision-frames');
  let res: Response;
  try {
    res = await fetch(visionUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: options?.signal,
      body: JSON.stringify({
        uploadId: upload.uploadId,
        intervalSec: options?.intervalSec ?? 1.75,
        startAfterSec: options?.startAfterSec ?? 0,
        maxWidth: options?.maxWidth ?? 960,
        maxFrames: options?.maxFrames ?? 180,
      }),
    });
  } catch (err) {
    if (options?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw new Error('PIPELINE_PAUSED_BY_USER');
    }
    throw err;
  }

  const json = await parseApiJsonResponse<{
    ok?: boolean;
    frames?: NativeVisionExtractedFrame[];
    error?: string;
  }>(res, visionUrl);

  if (!res.ok || !Array.isArray(json.frames)) {
    throw new Error(
      json.error || `Native FFmpeg vision frame extraction failed (HTTP ${res.status} at ${visionUrl}).`
    );
  }

  options?.onProgress?.(100);
  return json.frames;
}
