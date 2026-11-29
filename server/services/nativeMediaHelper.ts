import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { NATIVE_MEDIA_TEMP_ROOT, execFileAsync, formatFfmpegStderrError } from '../shared.ts';

export const NATIVE_UPLOAD_CHUNK_BYTES = 12 * 1024 * 1024; // 12 MB
const MAX_UPLOAD_OFFSET_BYTES = 8 * 1024 * 1024 * 1024; // 8 GB safety ceiling
const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{6,64}$/;
const ALLOWED_MEDIA_EXT_REGEX = /\.(mp4|mkv|mov|webm|avi|m4v|mp3|wav|m4a|aac|ogg|flac)$/i;

export interface NativeUploadMeta {
  uploadId: string;
  fileName: string;
  inputFileName: string;
  ext: string;
  expectedSize: number;
  totalParts: number;
  completed: boolean;
  createdAt: number;
  actualSize?: number;
}

export interface NativeAudioChunkInfo {
  index: number;
  filename: string;
  sizeBytes: number;
  durationSeconds: number;
  startOffsetSeconds: number;
  measuredDurationExact: boolean;
  downloadUrl: string;
}

interface AudioJobTracker {
  jobDir: string;
  totalChunks: number;
  downloaded: Set<number>;
}

const audioJobTrackers = new Map<string, AudioJobTracker>();

export function sanitizeNativeMediaId(raw: unknown): string {
  const id = String(raw || '').trim();
  return VALID_ID_REGEX.test(id) ? id : '';
}

export function resolveNativeTempSubdir(id: string): string | null {
  const cleanId = sanitizeNativeMediaId(id);
  if (!cleanId) return null;
  const base = path.resolve(NATIVE_MEDIA_TEMP_ROOT);
  const resolved = path.resolve(base, cleanId);
  if (!resolved.startsWith(base + path.sep)) return null;
  return resolved;
}

export function extractSafeMediaExtension(rawFileName: string): string {
  const match = path.basename(rawFileName || '').match(ALLOWED_MEDIA_EXT_REGEX);
  return match ? match[0].toLowerCase() : '.mp4';
}

