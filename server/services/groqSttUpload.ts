import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileAsync } from '../shared.ts';

const GROQ_TRANSCRIPTION_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';

export interface GroqCurlTranscribeParams {
  audioBuffer: Buffer;
  filename: string;
  model: string;
  apiKey: string;
  temperature: string;
  language?: string;
  prompt?: string;
  timeoutMs: number;
}

export interface GroqCurlTranscribeResult {
  ok: boolean;
  status: number;
  bodyText: string;
  transport: 'curl';
}

/**
 * Reliable multipart upload for Groq Whisper on Windows (avoids undici FormData file quirks).
 */
export async function transcribeGroqAudioViaCurl(
  params: GroqCurlTranscribeParams
): Promise<GroqCurlTranscribeResult> {
  const tmpPath = path.join(
    os.tmpdir(),
    `mm-groq-stt-${Date.now()}_${crypto.randomBytes(6).toString('hex')}.mp3`
  );
  fs.writeFileSync(tmpPath, params.audioBuffer);

  const safeFilename =
    params.filename?.trim() && params.filename.toLowerCase().endsWith('.mp3')
      ? params.filename.trim()
      : 'chunk.mp3';

  const args = [
    '-s',
    '-S',
    '--max-time',
    String(Math.max(15, Math.ceil(params.timeoutMs / 1000))),
    '-w',
    '\nCURL_HTTP_CODE:%{http_code}',
    '-X',
    'POST',
    GROQ_TRANSCRIPTION_URL,
    '-H',
    `Authorization: Bearer ${params.apiKey}`,
    '-F',
    `file=@${tmpPath};filename=${safeFilename};type=audio/mpeg`,
    '-F',
    `model=${params.model}`,
    '-F',
    'response_format=verbose_json',
    '-F',
    'timestamp_granularities[]=segment',
    '-F',
    `temperature=${params.temperature}`,
  ];

  const cleanLang = (params.language || '').trim().toLowerCase();
  if (/^[a-z]{2}$/.test(cleanLang)) {
    args.push('-F', `language=${cleanLang}`);
  }
  if (params.prompt?.trim()) {
    args.push('-F', `prompt=${params.prompt.trim().slice(0, 200)}`);
  }

  try {
    const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
    const { stdout } = await execFileAsync(curlBin, args, {
      timeout: params.timeoutMs + 5_000,
      maxBuffer: 25 * 1024 * 1024,
    });
    const raw = String(stdout || '');
    const marker = '\nCURL_HTTP_CODE:';
    const markerIdx = raw.lastIndexOf(marker);
    const bodyText = markerIdx >= 0 ? raw.slice(0, markerIdx) : raw;
    const status = markerIdx >= 0 ? Number(raw.slice(markerIdx + marker.length).trim()) : 0;
    const httpStatus = Number.isFinite(status) && status > 0 ? status : 502;
    return {
      ok: httpStatus >= 200 && httpStatus < 300,
      status: httpStatus,
      bodyText,
      transport: 'curl',
    };
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}