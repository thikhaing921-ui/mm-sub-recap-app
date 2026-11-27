import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import type { RecapDeliveryStyle, RecapVoiceId } from '../../src/types/recap';

const execFileAsync = promisify(execFile);

export const SUPPORTED_RECAP_VOICES: readonly RecapVoiceId[] = [
  'my-MM-ThihaNeural',
  'my-MM-NilarNeural',
] as const;

export const ENERGETIC_MASTER_AUDIO_FILTER =
  'highpass=f=85,treble=g=2.5:f=4000,acompressor=threshold=-18dB:ratio=2.5:attack=10:release=120,loudnorm=I=-15:TP=-1.5:LRA=9';

export interface SynthesizeSegmentOptions {
  text: string;
  voice: RecapVoiceId;
  /** Speech speed multiplier from 1.1 to 1.5 (mapped to +10% .. +50%) */
  speed: number;
  deliveryStyle: RecapDeliveryStyle;
  outputDir: string;
  filePrefix: string;
  /** When true, appends +0.45s safety end-padding so the final word is never cut off */
  isFinalSegment?: boolean;
  /**
   * When true (Recap Render Turbo mode):
   * - Outputs uncompressed 24kHz mono PCM WAV after silence-trim + micro-breath pad only
   * - Defers heavy EQ/compressor/loudnorm to a single master pass on the concatenated voice track
   * - Reads sample-exact duration directly from the WAV header in <0.1ms (zero ffprobe spawn!)
   */
  fastWavForMasterPass?: boolean;
}

export interface SynthesizeSegmentResult {
  audioFilePath: string;
  durationSec: number;
}

/**
 * Sanitizes text for Edge-TTS SSML <prosody> injection:
 * - Strips invisible zero-width characters and XML control characters
 * - Strips any artificial <break> tags and collapses repeated Burmese punctuation (၊ / ။)
 *   so Edge-TTS flows smoothly within each atomic beat without mid-sentence stalls.
 */
function escapeXmlForSsml(raw: string): string {
  return (raw || '')
    .replace(/<break[^>]*\/?>/gi, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .replace(/[၊]{2,}/g, '၊')
    .replace(/[။]{2,}/g, '။')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Maps numeric speed multiplier (1.1x – 1.5x) to Edge-TTS SSML rate percentage string (+10% – +50%).
 */
export function mapSpeedToSsmlRate(speed: number): {
  clampedSpeed: number;
  ssmlRate: string;
} {
  const numeric = Number.isFinite(speed) ? speed : 1.2;
  const clampedSpeed = Math.max(
    1.1,
    Math.min(1.5, Math.round(numeric * 20) / 20)
  );
  const pct = Math.round((clampedSpeed - 1.0) * 100);
  return {
    clampedSpeed,
    ssmlRate: `+${pct}%`,
  };
}

/**
 * Maps deliveryStyle ('energetic' | 'natural') to Edge-TTS SSML pitch & volume prosody parameters.
 */
export function resolveProsodyForStyle(
  speed: number,
  deliveryStyle: RecapDeliveryStyle
): {
  rate: string;
  pitch: string;
  volume: string;
} {
  const { ssmlRate } = mapSpeedToSsmlRate(speed);
  if (deliveryStyle === 'energetic') {
    return {
      rate: ssmlRate,
      pitch: '+5Hz',
      volume: '+8%',
    };
  }
  return {
    rate: ssmlRate,
    pitch: '+0Hz',
    volume: '+0%',
  };
}

/**
 * Probes exact audio/video duration in seconds using native `ffprobe`.
 */
export async function probeMediaDurationSec(
  filePath: string,
  fallbackSec: number = 3.0
): Promise<number> {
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
        filePath,
      ],
      { timeout: 15_000 }
    );
    const parsed = parseFloat(String(stdout || '').trim());
    if (Number.isFinite(parsed) && parsed > 0.05) {
      return Number(parsed.toFixed(3));
    }
  } catch {
    // Fall back to default duration
  }
  return fallbackSec;
}

/**
 * Synthesizes raw MP3 bytes via Pure Node.js `msedge-tts` WebSocket client with a strict
 * 15-second hard timeout per attempt so a stalled WebSocket never hangs the render pipeline.
 */
