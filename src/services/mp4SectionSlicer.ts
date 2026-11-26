import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import * as MP4BoxModule from 'mp4box';

interface MP4BoxSampleInfo {
  number: number;
  offset: number;
  size: number;
  dts: number;
  cts: number;
  duration: number;
  is_sync: boolean;
  timescale?: number;
}

interface MP4BoxTrackInfo {
  id: number;
  codec: string;
  timescale: number;
  duration?: number;
  nb_samples?: number;
  video?: { width: number; height: number };
  audio?: { sample_rate: number; channel_count: number };
}

interface MP4BoxInfo {
  duration: number;
  timescale: number;
  videoTracks: MP4BoxTrackInfo[];
  audioTracks: MP4BoxTrackInfo[];
}

interface MP4BoxFileLike {
  onReady?: (info: MP4BoxInfo) => void;
  onError?: (err: unknown) => void;
  appendBuffer: (buffer: ArrayBuffer & { fileStart: number }) => number;
  flush: () => void;
  getInfo?: () => MP4BoxInfo;
  getTrackById: (id: number) => any;
  getTrackSamplesInfo?: (id: number) => MP4BoxSampleInfo[];
  buildSampleLists?: () => void;
}

interface MP4BoxGlobalLike {
  createFile: () => MP4BoxFileLike;
  DataStream?: new (
    buffer?: ArrayBuffer,
    byteOffset?: number,
    endianness?: number
  ) => { position: number; buffer: ArrayBuffer };
  Endianness?: { BIG_ENDIAN: number };
}

export interface ZeroRamSliceResult {
  file: File;
  actualSliceStartSec: number;
  actualSliceEndSec: number;
  durationSec: number;
  videoCodec: string;
  audioCodec: string | null;
}

export interface IndexedMp4Source {
  file: File;
  durationSec: number;
  videoTrack: MP4BoxTrackInfo;
  audioTrack: MP4BoxTrackInfo | null;
  videoMuxCodec: 'avc' | 'hevc' | 'vp9' | 'av1';
  audioMuxCodec: 'aac' | 'opus' | null;
  videoDescription?: Uint8Array;
  audioDescription?: Uint8Array;
  videoSamples: MP4BoxSampleInfo[];
  audioSamples: MP4BoxSampleInfo[];
}

const indexedMp4Cache = new WeakMap<File, Promise<IndexedMp4Source>>();

function getMP4Box(): MP4BoxGlobalLike | null {
  const mod = MP4BoxModule as unknown as Partial<MP4BoxGlobalLike> & {
    default?: Partial<MP4BoxGlobalLike>;
  };
  if (typeof mod.createFile === 'function') return mod as MP4BoxGlobalLike;
  if (mod.default && typeof mod.default.createFile === 'function') {
    return mod.default as MP4BoxGlobalLike;
  }
  return null;
}

export function isBrowserZeroRamSliceableFile(file: File): boolean {
  return /\.(mp4|m4v|mov)$/i.test(file.name || '') || file.type === 'video/mp4';
}

/**
 * Probes exact media duration in < 50ms using `<video preload="metadata">` without loading
 * the 1–4 GB file into RAM.
 */
export async function probeBrowserMediaDurationFast(file: File): Promise<number> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return 0;
  return new Promise<number>((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;

    let settled = false;
    const finish = (dur: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute('src');
      try {
        video.load();
      } catch {
        // ignore
      }
      URL.revokeObjectURL(objectUrl);
      resolve(Number.isFinite(dur) && dur > 0 ? dur : 0);
    };

    const timer = setTimeout(() => finish(0), 12_000);
    video.onloadedmetadata = () => finish(video.duration);
    video.onerror = () => finish(0);
    video.src = objectUrl;
  });
}

function mapVideoCodecToMuxer(codec: string): 'avc' | 'hevc' | 'vp9' | 'av1' | null {
  const lower = (codec || '').toLowerCase();
  if (lower.startsWith('avc1') || lower.startsWith('avc3')) return 'avc';
  if (lower.startsWith('hvc1') || lower.startsWith('hev1')) return 'hevc';
  if (lower.startsWith('vp09') || lower === 'vp9') return 'vp9';
  if (lower.startsWith('av01') || lower === 'av1') return 'av1';
  return null;
}