export function createNativeUploadSession(params: {
  fileName?: string;
  fileSize?: number;
  totalParts?: number;
}): NativeUploadMeta {
  const safeName = path.basename(String(params.fileName || 'source_video.mp4')).slice(0, 180) || 'source_video.mp4';
  const ext = extractSafeMediaExtension(safeName);
  const inputFileName = `source_media${ext}`;
  const uploadId = `nupload_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const uploadDir = resolveNativeTempSubdir(uploadId);
  if (!uploadDir) {
    throw new Error('Failed to allocate temporary native upload directory.');
  }

  fs.mkdirSync(uploadDir, { recursive: true });
  fs.writeFileSync(path.join(uploadDir, inputFileName), Buffer.alloc(0));

  const meta: NativeUploadMeta = {
    uploadId,
    fileName: safeName,
    inputFileName,
    ext,
    expectedSize: Number.isFinite(Number(params.fileSize)) ? Math.max(0, Number(params.fileSize)) : 0,
    totalParts: Number.isInteger(Number(params.totalParts)) ? Math.max(1, Number(params.totalParts)) : 1,
    completed: false,
    createdAt: Date.now(),
  };

  fs.writeFileSync(path.join(uploadDir, 'meta.json'), JSON.stringify(meta), 'utf-8');
  return meta;
}

export function findNativeUploadSource(uploadDir: string): {
  sourcePath: string;
  inputFileName: string;
  meta: NativeUploadMeta | null;
} | null {
  if (!fs.existsSync(uploadDir)) return null;
  let meta: NativeUploadMeta | null = null;
  const metaPath = path.join(uploadDir, 'meta.json');
  if (fs.existsSync(metaPath)) {
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as NativeUploadMeta;
    } catch {
      meta = null;
    }
  }

  let inputFileName = meta?.inputFileName ? path.basename(meta.inputFileName) : '';
  if (!inputFileName || !fs.existsSync(path.join(uploadDir, inputFileName))) {
    const entries = fs.readdirSync(uploadDir);
    const match = entries.find((f) => f.startsWith('source_media.'));
    if (!match) return null;
    inputFileName = match;
  }

  const sourcePath = path.resolve(uploadDir, inputFileName);
  if (!sourcePath.startsWith(uploadDir + path.sep) || !fs.existsSync(sourcePath)) {
    return null;
  }
  return { sourcePath, inputFileName, meta };
}

export async function writeNativeUploadChunkPart(params: {
  sourcePath: string;
  chunkBuffer: Buffer;
  partIndex: number;
  offset: number | null;
}): Promise<void> {
  const { sourcePath, chunkBuffer, partIndex, offset } = params;
  if (offset !== null) {
    if (!Number.isInteger(offset) || offset < 0 || offset > MAX_UPLOAD_OFFSET_BYTES) {
      throw new Error('Invalid chunk byte offset.');
    }
    const fh = await fs.promises.open(sourcePath, fs.constants.O_CREAT | fs.constants.O_RDWR, 0o600);
    try {
      await fh.write(chunkBuffer, 0, chunkBuffer.length, offset);
    } finally {
      await fh.close();
    }
    return;
  }

  if (partIndex === 0) {
    await fs.promises.writeFile(sourcePath, chunkBuffer);
  } else {
    await fs.promises.appendFile(sourcePath, chunkBuffer);
  }
}

export function safeRemoveNativeTempDir(targetDir: string | null | undefined): void {
  if (!targetDir) return;
  const base = path.resolve(NATIVE_MEDIA_TEMP_ROOT);
  const resolved = path.resolve(targetDir);
  if (!resolved.startsWith(base + path.sep)) return;
  try {
    fs.rmSync(resolved, { recursive: true, force: true });
  } catch {
    // Ignore Windows locked EBUSY/EPERM; TTL GC will sweep later
  }
}

export async function probeAudioChunkDurationSeconds(
  chunkPath: string,
  fallbackSeconds: number
): Promise<{ durationSeconds: number; exact: boolean }> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        chunkPath,
      ],
      { timeout: 15_000, maxBuffer: 512 * 1024 }
    );
    const parsed = parseFloat(String(stdout || '').trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return { durationSeconds: Number(parsed.toFixed(4)), exact: true };
    }
  } catch {
    // Fall back to stream duration probe below
  }

  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        chunkPath,
      ],
      { timeout: 15_000, maxBuffer: 512 * 1024 }
    );
    const parsed = parseFloat(String(stdout || '').trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return { durationSeconds: Number(parsed.toFixed(4)), exact: true };
    }
  } catch {
    // Fallback to nominal segment duration; client will decode exact PCM duration if needed
  }

  return { durationSeconds: fallbackSeconds, exact: false };
}

async function assertSourceHasAudioStream(sourcePath: string): Promise<void> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=codec_type',
        '-of',
        'csv=p=0',
        sourcePath,
      ],
      { timeout: 20_000, maxBuffer: 256 * 1024 }
    );
  const hint = String(stdout || '').trim().toLowerCase();
    if (!hint.includes('audio')) {
      throw new Error(
        'ဗီဒီယိုအပိုင်း/ဖိုင်တွင် audio stream မတွေ့ပါ။ Part ကို server fallback slicer သို့ပြန်ဖြတ်ပါ သို့မဟုတ် H.264/AAC MP4 အဖြစ် remux လုပ်ပါ။ (No audio stream found in source media for native FFmpeg extraction.)'
      );
    }
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes('No audio stream')) {
      throw err;
    }
    throw new Error(
      `Native FFmpeg could not probe audio stream (${formatFfmpegStderrError(err)}).`
    );
  }
}

export async function runNativeAudioExtractionJob(params: {
  sourcePath: string;
  chunkSeconds: number;
}): Promise<{ jobId: string; jobDir: string; chunks: NativeAudioChunkInfo[] }> {
  await assertSourceHasAudioStream(params.sourcePath);
  const safeSegmentSec = Math.max(60, Math.min(900, Math.round(params.chunkSeconds || 300)));
  const jobId = `audiocut_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const jobDir = resolveNativeTempSubdir(jobId);
  if (!jobDir) {
    throw new Error('Failed to create temporary audio extraction directory.');
  }
  fs.mkdirSync(jobDir, { recursive: true });

  try {
    const outputPattern = path.join(jobDir, 'chunk_%03d.mp3');
    try {
      await execFileAsync(
        'ffmpeg',
        [
          '-hide_banner',
          '-y',
          '-i',
          params.sourcePath,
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
          '64k',
          '-avoid_negative_ts',
          'make_zero',
          '-f',
          'segment',
          '-segment_time',
          String(safeSegmentSec),
          '-reset_timestamps',
          '1',
          outputPattern,
        ],
        { timeout: 600_000, maxBuffer: 25 * 1024 * 1024 }
      );
    } catch (ffErr: unknown) {
      throw new Error(`Native FFmpeg audio extraction failed: ${formatFfmpegStderrError(ffErr)}`);
    }

    const chunkFiles = fs
      .readdirSync(jobDir)
      .filter((name) => /^chunk_\d{3}\.mp3$/.test(name))
      .sort();

    if (chunkFiles.length === 0) {
      throw new Error('Native FFmpeg produced no audio chunks. Verify the file contains an audio stream.');
    }

    const keptPaths: Array<{
      path: string;
      sizeBytes: number;
      durationSeconds: number;
      exact: boolean;
    }> = [];

    for (const filename of chunkFiles) {
      const chunkPath = path.join(jobDir, filename);
      const stat = fs.statSync(chunkPath);
      if (stat.size < 1024) {
        fs.unlinkSync(chunkPath);
        continue;
      }
      const head = fs.readFileSync(chunkPath).subarray(0, 4);
      const isId3 = head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33;
      const isMp3Sync = head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
      if (!isId3 && !isMp3Sync) {
        throw new Error(
          `Native FFmpeg chunk "${filename}" failed MP3 header validation (magic ${head.toString('hex')}).`
        );
      }
      const { durationSeconds, exact } = await probeAudioChunkDurationSeconds(
        chunkPath,
        safeSegmentSec
      );
      if (durationSeconds < 0.2) {
        fs.unlinkSync(chunkPath);
        continue;
      }
      keptPaths.push({
        path: chunkPath,
        sizeBytes: stat.size,
        durationSeconds,
        exact,
      });
    }

    if (keptPaths.length === 0) {
      throw new Error(
        'Native FFmpeg produced no usable MP3 chunks (empty or shorter than 0.2s were dropped). Verify the file contains an audio stream.'
      );
    }

    const chunks: NativeAudioChunkInfo[] = [];
    let cumulativeOffsetSec = 0;

    for (let i = 0; i < keptPaths.length; i++) {
      const kept = keptPaths[i];
      const filename = `chunk_${String(i).padStart(3, '0')}.mp3`;
      const renamedPath = path.join(jobDir, filename);
      if (path.resolve(kept.path) !== path.resolve(renamedPath)) {
        fs.renameSync(kept.path, renamedPath);
      }
      chunks.push({
        index: i,
        filename,
        sizeBytes: kept.sizeBytes,
        durationSeconds: kept.durationSeconds,
        startOffsetSeconds: Number(cumulativeOffsetSec.toFixed(4)),
        measuredDurationExact: kept.exact,
        downloadUrl: `/api/media/extract-audio-chunks/${encodeURIComponent(jobId)}/${i}`,
      });
      cumulativeOffsetSec += kept.durationSeconds;
    }

    audioJobTrackers.set(jobId, {
      jobDir,
      totalChunks: chunks.length,
      downloaded: new Set<number>(),
    });
    fs.writeFileSync(
      path.join(jobDir, 'job_meta.json'),
      JSON.stringify({ jobId, totalChunks: chunks.length, createdAt: Date.now() }),
      'utf-8'
    );

    return { jobId, jobDir, chunks };
  } catch (err) {
    safeRemoveNativeTempDir(jobDir);
    throw err;
  }
}