async function synthesizeRawEdgeTtsMp3(params: {
  text: string;
  voice: RecapVoiceId;
  speed: number;
  deliveryStyle: RecapDeliveryStyle;
  rawOutputPath: string;
}): Promise<void> {
  const { text, voice, speed, deliveryStyle, rawOutputPath } = params;
  const cleanVoice: RecapVoiceId = SUPPORTED_RECAP_VOICES.includes(voice)
    ? voice
    : 'my-MM-ThihaNeural';
  const escapedText = escapeXmlForSsml(text) || 'ဆက်လက်ကြည့်ရှုကြရအောင်ပါ။';
  const prosody = resolveProsodyForStyle(speed, deliveryStyle);

  let lastError: unknown = null;

  for (let attempt = 1; attempt <= 3; attempt++) {
    const tts = new MsEdgeTTS({
      connectionTimeoutMs: 10_000,
      synthesisTimeoutMs: 15_000,
    });
    let hardTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        (async () => {
          await tts.setMetadata(
            cleanVoice,
            OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3
          );

          const { audioStream } = tts.toStream(escapedText, {
            rate: prosody.rate,
            pitch: prosody.pitch,
            volume: prosody.volume,
          });

          const chunks: Buffer[] = [];
          await new Promise<void>((resolve, reject) => {
            audioStream.on('data', (chunk: Buffer | Uint8Array) => {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            });
            audioStream.on('close', () => resolve());
            audioStream.on('end', () => resolve());
            audioStream.on('error', (err) => reject(err));
          });

          const combined = Buffer.concat(chunks);
          if (combined.length < 128) {
            throw new Error('Edge-TTS returned empty audio stream.');
          }

          await fs.promises.writeFile(rawOutputPath, combined);
        })(),
        new Promise<never>((_, reject) => {
          hardTimer = setTimeout(
            () => reject(new Error('Edge-TTS hard timeout after 16s')),
            16_000
          );
        }),
      ]);
      return;
    } catch (err) {
      lastError = err;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    } finally {
      if (hardTimer) clearTimeout(hardTimer);
      try {
        tts.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  // Fallback safeguard: generate a valid silent MP3 matching the estimated spoken duration
  // so a transient Edge-TTS failure on 1 line never crashes the entire video render
  const estDurationSec = Math.max(
    2.2,
    Math.min(10.0, Number(((text || '').length * 0.065).toFixed(2)))
  );
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=24000:cl=mono',
        '-t',
        String(estDurationSec),
        '-c:a',
        'libmp3lame',
        '-b:a',
        '128k',
        rawOutputPath,
      ],
      { timeout: 10_000 }
    );
    return;
  } catch {
    throw new Error(
      `Edge-TTS synthesis failed after 3 attempts: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`
    );
  }
}

/**
 * Post-processes raw Edge-TTS MP3 via Native FFmpeg:
 * 1. Trims dead leading/trailing silence safely (`-40dB` threshold with `0.06s` tail guard so soft Burmese trailing consonants are never clipped)
 * 2. Applies Energetic broadcast EQ + gentle compression + loudness normalization (`-15 LUFS`) when `deliveryStyle === 'energetic'`
 * 3. Appends a crisp `140ms` (`0.14s`) micro-breath silence ONLY between beats, or **`+0.45s` safety end-padding** (`apad=pad_dur=0.45`) on the final beat
 * 4. Probes exact polished duration ($T_{\text{audio}}$) via `ffprobe`.
 */
/**
 * Reads exact duration from a standard PCM WAV file header (RIFF/fmt/data chunks) in <0.1ms
 * without spawning an external `ffprobe` child process.
 */
async function readExactWavDurationSec(wavPath: string): Promise<number> {
  try {
    const fd = await fs.promises.open(wavPath, 'r');
    try {
      const headerBuf = Buffer.alloc(512);
      const { bytesRead } = await fd.read(headerBuf, 0, headerBuf.length, 0);
      if (bytesRead < 44) return 0;
      if (
        headerBuf.toString('ascii', 0, 4) !== 'RIFF' ||
        headerBuf.toString('ascii', 8, 12) !== 'WAVE'
      ) {
        return 0;
      }

      let byteRate = 0;
      let dataSize = 0;
      let offset = 12;
      while (offset + 8 <= bytesRead) {
        const chunkId = headerBuf.toString('ascii', offset, offset + 4);
        const chunkSize = headerBuf.readUInt32LE(offset + 4);
        if (chunkId === 'fmt ' && offset + 20 <= bytesRead) {
          byteRate = headerBuf.readUInt32LE(offset + 16);
        } else if (chunkId === 'data') {
          dataSize = chunkSize;
          break;
        }
        offset += 8 + chunkSize + (chunkSize % 2);
      }

      if (byteRate > 0 && dataSize > 0) {
        return Number((dataSize / byteRate).toFixed(4));
      }
    } finally {
      await fd.close();
    }
  } catch {
    // Fall back to ffprobe below
  }
  return 0;
}