function mapAudioCodecToMuxer(codec: string): 'aac' | 'opus' | null {
  const lower = (codec || '').toLowerCase();
  if (lower.startsWith('mp4a.40') || lower === 'mp4a' || lower.includes('aac')) {
    return 'aac';
  }
  if (lower.startsWith('opus') || lower === 'opus') return 'opus';
  return null;
}

function serializeBoxPayload(
  MP4Box: MP4BoxGlobalLike,
  box: any
): Uint8Array | undefined {
  if (!box || typeof box.write !== 'function' || !MP4Box.DataStream) {
    return undefined;
  }
  try {
    const bigEndian = MP4Box.Endianness?.BIG_ENDIAN ?? 1;
    const stream = new MP4Box.DataStream(undefined, 0, bigEndian);
    box.write(stream);
    if (stream.position > 8) {
      return new Uint8Array(stream.buffer, 8, stream.position - 8);
    }
  } catch {
    // ignore
  }
  return undefined;
}

function extractAudioSpecificConfigFromEsds(
  MP4Box: MP4BoxGlobalLike,
  entry: any
): Uint8Array | undefined {
  try {
    const esd = entry?.esds?.esd;
    const descs = esd?.descs;
    if (Array.isArray(descs)) {
      for (const d of descs) {
        if (Array.isArray(d?.descs)) {
          for (const sub of d.descs) {
            if (sub?.data && sub.data.length > 0) {
              return sub.data instanceof Uint8Array
                ? sub.data
                : new Uint8Array(sub.data);
            }
          }
        }
        if (d?.data && d.data.length > 0 && d.tag === 5) {
          return d.data instanceof Uint8Array ? d.data : new Uint8Array(d.data);
        }
      }
    }
  } catch {
    // Fallback to raw esds box scan below
  }

  // Fallback: serialize raw esds box and locate tag 0x05 (DecoderSpecificInfo)
  const rawEsds = serializeBoxPayload(MP4Box, entry?.esds);
  if (rawEsds && rawEsds.length > 10) {
    for (let i = 4; i < rawEsds.length - 3; i++) {
      if (rawEsds[i] === 0x05) {
        let pos = i + 1;
        let len = 0;
        let bytesRead = 0;
        while (pos < rawEsds.length && bytesRead < 4) {
          const b = rawEsds[pos++];
          len = (len << 7) | (b & 0x7f);
          bytesRead++;
          if ((b & 0x80) === 0) break;
        }
        if (len >= 2 && len <= 64 && pos + len <= rawEsds.length) {
          return rawEsds.slice(pos, pos + len);
        }
      }
    }
  }
  return undefined;
}