export function readNativeAudioChunkBuffer(jobId: string, index: number): Buffer | null {
  const jobDir = resolveNativeTempSubdir(jobId);
  if (!jobDir) return null;
  const chunkName = `chunk_${String(index).padStart(3, '0')}.mp3`;
  const chunkPath = path.join(jobDir, chunkName);
  if (!chunkPath.startsWith(`${jobDir}${path.sep}`) || !fs.existsSync(chunkPath)) {
    return null;
  }
  return fs.readFileSync(chunkPath);
}

export function releaseNativeAudioExtractionJob(jobId: string): void {
  const jobDir = resolveNativeTempSubdir(jobId);
  if (!jobDir) return;
  safeRemoveNativeTempDir(jobDir);
  audioJobTrackers.delete(jobId);
}

export interface NativeVisionFrameItem {
  timestampSec: number;
  width: number;
  height: number;
  dataUrl: string;
}

export async function probeVideoStreamInfo(sourcePath: string): Promise<{
  durationSec: number;
  width: number;
  height: number;
}> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height,duration:format=duration',
        '-of',
        'json',
        sourcePath,
      ],
      { timeout: 15_000, maxBuffer: 512 * 1024 }
    );
    const parsed = JSON.parse(String(stdout || '{}')) as {
      streams?: Array<{ width?: number; height?: number; duration?: string | number }>;
      format?: { duration?: string | number };
    };
    const stream = parsed.streams?.[0];
    const width = Number(stream?.width) || 1280;
    const height = Number(stream?.height) || 720;
    const dur =
      Number(parsed.format?.duration) ||
      Number(stream?.duration) ||
      0;
    return {
      durationSec: Number.isFinite(dur) && dur > 0 ? dur : 0,
      width: Math.max(2, width),
      height: Math.max(2, height),
    };
  } catch {
    return { durationSec: 0, width: 1280, height: 720 };
  }
}