export async function synthesizeAndPolishRecapSegment(
  options: SynthesizeSegmentOptions
): Promise<SynthesizeSegmentResult> {
  const {
    text,
    voice,
    speed,
    deliveryStyle,
    outputDir,
    filePrefix,
    isFinalSegment = false,
    fastWavForMasterPass = false,
  } = options;

  const rawMp3Path = path.join(outputDir, `${filePrefix}_raw.mp3`);
  const polishedPath = path.join(
    outputDir,
    fastWavForMasterPass ? `${filePrefix}_polished.wav` : `${filePrefix}_polished.mp3`
  );

  await synthesizeRawEdgeTtsMp3({
    text,
    voice,
    speed,
    deliveryStyle,
    rawOutputPath: rawMp3Path,
  });

  // Safety tail padding: +0.45s on final beat so last word is never cut off; +0.14s (140ms) micro-breath between beats
  const padDurSec = isFinalSegment ? '0.45' : '0.14';

  const silenceTrimChain =
    'silenceremove=start_periods=1:start_silence=0.04:start_threshold=-40dB,areverse,silenceremove=start_periods=1:start_silence=0.06:start_threshold=-40dB,areverse';

  const fullAudioFilter = fastWavForMasterPass
    ? `${silenceTrimChain},apad=pad_dur=${padDurSec}`
    : deliveryStyle === 'energetic'
    ? `${silenceTrimChain},${ENERGETIC_MASTER_AUDIO_FILTER},apad=pad_dur=${padDurSec}`
    : `${silenceTrimChain},apad=pad_dur=${padDurSec}`;

  const codecArgs = fastWavForMasterPass
    ? ['-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le']
    : ['-ar', '24000', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k'];

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-y',
        '-threads',
        '1',
        '-i',
        rawMp3Path,
        '-af',
        fullAudioFilter,
        ...codecArgs,
        polishedPath,
      ],
      { timeout: 25_000 }
    );
  } catch {
    // Fallback if silence trim empties an extremely short interjection: apply pad without reverse trim
    const fallbackFilter = fastWavForMasterPass
      ? `apad=pad_dur=${padDurSec}`
      : deliveryStyle === 'energetic'
      ? `${ENERGETIC_MASTER_AUDIO_FILTER},apad=pad_dur=${padDurSec}`
      : `apad=pad_dur=${padDurSec}`;
    try {
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-threads',
          '1',
          '-i',
          rawMp3Path,
          '-af',
          fallbackFilter,
          ...codecArgs,
          polishedPath,
        ],
        { timeout: 25_000 }
      );
    } catch {
      if (fastWavForMasterPass) {
        // Convert raw MP3 straight to PCM WAV so concat demuxer sees uniform WAV streams
        await execFileAsync(
          'ffmpeg',
          ['-y', '-threads', '1', '-i', rawMp3Path, ...codecArgs, polishedPath],
          { timeout: 15_000 }
        ).catch(async () => {
          await fs.promises.copyFile(rawMp3Path, polishedPath);
        });
      } else {
        await fs.promises.copyFile(rawMp3Path, polishedPath);
      }
    }
  }

  // Delete rawMp3Path immediately to save /tmp (tmpfs RAM)
  await fs.promises.unlink(rawMp3Path).catch(() => {});

  // Read sample-exact duration directly from WAV header (zero ffprobe spawn!) when in Turbo WAV mode
  let durationSec = fastWavForMasterPass
    ? await readExactWavDurationSec(polishedPath)
    : 0;
  if (durationSec < 0.2) {
    durationSec = await probeMediaDurationSec(polishedPath, 0);
  }
  if (durationSec < 0.2) {
    durationSec = 2.5;
  }

  return {
    audioFilePath: polishedPath,
    durationSec: Math.max(0.4, durationSec),
  };
}