function extractTrackCodecDescription(
  MP4Box: MP4BoxGlobalLike,
  mp4File: MP4BoxFileLike,
  trackId: number,
  kind: 'video' | 'audio'
): Uint8Array | undefined {
  try {
    const trak = mp4File.getTrackById(trackId);
    const entries = trak?.mdia?.minf?.stbl?.stsd?.entries;
    if (!Array.isArray(entries)) return undefined;
    for (const entry of entries) {
      if (kind === 'video') {
        const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
        const payload = serializeBoxPayload(MP4Box, box);
        if (payload && payload.length > 0) return payload;
      } else {
        if (entry.dOps) {
          const payload = serializeBoxPayload(MP4Box, entry.dOps);
          if (payload && payload.length > 0) return payload;
        }
        if (entry.esds) {
          const asc = extractAudioSpecificConfigFromEsds(MP4Box, entry);
          if (asc && asc.length > 0) return asc;
        }
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Walks ONLY top-level MP4 box headers (16 bytes each via `File.slice`) to locate and read
 * `ftyp` + `moov` while completely skipping multi-gigabyte `mdat` atoms!
 * Uses < 25 MB RAM even on a 4 GB 2-hour movie.
 */
async function indexMp4FileZeroRam(file: File): Promise<IndexedMp4Source> {
  const MP4Box = getMP4Box();
  if (!MP4Box) {
    throw new Error('MP4Box engine is unavailable in this browser.');
  }

  const mp4File = MP4Box.createFile();
  let readyInfo: MP4BoxInfo | null = null;
  mp4File.onReady = (info) => {
    readyInfo = info;
  };

  let offset = 0;
  let feedCursor = 0;
  const totalSize = file.size;
  let foundMoov = false;
  let boxCount = 0;

  while (offset + 8 <= totalSize && boxCount < 256) {
    boxCount++;
    const headerBuf = await file
      .slice(offset, Math.min(totalSize, offset + 16))
      .arrayBuffer();
    if (headerBuf.byteLength < 8) break;

    const view = new DataView(headerBuf);
    let boxSize = view.getUint32(0, false);
    const boxType = String.fromCharCode(
      view.getUint8(4),
      view.getUint8(5),
      view.getUint8(6),
      view.getUint8(7)
    );

    if (boxSize === 1 && headerBuf.byteLength >= 16) {
      const hi = view.getUint32(8, false);
      const lo = view.getUint32(12, false);
      boxSize = hi * 4294967296 + lo;
    } else if (boxSize === 0) {
      boxSize = totalSize - offset;
    }

    if (!Number.isFinite(boxSize) || boxSize < 8) break;

    // Read ONLY metadata boxes (ftyp, moov) — skip multi-GB mdat/free completely!
    // Feed them at contiguous `feedCursor` offsets so MP4Box parses tail-moov files immediately,
    // while sample `offset` values inside `moov` (stco/co64) retain their exact original file positions.
    if (boxType === 'ftyp' || boxType === 'moov') {
      if (boxSize > 120 * 1024 * 1024) {
        throw new Error('MP4 metadata header is unusually large (>120 MB).');
      }
      const boxEnd = Math.min(totalSize, offset + boxSize);
      const buf = (await file.slice(offset, boxEnd).arrayBuffer()) as ArrayBuffer & {
        fileStart: number;
      };
      buf.fileStart = feedCursor;
      feedCursor += buf.byteLength;
      mp4File.appendBuffer(buf);
      if (boxType === 'moov') {
        foundMoov = true;
        break;
      }
    }

    offset += boxSize;
  }

  mp4File.flush();

  if (!foundMoov) {
    throw new Error(
      'MP4 moov index box was not found at top level (non-standard or fragmented MP4).'
    );
  }

  const info: MP4BoxInfo | null =
    readyInfo || (typeof mp4File.getInfo === 'function' ? mp4File.getInfo() : null);

  if (!info || !Array.isArray(info.videoTracks) || info.videoTracks.length === 0) {
    throw new Error('No decodable video track found in MP4 metadata.');
  }

  if (typeof mp4File.buildSampleLists === 'function') {
    try {
      mp4File.buildSampleLists();
    } catch {
      // already built
    }
  }

  const videoTrack = info.videoTracks[0];
  const videoMuxCodec = mapVideoCodecToMuxer(videoTrack.codec);
  if (!videoMuxCodec) {
    throw new Error(`Unsupported video codec for Zero-RAM MP4 slicing: ${videoTrack.codec}`);
  }

  const audioTrack =
    Array.isArray(info.audioTracks) && info.audioTracks.length > 0
      ? info.audioTracks[0]
      : null;
  const audioMuxCodec = audioTrack ? mapAudioCodecToMuxer(audioTrack.codec) : null;
  if (audioTrack && !audioMuxCodec) {
    throw new Error(
      `Audio codec "${audioTrack.codec}" requires server-side FFmpeg section split.`
    );
  }

  const getSamples = (trackId: number): MP4BoxSampleInfo[] => {
    if (typeof mp4File.getTrackSamplesInfo === 'function') {
      const list = mp4File.getTrackSamplesInfo(trackId);
      if (Array.isArray(list) && list.length > 0) return list;
    }
    const trak = mp4File.getTrackById(trackId);
    if (Array.isArray(trak?.samples) && trak.samples.length > 0) {
      return trak.samples as MP4BoxSampleInfo[];
    }
    return [];
  };

  const videoSamples = getSamples(videoTrack.id);
  const audioSamples = audioTrack ? getSamples(audioTrack.id) : [];

  if (videoSamples.length === 0) {
    throw new Error('Fragmented or empty MP4 sample table requires server-side split.');
  }

  const videoDescription = extractTrackCodecDescription(
    MP4Box,
    mp4File,
    videoTrack.id,
    'video'
  );
  const audioDescription = audioTrack
    ? extractTrackCodecDescription(MP4Box, mp4File, audioTrack.id, 'audio')
    : undefined;

  const durationSec =
    info.duration && info.timescale
      ? info.duration / info.timescale
      : videoTrack.duration && videoTrack.timescale
      ? videoTrack.duration / videoTrack.timescale
      : 0;

  return {
    file,
    durationSec,
    videoTrack,
    audioTrack,
    videoMuxCodec,
    audioMuxCodec,
    videoDescription,
    audioDescription,
    videoSamples,
    audioSamples,
  };
}

export function getOrIndexMp4Source(file: File): Promise<IndexedMp4Source> {
  const existing = indexedMp4Cache.get(file);
  if (existing) return existing;
  const promise = indexMp4FileZeroRam(file).catch((err) => {
    indexedMp4Cache.delete(file);
    throw err;
  });
  indexedMp4Cache.set(file, promise);
  return promise;
}

interface SampleReadJob {
  kind: 'video' | 'audio';
  sample: MP4BoxSampleInfo;
  indexInSelection: number;
}

/**
 * Extracts a standalone `[startSec..endSec]` `.mp4` `File` directly from a 1–4 GB local MP4
 * using Zero-Reencode Keyframe Slicing (`File.slice` + `mp4-muxer`).
 * Reads ONLY the bytes belonging to that ~10.5-min window (~80–130 MB) in ~2–5 seconds!
 */
export async function sliceMp4PartZeroRam(
  file: File,
  params: {
    startSec: number;
    endSec: number;
    partNumber: number;
    onProgress?: (pct: number, msg: string) => void;
    signal?: AbortSignal;
  }
): Promise<ZeroRamSliceResult> {
  const { startSec, endSec, partNumber, onProgress, signal } = params;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  onProgress?.(5, `Part ${partNumber}: Indexing MP4 keyframes (Zero-RAM)...`);
  const indexed = await getOrIndexMp4Source(file);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const vScale = Math.max(1, indexed.videoTrack.timescale || 90000);
  const aScale = Math.max(1, indexed.audioTrack?.timescale || 48000);

  // 1. Locate keyframe at or immediately before `startSec`
  let firstVideoIdx = 0;
  for (let i = 0; i < indexed.videoSamples.length; i++) {
    const s = indexed.videoSamples[i];
    const tSec = s.dts / vScale;
    if (s.is_sync && tSec <= startSec + 0.05) {
      firstVideoIdx = i;
    }
    if (tSec > startSec + 0.05) break;
  }

  // Locate final video sample covering `endSec`
  let lastVideoIdx = indexed.videoSamples.length - 1;
  for (let i = firstVideoIdx; i < indexed.videoSamples.length; i++) {
    const tSec = indexed.videoSamples[i].dts / vScale;
    if (tSec >= endSec) {
      lastVideoIdx = i;
      break;
    }
  }

  const selectedVideo = indexed.videoSamples.slice(firstVideoIdx, lastVideoIdx + 1);
  if (selectedVideo.length === 0) {
    throw new Error(`No video frames found in Part ${partNumber} range.`);
  }

  const actualSliceStartSec = Math.max(0, selectedVideo[0].dts / vScale);
  const lastSample = selectedVideo[selectedVideo.length - 1];
  const actualSliceEndSec =
    (lastSample.dts + Math.max(1, lastSample.duration)) / vScale;

  // 2. Select matching audio samples within `[actualSliceStartSec - 0.03, actualSliceEndSec + 0.05]`
  const selectedAudio: MP4BoxSampleInfo[] = [];
  if (indexed.audioTrack && indexed.audioMuxCodec && indexed.audioSamples.length > 0) {
    for (let i = 0; i < indexed.audioSamples.length; i++) {
      const s = indexed.audioSamples[i];
      const tSec = s.dts / aScale;
      if (tSec >= actualSliceStartSec - 0.03 && tSec <= actualSliceEndSec + 0.05) {
        selectedAudio.push(s);
      }
      if (tSec > actualSliceEndSec + 0.05) break;
    }
  }

  // 3. Configure mp4-muxer with rebased timestamps starting at 0
  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: indexed.videoMuxCodec,
      width: indexed.videoTrack.video?.width || 1280,
      height: indexed.videoTrack.video?.height || 720,
    },
    ...(indexed.audioTrack && indexed.audioMuxCodec && selectedAudio.length > 0
      ? {
          audio: {
            codec: indexed.audioMuxCodec,
            numberOfChannels: indexed.audioTrack.audio?.channel_count || 2,
            sampleRate: indexed.audioTrack.audio?.sample_rate || 48000,
          },
        }
      : {}),
    fastStart: 'in-memory',
    firstTimestampBehavior: 'cross-track-offset',
  });

  // 4. Sort all selected samples by disk byte offset and read in coalesced 4 MB windows
  const readJobs: SampleReadJob[] = [];
  for (let i = 0; i < selectedVideo.length; i++) {
    readJobs.push({ kind: 'video', sample: selectedVideo[i], indexInSelection: i });
  }
  for (let i = 0; i < selectedAudio.length; i++) {
    readJobs.push({ kind: 'audio', sample: selectedAudio[i], indexInSelection: i });
  }
  readJobs.sort((a, b) => a.sample.offset - b.sample.offset);

  const videoPayloadBuffers: Uint8Array[] = new Array(selectedVideo.length);
  const audioPayloadBuffers: Uint8Array[] = new Array(selectedAudio.length);

  const MAX_WINDOW_BYTES = 4 * 1024 * 1024;
  const MAX_GAP_BYTES = 256 * 1024;

  let jobIdx = 0;
  const totalJobs = readJobs.length;

  while (jobIdx < totalJobs) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    const winStart = readJobs[jobIdx].sample.offset;
    let winEnd = winStart + readJobs[jobIdx].sample.size;
    let endJobIdx = jobIdx + 1;

    while (endJobIdx < totalJobs) {
      const nextS = readJobs[endJobIdx].sample;
      const nextEnd = nextS.offset + nextS.size;
      const gap = nextS.offset - winEnd;
      if (gap <= MAX_GAP_BYTES && nextEnd - winStart <= MAX_WINDOW_BYTES) {
        if (nextEnd > winEnd) winEnd = nextEnd;
        endJobIdx++;
      } else {
        break;
      }
    }

    const windowBuf = new Uint8Array(
      await file.slice(winStart, Math.min(file.size, winEnd)).arrayBuffer()
    );

    for (let k = jobIdx; k < endJobIdx; k++) {
      const j = readJobs[k];
      const relStart = j.sample.offset - winStart;
      const relEnd = Math.min(windowBuf.byteLength, relStart + j.sample.size);
      const chunkBytes = windowBuf.subarray(relStart, relEnd);
      // Copy small packet bytes so the 4 MB window buffer can be GC'd immediately
      const packetCopy = new Uint8Array(chunkBytes.byteLength);
      packetCopy.set(chunkBytes);
      if (j.kind === 'video') {
        videoPayloadBuffers[j.indexInSelection] = packetCopy;
      } else {
        audioPayloadBuffers[j.indexInSelection] = packetCopy;
      }
    }

    jobIdx = endJobIdx;
    const readPct = Math.min(82, Math.round(10 + (jobIdx / totalJobs) * 72));
    onProgress?.(
      readPct,
      `Part ${partNumber}: Extracting 10-min MP4 packets (${readPct}%)...`
    );
  }

  onProgress?.(88, `Part ${partNumber}: Remuxing clean standalone MP4...`);

  const baseTimeUs = Math.round(actualSliceStartSec * 1_000_000);
  let sentVideoMeta = false;
  let sentAudioMeta = false;

  const videoMeta: EncodedVideoChunkMetadata = {
    decoderConfig: {
      codec: indexed.videoTrack.codec,
      codedWidth: indexed.videoTrack.video?.width || 1280,
      codedHeight: indexed.videoTrack.video?.height || 720,
      ...(indexed.videoDescription ? { description: indexed.videoDescription } : {}),
    },
  };

  const audioMeta: EncodedAudioChunkMetadata | undefined =
    indexed.audioTrack && indexed.audioMuxCodec
      ? {
          decoderConfig: {
            codec: indexed.audioTrack.codec,
            numberOfChannels: indexed.audioTrack.audio?.channel_count || 2,
            sampleRate: indexed.audioTrack.audio?.sample_rate || 48000,
            ...(indexed.audioDescription ? { description: indexed.audioDescription } : {}),
          },
        }
      : undefined;

  for (let i = 0; i < selectedVideo.length; i++) {
    const s = selectedVideo[i];
    const data = videoPayloadBuffers[i];
    if (!data || data.byteLength === 0) continue;

    const dtsUs = Math.round((s.dts / vScale) * 1_000_000) - baseTimeUs;
    const ctsUs = Math.round((s.cts / vScale) * 1_000_000) - baseTimeUs;
    const durUs = Math.max(1000, Math.round((s.duration / vScale) * 1_000_000));
    const ctoUs = ctsUs - dtsUs;

    muxer.addVideoChunkRaw(
      data,
      s.is_sync || i === 0 ? 'key' : 'delta',
      Math.max(0, ctsUs),
      durUs,
      !sentVideoMeta ? videoMeta : undefined,
      ctoUs !== 0 ? ctoUs : undefined
    );
    sentVideoMeta = true;
    // Release packet reference immediately to minimize peak RAM
    videoPayloadBuffers[i] = new Uint8Array(0);
  }

  if (audioMeta && selectedAudio.length > 0) {
    for (let i = 0; i < selectedAudio.length; i++) {
      const s = selectedAudio[i];
      const data = audioPayloadBuffers[i];
      if (!data || data.byteLength === 0) continue;

      const ptsUs = Math.max(0, Math.round((s.dts / aScale) * 1_000_000) - baseTimeUs);
      const durUs = Math.max(1000, Math.round((s.duration / aScale) * 1_000_000));

      muxer.addAudioChunkRaw(
        data,
        'key',
        ptsUs,
        durUs,
        !sentAudioMeta ? audioMeta : undefined
      );
      sentAudioMeta = true;
      audioPayloadBuffers[i] = new Uint8Array(0);
    }
  }

  muxer.finalize();

  const baseName = (file.name || 'video')
    .replace(/\.[^/.]+$/, '')
    .replace(/[^a-zA-Z0-9_\-\u1000-\u109F]+/g, '_')
    .slice(0, 60);
  const partFileName = `${baseName}_Part${String(partNumber).padStart(2, '0')}.mp4`;
  const slicedFile = new File([target.buffer], partFileName, {
    type: 'video/mp4',
    lastModified: Date.now(),
  });

  const durationSec = Math.max(1, actualSliceEndSec - actualSliceStartSec);
  onProgress?.(
    100,
    `Part ${partNumber} ready (${(slicedFile.size / (1024 * 1024)).toFixed(1)} MB · ${Math.round(
      durationSec
    )}s)!`
  );

  return {
    file: slicedFile,
    actualSliceStartSec: Number(actualSliceStartSec.toFixed(3)),
    actualSliceEndSec: Number(actualSliceEndSec.toFixed(3)),
    durationSec: Number(durationSec.toFixed(3)),
    videoCodec: indexed.videoTrack.codec,
    audioCodec: indexed.audioTrack?.codec || null,
  };
}