export async function extractNativeVisionKeyframes(params: {
  sourcePath: string;
  intervalSec?: number;
  startAfterSec?: number;
  maxWidth?: number;
  maxFrames?: number;
}): Promise<{
  durationSec: number;
  width: number;
  height: number;
  frames: NativeVisionFrameItem[];
}> {
  const probed = await probeVideoStreamInfo(params.sourcePath);
  const startAfter = Math.max(0, Number(params.startAfterSec) || 0);
  const remainingDur =
    probed.durationSec > startAfter
      ? probed.durationSec - startAfter
      : probed.durationSec;
  const maxFrames = Math.max(12, Math.min(260, Math.round(params.maxFrames ?? 200)));
  let stepSec = Math.max(0.75, Number(params.intervalSec) || 1.75);
  if (remainingDur > 0 && remainingDur / stepSec > maxFrames) {
    stepSec = Number((remainingDur / maxFrames).toFixed(2));
  }

  const maxWidth = Math.max(320, Math.min(1280, Math.round(params.maxWidth ?? 960)));
  const jobId = `vframes_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const jobDir = resolveNativeTempSubdir(jobId);
  if (!jobDir) {
    throw new Error('Failed to create temporary vision frame extraction directory.');
  }
  fs.mkdirSync(jobDir, { recursive: true });

  try {
    const outPattern = path.join(jobDir, 'frame_%04d.jpg');
    const args = ['-hide_banner', '-y'];
    if (startAfter > 0.1) {
      args.push('-ss', String(startAfter));
    }
    args.push(
      '-i',
      params.sourcePath,
      '-vf',
      `fps=1/${stepSec},scale='min(${maxWidth},iw)':-2:flags=lanczos`,
      '-q:v',
      '4',
      '-frames:v',
      String(maxFrames),
      outPattern
    );

    try {
      await execFileAsync('ffmpeg', args, { timeout: 300_000, maxBuffer: 25 * 1024 * 1024 });
    } catch (ffErr: unknown) {
      throw new Error(`Native FFmpeg vision frame extraction failed: ${formatFfmpegStderrError(ffErr)}`);
    }

    const files = fs
      .readdirSync(jobDir)
      .filter((f) => /^frame_\d+\.jpg$/i.test(f))
      .sort();

    const scaleRatio = probed.width > maxWidth ? maxWidth / probed.width : 1;
    const outW = Math.max(2, Math.round((probed.width * scaleRatio) / 2) * 2);
    const outH = Math.max(2, Math.round((probed.height * scaleRatio) / 2) * 2);

    const frames: NativeVisionFrameItem[] = [];
    for (let i = 0; i < files.length; i++) {
      const buf = fs.readFileSync(path.join(jobDir, files[i]));
      const ts = Number((startAfter + (i + 0.5) * stepSec).toFixed(3));
      frames.push({
        timestampSec:
          probed.durationSec > 0 ? Math.min(probed.durationSec, ts) : ts,
        width: outW,
        height: outH,
        dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
      });
    }

    return {
      durationSec: probed.durationSec,
      width: outW,
      height: outH,
      frames,
    };
  } finally {
    safeRemoveNativeTempDir(jobDir);
  }
}

export function markNativeAudioChunkDownloaded(jobId: string, index: number): boolean {
  const tracker = audioJobTrackers.get(jobId);
  if (!tracker) return false;
  tracker.downloaded.add(index);
  if (tracker.downloaded.size >= tracker.totalChunks) {
    audioJobTrackers.delete(jobId);
    return true;
  }
  return false;
}

export function clearNativeAudioJobTracker(jobId: string): void {
  audioJobTrackers.delete(jobId);
}
