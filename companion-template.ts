import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const RENDER_ABORTED_MSG = 'RENDER_ABORTED';

function spawnFfmpegAndWait(
  ffArgs: string[],
  options: { abortSignal?: AbortSignal; timeoutMs: number; maxBuffer: number }
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ffArgs, { windowsHide: true });
    let stderr = '';
    let stderrBytes = 0;
    let timedOut = false;
    let abortedBySignal = false;

    const onAbort = () => {
      if (abortedBySignal) return;
      abortedBySignal = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(RENDER_ABORTED_MSG));
    };

    if (options.abortSignal) {
      if (options.abortSignal.aborted) {
        onAbort();
        return;
      }
      options.abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`FFmpeg timed out after ${options.timeoutMs}ms`));
    }, options.timeoutMs);

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const piece = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const pieceBytes = Buffer.byteLength(piece, 'utf8');
      if (stderrBytes + pieceBytes <= options.maxBuffer) {
        stderr += piece;
        stderrBytes += pieceBytes;
      } else if (stderrBytes < options.maxBuffer) {
        const remain = options.maxBuffer - stderrBytes;
        stderr += piece.slice(0, remain);
        stderrBytes = options.maxBuffer;
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (options.abortSignal) {
        options.abortSignal.removeEventListener('abort', onAbort);
      }
      if (abortedBySignal) return;
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (options.abortSignal) {
        options.abortSignal.removeEventListener('abort', onAbort);
      }
      if (abortedBySignal) return;
      if (timedOut) return;
      if (code === 0) {
        resolve();
        return;
      }
      const err = new Error(stderr.trim() || `FFmpeg exited with code ${String(code)}`) as Error & {
        code?: number | null;
        stderr?: string;
      };
      err.code = code;
      err.stderr = stderr;
      reject(err);
    });
  });
}

export type SupportedBrowserCookieSource =
  | 'none'
  | 'chrome'
  | 'edge'
  | 'brave'
  | 'firefox'
  | 'safari'
  | 'chromium'
  | 'opera'
  | 'vivaldi';

const ALLOWED_BROWSERS = new Set<string>([
  'chrome',
  'edge',
  'brave',
  'firefox',
  'safari',
  'chromium',
  'opera',
  'vivaldi',
]);

export function sanitizeBrowserCookieSource(raw?: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  if (!clean || clean === 'none') return null;
  // Allow optional profile suffix like "chrome:Default" or "chrome:Profile 1"
  const browserPart = clean.split(':')[0].trim();
  if (!ALLOWED_BROWSERS.has(browserPart)) return null;
  return raw.trim();
}

export const YTDLP_WINDOWS_COOKIE_LOCK_RE =
  /Could not copy.*cookie database|DPAPI|Failed to decrypt|cookie.*locked/i;

export const YTDLP_WINDOWS_COOKIE_LOCK_USER_MESSAGE =
  'Windows က Chrome/Edge cookie database ကို ဖတ်မရပါ (DPAPI သို့မဟုတ် ဖိုင်သော့ထား) — Settings တွင် Browser Cookie ကို None ထားပြီး cookies.txt ကို paste/upload လုပ်ပါ (သို့မဟုတ် Firefox ကို ရွေးပါ)။';

export function mapYtDlpWindowsCookieLockError(raw: string): string | null {
  if (!raw || !YTDLP_WINDOWS_COOKIE_LOCK_RE.test(raw)) return null;
  return YTDLP_WINDOWS_COOKIE_LOCK_USER_MESSAGE;
}

let cachedFfmpegCaps: {
  hasNativeFfmpeg: boolean;
  ffmpegVersion: string;
  hardwareEncoder: string;
} | null = null;

export async function detectNativeFfmpegCapabilities(): Promise<{
  hasNativeFfmpeg: boolean;
  ffmpegVersion: string;
  hardwareEncoder: string;
}> {
  if (cachedFfmpegCaps) return cachedFfmpegCaps;

  try {
    const { stdout } = await execFileAsync('ffmpeg', ['-version'], { timeout: 6000 });
    const firstLine = (stdout.split(/\r?\n/)[0] || 'ffmpeg').trim();

    let hardwareEncoder = 'libx264 (Multi-Core CPU 8x-12x)';
    try {
      const { stdout: encOut } = await execFileAsync('ffmpeg', ['-hide_banner', '-encoders'], {
        timeout: 6000,
      });
      if (os.platform() === 'darwin' && encOut.includes('h264_videotoolbox')) {
        hardwareEncoder = 'h264_videotoolbox (Apple Silicon GPU 15x)';
      } else if (encOut.includes('h264_nvenc')) {
        hardwareEncoder = 'h264_nvenc (NVIDIA GPU/CPU)';
      }
    } catch {
      // ignore encoder probe error
    }

    cachedFfmpegCaps = {
      hasNativeFfmpeg: true,
      ffmpegVersion: firstLine,
      hardwareEncoder,
    };
    return cachedFfmpegCaps;
  } catch {
    return {
      hasNativeFfmpeg: false,
      ffmpegVersion: '',
      hardwareEncoder: 'none',
    };
  }
}

let cachedFontDir: string | null = null;

/**
 * Ensures Padauk-Bold.ttf is downloaded into a local fonts directory so Native FFmpeg `libass`
 * shapes Myanmar Unicode script with 100% HarfBuzz accuracy.
 */
export async function ensurePadaukFontDir(baseTempDir: string): Promise<string> {
  const fontDir = path.join(baseTempDir, 'fonts');
  const fontPath = path.join(fontDir, 'Padauk-Bold.ttf');
  if (cachedFontDir && fs.existsSync(fontPath) && fs.statSync(fontPath).size > 10000) {
    return cachedFontDir;
  }

  fs.mkdirSync(fontDir, { recursive: true });
  if (!fs.existsSync(fontPath) || fs.statSync(fontPath).size < 10000) {
    try {
      await execFileAsync(
        'curl',
        [
          '-L',
          '--fail',
          '-sS',
          'https://raw.githubusercontent.com/google/fonts/main/ofl/padauk/Padauk-Bold.ttf',
          '-o',
          fontPath,
        ],
        { timeout: 25000 }
      );
    } catch {
      // Fallback: system fonts will be used if offline
    }
  }

  cachedFontDir = fontDir;
  return fontDir;
}

export interface SubtitleTimeInterval {
  start: number;
  end: number;
}

export interface NativeFfmpegHardsubParams {
  inputVideoPath: string;
  outputVideoPath: string;
  assContent: string;
  fontsDir: string;
  targetWidth: number;
  targetHeight: number;
  fps: number;
  crf: number;
  includeAudio: boolean;
  startTimeSeconds?: number;
  maxDurationSeconds?: number;
  activeSubtitleIntervals?: SubtitleTimeInterval[];
  blurBand?: {
    enabled: boolean;
    x: number;
    y: number;
    w: number;
    h: number;
    lumaRadius: number;
    bgOpacity?: number;
    maskMode?: 'frosted_blur' | 'solid_bar';
  };
  mirrorVideo?: boolean;
  videoZoom?: number;
  branding?: {
    logoPath?: string;
    logoWidthPx: number;
    logoXExpr: string;
    logoYExpr: string;
    logoOpacity: number;
    brandingAssContent?: string;
  };
  abortSignal?: AbortSignal;
}

/**
 * Executes Native FFmpeg (ultrafast libx264) with optional libass `.ass` subtitle burn-in and
 * permanent always-on boxblur + frosted drawbox region masking via `-filter_complex_script`.
 */
export async function runNativeFfmpegHardsub(params: NativeFfmpegHardsubParams): Promise<{
  durationElapsedMs: number;
  encoderUsed: string;
}> {
  const startedAt = Date.now();
  const jobDir = path.dirname(params.outputVideoPath);
  const assPath = path.join(jobDir, 'burnin_subtitles.ass');
  const hasAssDialogues = Boolean(
    params.assContent && /\bDialogue:\s/i.test(params.assContent)
  );
  if (hasAssDialogues) {
    fs.writeFileSync(assPath, params.assContent, 'utf-8');
  }

  const brandingAssPath = path.join(jobDir, 'branding_handle.ass');
  const hasBrandingLogo = Boolean(
    params.branding?.logoPath && fs.existsSync(params.branding.logoPath)
  );
  const hasBrandingAss = Boolean(
    params.branding?.brandingAssContent &&
      /\bDialogue:\s/i.test(params.branding.brandingAssContent)
  );
  if (hasBrandingAss && params.branding?.brandingAssContent) {
    fs.writeFileSync(brandingAssPath, params.branding.brandingAssContent, 'utf-8');
  }

  // Escape path for ffmpeg filter string (handle colons/backslashes/quotes on Windows & Linux)
  const escapeFilterPath = (p: string) =>
    p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");

  const escapedAss = escapeFilterPath(assPath);
  const escapedBrandingAss = escapeFilterPath(brandingAssPath);
  const escapedFontsDir = params.fontsDir ? escapeFilterPath(params.fontsDir) : '';

  const evenW = Math.max(320, Math.round(params.targetWidth / 2) * 2);
  const evenH = Math.max(240, Math.round(params.targetHeight / 2) * 2);

  // Filter order: [0:v] -> hflip (if mirrorVideo) -> centered scale+crop (if videoZoom > 1.0) -> fps -> Mask -> ASS
  const zoom =
    typeof params.videoZoom === 'number' && Number.isFinite(params.videoZoom)
      ? Math.max(1.0, Math.min(1.5, params.videoZoom))
      : 1.0;
  const baseFilters: string[] = [];
  if (params.mirrorVideo) {
    baseFilters.push('hflip');
  }
  if (zoom > 1.001) {
    const zoomW = Math.max(evenW, Math.round((evenW * zoom) / 2) * 2);
    const zoomH = Math.max(evenH, Math.round((evenH * zoom) / 2) * 2);
    baseFilters.push(`scale=${zoomW}:${zoomH}:flags=fast_bilinear`, `crop=${evenW}:${evenH}`);
  } else {
    baseFilters.push(`scale=${evenW}:${evenH}:flags=fast_bilinear`);
  }
  baseFilters.push(`fps=${params.fps}`);

  const baseChain = `[0:v]${baseFilters.join(',')}`;
  const assFilter = hasAssDialogues
    ? escapedFontsDir
      ? `ass=filename='${escapedAss}':fontsdir='${escapedFontsDir}'`
      : `ass=filename='${escapedAss}'`
    : '';

  // Filter order: [0:v] -> hflip -> zoom+crop -> fps -> Blur/Mask -> Subtitle ASS -> Logo PNG -> Channel Name ASS
  const shouldApplyBlurBand = Boolean(params.blurBand && params.blurBand.enabled);

  let preBrandingChain = assFilter
    ? `${baseChain},${assFilter}`
    : `${baseChain}`;

  if (shouldApplyBlurBand && params.blurBand) {
    const bx = Math.max(0, Math.min(evenW - 16, Math.round(params.blurBand.x / 2) * 2));
    const by = Math.max(0, Math.min(evenH - 16, Math.round(params.blurBand.y / 2) * 2));
    const bw = Math.max(16, Math.min(evenW - bx, Math.round(params.blurBand.w / 2) * 2));
    const bh = Math.max(16, Math.min(evenH - by, Math.round(params.blurBand.h / 2) * 2));
    const isSolidBar = params.blurBand.maskMode === 'solid_bar';
    const maxLumaRadius = Math.max(2, Math.min(64, Math.floor(Math.min(bw, bh) / 2) - 1));
    const maxChromaRadius = Math.max(1, Math.floor(Math.min(bw, bh) / 4) - 1);
    const rawRadius = typeof params.blurBand.lumaRadius === 'number' ? params.blurBand.lumaRadius : 12;
    const lumaR = !isSolidBar && rawRadius > 0 ? Math.max(2, Math.min(maxLumaRadius, rawRadius)) : 0;
    const chromaR = lumaR > 0 ? Math.max(1, Math.min(maxChromaRadius, Math.round(lumaR * 0.5))) : 0;
    const rawBgOp =
      typeof params.blurBand.bgOpacity === 'number'
        ? Math.max(0, Math.min(1.0, params.blurBand.bgOpacity))
        : 0;
    const bgOp = isSolidBar ? Math.max(0.95, rawBgOp) : rawBgOp;

    const drawboxClause =
      bgOp > 0.02
        ? `drawbox=x=${bx}:y=${by}:w=${bw}:h=${bh}:color=black@${bgOp.toFixed(2)}:t=fill`
        : '';

    if (lumaR > 0) {
      const postOverlayFilters = [drawboxClause, assFilter].filter(Boolean).join(',');
      const postChain = postOverlayFilters ? `,${postOverlayFilters}` : '';
      preBrandingChain =
        `${baseChain},split=2[base][tmp];` +
        `[tmp]crop=${bw}:${bh}:${bx}:${by},boxblur=luma_radius=${lumaR}:luma_power=2:chroma_radius=${chromaR}:chroma_power=2[blurred];` +
        `[base][blurred]overlay=${bx}:${by}${postChain}`;
    } else if (drawboxClause) {
      const postChain = assFilter ? `,${assFilter}` : '';
      preBrandingChain = `${baseChain},${drawboxClause}${postChain}`;
    }
  }

  let filterComplex = `${preBrandingChain}[vout]`;
  if (hasBrandingLogo || hasBrandingAss) {
    const brandingStages: string[] = [];
    let currentLabel = '[subtitled]';

    if (hasBrandingLogo && params.branding) {
      const logoW = Math.max(24, Math.round(params.branding.logoWidthPx || 120));
      const alpha = Math.max(0.2, Math.min(1.0, params.branding.logoOpacity ?? 0.85)).toFixed(2);
      const logoX = params.branding.logoXExpr || 'W-w-28';
      const logoY = params.branding.logoYExpr || '28';
      const logoOutLabel = hasBrandingAss ? '[post_logo]' : '[vout]';
      brandingStages.push(
        `[1:v]scale=${logoW}:-1:flags=lanczos,format=rgba,colorchannelmixer=aa=${alpha}[logo]`,
        `${currentLabel}[logo]overlay=${logoX}:${logoY}:format=auto:eof_action=repeat${logoOutLabel}`
      );
      currentLabel = logoOutLabel;
    }

    if (hasBrandingAss) {
      const handleAssFilter = escapedFontsDir
        ? `ass=filename='${escapedBrandingAss}':fontsdir='${escapedFontsDir}'`
        : `ass=filename='${escapedBrandingAss}'`;
      brandingStages.push(`${currentLabel}${handleAssFilter}[vout]`);
    }

    filterComplex = [`${preBrandingChain}[subtitled]`, ...brandingStages].join(';');
  }

  const timeArgs: string[] = [];
  if (typeof params.startTimeSeconds === 'number' && params.startTimeSeconds > 0) {
    timeArgs.push('-ss', String(params.startTimeSeconds.toFixed(3)));
  }
  if (typeof params.maxDurationSeconds === 'number' && params.maxDurationSeconds > 0) {
    timeArgs.push('-t', String(params.maxDurationSeconds.toFixed(3)));
  }

  const audioArgs = params.includeAudio
    ? ['-map', '0:a?', '-c:a', 'aac', '-b:a', '128k']
    : ['-an'];

  // Try Apple Silicon hardware encoder on macOS first, otherwise multi-threaded libx264 ultrafast
  const encodersToTry: Array<{ name: string; args: string[] }> = [];
  if (os.platform() === 'darwin') {
    encodersToTry.push({
      name: 'h264_videotoolbox (Hardware GPU)',
      args: ['-c:v', 'h264_videotoolbox', '-b:v', '4500k', '-pix_fmt', 'yuv420p'],
    });
  }
  encodersToTry.push({
    name: 'libx264 (Native Multi-Core Ultrafast)',
    args: [
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      String(params.crf),
      '-pix_fmt',
      'yuv420p',
      '-threads',
      '0',
    ],
  });

  // Use inline `-filter_complex` (universally supported across FFmpeg 4–9; `-filter_complex_script`
  // was removed in FFmpeg 8/9 and causes exit code 2880417800 AVERROR_OPTION_NOT_FOUND).
  const formatExecStderr = (err: unknown): Error => {
    if (err && typeof err === 'object') {
      const rec = err as { stderr?: unknown; message?: unknown; code?: unknown };
      const stderrText = typeof rec.stderr === 'string' ? rec.stderr.trim() : '';
      if (stderrText) {
        const codeTag = rec.code !== undefined && rec.code !== null ? `[exit ${String(rec.code)}] ` : '';
        return new Error(`${codeTag}${stderrText.slice(-1500)}`);
      }
      if (typeof rec.message === 'string' && rec.message.trim()) {
        return new Error(rec.message.trim().slice(-1500));
      }
    }
    return new Error(String(err || 'Native FFmpeg hardsub rendering failed.'));
  };

  const logoInputArgs =
    hasBrandingLogo && params.branding?.logoPath ? ['-i', params.branding.logoPath] : [];

  let lastErr: unknown = null;
  try {
    for (const enc of encodersToTry) {
      try {
        const ffArgs = [
          '-hide_banner',
          '-y',
          ...timeArgs,
          '-i',
          params.inputVideoPath,
          ...logoInputArgs,
          '-filter_complex',
          filterComplex,
          '-map',
          '[vout]',
          ...enc.args,
          ...audioArgs,
          '-movflags',
          '+faststart',
          params.outputVideoPath,
        ];
        await spawnFfmpegAndWait(ffArgs, {
          abortSignal: params.abortSignal,
          timeoutMs: 900000,
          maxBuffer: 25 * 1024 * 1024,
        });
        if (fs.existsSync(params.outputVideoPath) && fs.statSync(params.outputVideoPath).size > 1024) {
          return {
            durationElapsedMs: Date.now() - startedAt,
            encoderUsed: enc.name,
          };
        }
      } catch (err) {
        if (err instanceof Error && err.message === RENDER_ABORTED_MSG) {
          throw err;
        }
        lastErr = formatExecStderr(err);
      }
    }
  } finally {
    for (const tempAss of [assPath, brandingAssPath]) {
      try {
        if (fs.existsSync(tempAss)) fs.unlinkSync(tempAss);
      } catch {
        // ignore cleanup errors; TTL GC sweeps jobDir
      }
    }
  }

  throw lastErr instanceof Error
    ? lastErr
    : new Error('Native FFmpeg hardsub rendering failed.');
}

/**
 * Generates the zero-dependency standalone Node.js Browser Companion script (`mm-subtitle-companion.mjs`)
 * that users can run on their PC (`node mm-subtitle-companion.mjs`) to bridge local `yt-dlp --cookies-from-browser`
 * and Native `ffmpeg` directly with the web app on `http://127.0.0.1:48765`.
 */
export function generateStandaloneCompanionScriptMjs(): string {
  const cookieLockUserMessageJson = JSON.stringify(YTDLP_WINDOWS_COOKIE_LOCK_USER_MESSAGE);
  return `#!/usr/bin/env node
/**
 * ============================================================================
 * Myanmar AI Subtitle Studio — Local Browser Companion Agent (Port 48765)
 * ============================================================================
 * Method 2: Runs on your own PC (Residential IP) with zero npm dependencies!
 * - Uses \`yt-dlp --cookies-from-browser chrome\` (or edge/brave/firefox/safari)
 *   to fetch 1080p/720p YouTube, Bilibili, TikTok, Douyin & Facebook videos
 *   with 0% Bot-Check!
 * - Uses your PC's Native \`ffmpeg\` for 8x–15x Ultra-Fast Hardsub MP4 Rendering!
 *
 * Usage:
 *   node mm-subtitle-companion.mjs
 * ============================================================================
 */

import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const PORT = 48765;
const TEMP_ROOT = path.join(os.tmpdir(), 'mm-subtitle-companion');
fs.mkdirSync(TEMP_ROOT, { recursive: true });

const TEMP_CLEANUP_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const TEMP_MAX_AGE_MS = 60 * 60 * 1000; // 60 minutes (1 hour)
const PRESERVED_TEMP_ENTRIES = new Set(['fonts']);

function cleanupExpiredTempMedia(isStartupRun = false) {
  let cleanedCount = 0;
  try {
    if (!fs.existsSync(TEMP_ROOT)) return 0;
    const now = Date.now();
    const entries = fs.readdirSync(TEMP_ROOT);
    for (const entry of entries) {
      if (PRESERVED_TEMP_ENTRIES.has(entry)) continue;
      const entryPath = path.join(TEMP_ROOT, entry);
      try {
        const stat = fs.statSync(entryPath);
        if (now - stat.mtimeMs > TEMP_MAX_AGE_MS) {
          fs.rmSync(entryPath, { recursive: true, force: true });
          cleanedCount++;
        }
      } catch {
        // Ignore locked, active, or concurrently removed temp items
      }
    }
    if (cleanedCount > 0 || isStartupRun) {
      console.log(
        \`[TempGC] Cleaned \${cleanedCount} expired temp item(s) older than \${Math.round(
          TEMP_MAX_AGE_MS / 60000
        )}m from \${TEMP_ROOT}.\`
      );
    }
  } catch (err) {
    console.warn(\`[TempGC] Temp cleanup skipped due to error: \${err instanceof Error ? err.message : String(err)}\`);
  }
  return cleanedCount;
}

cleanupExpiredTempMedia(true);
const tempCleanupTimer = setInterval(() => {
  cleanupExpiredTempMedia(false);
}, TEMP_CLEANUP_INTERVAL_MS);
if (typeof tempCleanupTimer.unref === 'function') {
  tempCleanupTimer.unref();
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-File-Name');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
}

function sendJson(res, status, payload) {
  setCorsHeaders(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf-8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

const YTDLP_WINDOWS_COOKIE_LOCK_RE = /Could not copy.*cookie database|DPAPI|Failed to decrypt|cookie.*locked/i;
function mapYtDlpWindowsCookieLockError(raw) {
  if (!raw || !YTDLP_WINDOWS_COOKIE_LOCK_RE.test(raw)) return null;
  return ${cookieLockUserMessageJson};
}

function isYouTubeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    return host === 'youtu.be' || host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com');
  } catch {
    return false;
  }
}

const ALLOWED_BROWSER_COOKIES = new Set(['chrome', 'edge', 'brave', 'firefox', 'safari', 'chromium', 'opera', 'vivaldi']);
function resolveBrowserCookieSource(raw) {
  if (!raw || raw === 'none') return null;
  const clean = String(raw).trim().toLowerCase();
  const browserPart = clean.split(':')[0].trim();
  if (!ALLOWED_BROWSER_COOKIES.has(browserPart)) return null;
  return String(raw).trim();
}

function writeNetscapeCookiesFile(jobDir, cookiesText, bilibiliSessdata, targetUrl) {
  const rawCookies = String(cookiesText || '').trim();
  const rawSessdata = String(bilibiliSessdata || '').trim();
  const targetIsYouTube = targetUrl ? isYouTubeUrl(targetUrl) : false;
  if (!rawCookies && (!rawSessdata || targetIsYouTube)) return null;
  const lines = ['# Netscape HTTP Cookie File', '# Generated by Myanmar AI Subtitle Studio'];
  if (rawCookies) {
    const inputLines = rawCookies.split(/\\r?\\n/);
    const looksLikeNetscape = inputLines.some((l) => l.includes('\\t') && l.trim().split('\\t').length >= 6);
    if (looksLikeNetscape) {
      for (const line of inputLines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        if (targetIsYouTube) {
          const domain = trimmed.split('\\t')[0].toLowerCase();
          if (domain.includes('bilibili') || domain.includes('bilivideo')) continue;
        }
        lines.push(trimmed);
      }
    } else {
      const pairs = rawCookies.replace(/^Cookie:\\s*/i, '').split(';').map((p) => p.trim()).filter(Boolean);
      for (const pair of pairs) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx <= 0) continue;
        const name = pair.slice(0, eqIdx).trim();
        const val = pair.slice(eqIdx + 1).trim();
        if (!name || !val) continue;
        if (!targetIsYouTube) {
          lines.push(\`.bilibili.com\\tTRUE\\t/\\tTRUE\\t2147483647\\t\${name}\\t\${val}\`);
        }
        if (targetIsYouTube || !rawSessdata) {
          lines.push(\`.youtube.com\\tTRUE\\t/\\tTRUE\\t2147483647\\t\${name}\\t\${val}\`);
        }
      }
    }
  }
  if (rawSessdata && !targetIsYouTube) {
    const cleanSess = rawSessdata.replace(/^SESSDATA=/i, '').split(';')[0].trim();
    if (cleanSess) {
      lines.push(\`.bilibili.com\\tTRUE\\t/\\tTRUE\\t2147483647\\tSESSDATA\\t\${cleanSess}\`);
    }
  }
  if (lines.length <= 2) return null;
  const cookieFilePath = path.join(jobDir, 'cookies.txt');
  fs.writeFileSync(cookieFilePath, lines.join('\\n') + '\\n', 'utf-8');
  return cookieFilePath;
}

function buildYtDlpCookieArgs(body, workDir, targetUrl) {
  const cookieFilePath = writeNetscapeCookiesFile(workDir, body.cookiesText, body.bilibiliSessdata, targetUrl);
  if (cookieFilePath) {
    return { ytDlpExtraArgs: ['--cookies', cookieFilePath], cookieFilePath };
  }
  const browser = resolveBrowserCookieSource(body.cookiesFromBrowser);
  if (browser) {
    return { ytDlpExtraArgs: ['--cookies-from-browser', browser], cookieFilePath: null };
  }
  return { ytDlpExtraArgs: [], cookieFilePath: null };
}

function describeCookieAuth(ytDlpExtraArgs) {
  if (ytDlpExtraArgs[0] === '--cookies') return 'cookies.txt';
  if (ytDlpExtraArgs[0] === '--cookies-from-browser') return ytDlpExtraArgs[1] || 'browser';
  return 'anonymous';
}

function ytDlpFailureMessage(err) {
  const stderr = err && typeof err === 'object' && err.stderr ? String(err.stderr) : '';
  const msg = err instanceof Error ? err.message : String(err);
  return mapYtDlpWindowsCookieLockError(stderr || msg) || msg;
}

function formatSecToSrtTime(sec) {
  const safe = Math.max(0, sec);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.round((safe - Math.floor(safe)) * 1000);
  return \`\${String(hrs).padStart(2, '0')}:\${String(mins).padStart(2, '0')}:\${String(secs).padStart(2, '0')},\${String(Math.min(999, ms)).padStart(3, '0')}\`;
}

function parseVttTimestampToSec(ts) {
  const clean = ts.trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 3) {
    return parseInt(parts[0], 10) * 3600 + parseInt(parts[1], 10) * 60 + parseFloat(parts[2]);
  }
  if (parts.length === 2) {
    return parseInt(parts[0], 10) * 60 + parseFloat(parts[1]);
  }
  return parseFloat(clean) || 0;
}

function normalizeSubtitleToSrt(rawContent, fileName) {
  const trimmed = (rawContent || '').trim();
  if (!trimmed) return '';
  const lower = (fileName || '').toLowerCase();
  if (lower.endsWith('.bcc') || lower.endsWith('.json') || lower.endsWith('.json3') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed.body) && parsed.body.length > 0) {
        return parsed.body
          .filter((item) => (item.content || '').trim())
          .map((item, i) => \`\${i + 1}\\n\${formatSecToSrtTime(item.from || 0)} --> \${formatSecToSrtTime(item.to || (item.from || 0) + 2)}\\n\${item.content.trim()}\`)
          .join('\\n\\n');
      }
    } catch {}
  }
  const lines = trimmed.replace(/\\r\\n/g, '\\n').split('\\n');
  const cues = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (line.includes('-->')) {
      const arrowParts = line.split('-->');
      const start = parseVttTimestampToSec(arrowParts[0].trim());
      const end = parseVttTimestampToSec(arrowParts[1].trim().split(/\\s+/)[0]);
      i++;
      const textLines = [];
      while (i < lines.length && lines[i].trim() !== '') {
        const cleanLine = lines[i].replace(/<[^>]+>/g, '').trim();
        if (cleanLine && !/^\\d+$/.test(cleanLine)) textLines.push(cleanLine);
        i++;
      }
      const joined = Array.from(new Set(textLines)).join(' ').trim();
      if (joined && end > start + 0.05) {
        const prev = cues[cues.length - 1];
        if (prev && prev.text === joined && Math.abs(prev.end - start) < 0.5) {
          prev.end = Math.max(prev.end, end);
        } else {
          cues.push({ start, end, text: joined });
        }
      }
    } else {
      i++;
    }
  }
  if (cues.length === 0) return trimmed;
  return cues.map((c, idx) => \`\${idx + 1}\\n\${formatSecToSrtTime(c.start)} --> \${formatSecToSrtTime(c.end)}\\n\${c.text}\`).join('\\n\\n');
}

const server = http.createServer(async (req, res) => {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url || '/', \`http://127.0.0.1:\${PORT}\`);
  const pathname = parsedUrl.pathname;

  try {
    if (req.method === 'GET' && pathname === '/api/system/capabilities') {
      let ytDlpVersion = '';
      let ffmpegVersion = '';
      try {
        const { stdout } = await execFileAsync('yt-dlp', ['--version'], { timeout: 5000 });
        ytDlpVersion = stdout.trim();
      } catch {}
      try {
        const { stdout } = await execFileAsync('ffmpeg', ['-version'], { timeout: 5000 });
        ffmpegVersion = (stdout.split(/\\r?\\n/)[0] || '').trim();
      } catch {}

      sendJson(res, 200, {
        status: 'ok',
        mode: 'local_companion',
        port: PORT,
        platform: os.platform(),
        hasYtDlp: Boolean(ytDlpVersion),
        ytDlpVersion,
        hasNativeFfmpeg: Boolean(ffmpegVersion),
        ffmpegVersion,
        supportsCookiesFromBrowser: true,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/media/inspect-url') {
      const body = await readJsonBody(req);
      const targetUrl = String(body.url || '').trim();
      const inspectDir = path.join(TEMP_ROOT, \`inspect_\${Date.now()}\`);
      fs.mkdirSync(inspectDir, { recursive: true });
      let cookieFilePath = null;
      try {
        const built = buildYtDlpCookieArgs(body, inspectDir, targetUrl);
        cookieFilePath = built.cookieFilePath;
        const authLabel = describeCookieAuth(built.ytDlpExtraArgs);
        const baseArgs = ['--dump-single-json', '--no-playlist', '--no-warnings', ...built.ytDlpExtraArgs, targetUrl];
        let stdout = '';
        try {
          const res1 = await execFileAsync('yt-dlp', baseArgs, { timeout: 45000, maxBuffer: 25 * 1024 * 1024 });
          stdout = res1.stdout;
        } catch (err1) {
          const mapped = ytDlpFailureMessage(err1);
          if (mapYtDlpWindowsCookieLockError(String((err1 && err1.stderr) || (err1 instanceof Error ? err1.message : err1)))) {
            sendJson(res, 500, { error: mapped });
            return;
          }
          if (built.ytDlpExtraArgs.length > 0) {
            const res2 = await execFileAsync(
              'yt-dlp',
              ['--dump-single-json', '--no-playlist', '--no-warnings', targetUrl],
              { timeout: 45000, maxBuffer: 25 * 1024 * 1024 }
            );
            stdout = res2.stdout;
          } else {
            throw err1;
          }
        }

        const info = JSON.parse(stdout);
        const availableSubtitles = [];
        if (info.subtitles) {
          for (const lang of Object.keys(info.subtitles)) {
            if (lang !== 'danmaku') availableSubtitles.push({ lang, label: \`\${lang} (Manual CC)\`, isAuto: false });
          }
        }
        if (info.automatic_captions) {
          for (const lang of Object.keys(info.automatic_captions).filter((k) => /^(zh|en|my|ai-zh|ai-en)/i.test(k)).slice(0, 8)) {
            availableSubtitles.push({ lang, label: \`\${lang} (AI/Auto CC)\`, isAuto: true });
          }
        }

        sendJson(res, 200, {
          title: info.title || 'Remote Video',
          duration: info.duration || 0,
          thumbnail: info.thumbnail || '',
          extractor: \`\${info.extractor_key || 'yt-dlp'} (Local Companion · \${authLabel})\`,
          isDirectMedia: false,
          availableSubtitles,
        });
        return;
      } catch (err) {
        sendJson(res, 500, { error: ytDlpFailureMessage(err) });
        return;
      } finally {
        try {
          if (cookieFilePath && fs.existsSync(cookieFilePath)) fs.unlinkSync(cookieFilePath);
          fs.rmSync(inspectDir, { recursive: true, force: true });
        } catch {}
      }
    }

    if (req.method === 'POST' && pathname === '/api/media/fetch-url') {
      const body = await readJsonBody(req);
      const targetUrl = String(body.url || '').trim();
      const fetchMode = body.fetchMode || 'smart_auto';
      const preferredResolution = body.preferredResolution || '720p';

      const jobId = \`job_\${Date.now()}_\${Math.random().toString(36).slice(2, 8)}\`;
      const jobDir = path.join(TEMP_ROOT, jobId);
      fs.mkdirSync(jobDir, { recursive: true });

      const { ytDlpExtraArgs, cookieFilePath } = buildYtDlpCookieArgs(body, jobDir, targetUrl);
      let videoTitle = 'remote_video';
      let durationSec = 0;
      let extractorName = 'Local Companion';

      try {
        try {
          const { stdout } = await execFileAsync(
            'yt-dlp',
            ['--dump-single-json', '--no-playlist', '--no-warnings', ...ytDlpExtraArgs, targetUrl],
            { timeout: 35000, maxBuffer: 25 * 1024 * 1024 }
          );
          const info = JSON.parse(stdout);
          if (info.title) {
            videoTitle = info.title.replace(/[<>:"/\\\\|?*\\x00-\\x1F]/g, '_').replace(/\\s+/g, '_').slice(0, 80);
          }
          durationSec = info.duration || 0;
          extractorName = info.extractor_key || 'yt-dlp';
        } catch (metaErr) {
          const mapped = ytDlpFailureMessage(metaErr);
          if (mapYtDlpWindowsCookieLockError(String((metaErr && metaErr.stderr) || (metaErr instanceof Error ? metaErr.message : metaErr)))) {
            sendJson(res, 500, { error: mapped });
            return;
          }
        }

        let extractedSrtContent = '';
        let extractedSubLang = '';
        if (fetchMode === 'smart_auto' || fetchMode === 'subtitles_only') {
          try {
            const subOut = path.join(jobDir, 'sub_extract.%(ext)s');
            await execFileAsync(
              'yt-dlp',
              [
                '--no-playlist',
                '--no-warnings',
                '--skip-download',
                '--write-subs',
                '--write-auto-subs',
                '--sub-langs',
                'zh-Hans,zh-CN,zh-TW,zh,ai-zh,en,en-US,ai-en',
                '--sub-format',
                'srt/vtt/json3/best',
                ...ytDlpExtraArgs,
                '-o',
                subOut,
                targetUrl,
              ],
              { timeout: 45000 }
            );

            const subFiles = fs
              .readdirSync(jobDir)
              .filter((f) => f.startsWith('sub_extract.') && /\\.(srt|vtt|bcc|json|json3)$/i.test(f));
            for (const sf of subFiles) {
              const rawSub = fs.readFileSync(path.join(jobDir, sf), 'utf-8');
              const norm = normalizeSubtitleToSrt(rawSub, sf);
              if (norm && norm.includes('-->')) {
                extractedSrtContent = norm;
                extractedSubLang = sf.replace(/^sub_extract\\./, '');
                break;
              }
            }
          } catch {}
        }

        if (fetchMode === 'subtitles_only' && extractedSrtContent) {
          sendJson(res, 200, {
            title: videoTitle,
            duration: durationSec,
            extractor: extractorName,
            hasSubtitles: true,
            srtContent: extractedSrtContent,
            subtitleLang: extractedSubLang,
            mediaDownloadUrl: null,
            mediaFileName: null,
            mediaMimeType: null,
          });
          return;
        }

        const maxH = preferredResolution === '1080p' ? 1080 : preferredResolution === '480p' ? 480 : 720;
        const videoOutTemplate = path.join(jobDir, 'media_video.%(ext)s');

        try {
          await execFileAsync(
            'yt-dlp',
            [
              '--no-playlist',
              '--no-warnings',
              ...ytDlpExtraArgs,
              '-f',
              \`bv*[height<=\${maxH}][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[height<=\${maxH}]+ba/b[height<=\${maxH}]/b\`,
              '--merge-output-format',
              'mp4',
              '-o',
              videoOutTemplate,
              targetUrl,
            ],
            { timeout: 600000, maxBuffer: 50 * 1024 * 1024 }
          );
        } catch (dlErr) {
          const mapped = ytDlpFailureMessage(dlErr);
          if (mapYtDlpWindowsCookieLockError(String((dlErr && dlErr.stderr) || (dlErr instanceof Error ? dlErr.message : dlErr)))) {
            sendJson(res, 500, { error: mapped });
            return;
          }
          await execFileAsync(
            'yt-dlp',
            [
              '--no-playlist',
              '--no-warnings',
              '-f',
              \`bv*[height<=\${maxH}]+ba/b[height<=\${maxH}]/b\`,
              '--merge-output-format',
              'mp4',
              '-o',
              videoOutTemplate,
              targetUrl,
            ],
            { timeout: 600000, maxBuffer: 50 * 1024 * 1024 }
          );
        }

        const downloadedVideo = fs
          .readdirSync(jobDir)
          .find((f) => f.startsWith('media_video.') && /\\.(mp4|mkv|webm|mov)$/i.test(f));
        if (!downloadedVideo) {
          throw new Error('Could not download video file via Local Companion.');
        }

        const ext = path.extname(downloadedVideo) || '.mp4';
        sendJson(res, 200, {
          title: videoTitle,
          duration: durationSec,
          extractor: \`\${extractorName} (Local Companion)\`,
          hasSubtitles: Boolean(extractedSrtContent),
          srtContent: extractedSrtContent || null,
          subtitleLang: extractedSubLang || null,
          mediaDownloadUrl: \`http://127.0.0.1:\${PORT}/api/media/download-temp/\${encodeURIComponent(jobId)}/\${encodeURIComponent(downloadedVideo)}\`,
          mediaFileName: \`\${videoTitle}\${ext}\`,
          mediaMimeType: 'video/mp4',
        });
      } catch (err) {
        sendJson(res, 500, { error: ytDlpFailureMessage(err) });
      } finally {
        try {
          if (cookieFilePath && fs.existsSync(cookieFilePath)) fs.unlinkSync(cookieFilePath);
        } catch {}
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/media/upload-render-source') {
      const jobId = \`render_\${Date.now()}_\${Math.random().toString(36).slice(2, 8)}\`;
      const jobDir = path.join(TEMP_ROOT, jobId);
      fs.mkdirSync(jobDir, { recursive: true });
      const rawExt = path.extname(String(req.headers['x-file-name'] || 'input.mp4')) || '.mp4';
      const safeExt = /^\\.(mp4|mkv|mov|webm|avi)$/i.test(rawExt) ? rawExt : '.mp4';
      const inputPath = path.join(jobDir, \`source_video\${safeExt}\`);
      const ws = fs.createWriteStream(inputPath);
      req.pipe(ws);
      ws.on('finish', () => {
        sendJson(res, 200, { jobId, inputFileName: \`source_video\${safeExt}\` });
      });
      ws.on('error', (err) => sendJson(res, 500, { error: err.message }));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/media/render-hardsub') {
      const body = await readJsonBody(req);
      const cleanJobId = String(body.jobId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const jobDir = path.join(TEMP_ROOT, cleanJobId);
      const inputVideoPath = path.join(jobDir, path.basename(String(body.inputFileName || 'source_video.mp4')));
      if (!cleanJobId || !fs.existsSync(inputVideoPath)) {
        sendJson(res, 400, { error: 'Source video not found in Local Companion.' });
        return;
      }
      const assPath = path.join(jobDir, 'burnin_subtitles.ass');
      fs.writeFileSync(assPath, String(body.assContent || ''), 'utf-8');
      const outputFileName = 'rendered_hardsub.mp4';
      const outputVideoPath = path.join(jobDir, outputFileName);
      const evenW = Math.max(320, Math.round((Number(body.targetWidth) || 1280) / 2) * 2);
      const evenH = Math.max(240, Math.round((Number(body.targetHeight) || 720) / 2) * 2);
      const fps = Number(body.fps) || 30;
      const crf = Number(body.crf) || 22;
      const escapedAss = assPath.replace(/\\\\/g, '/').replace(/:/g, '\\\\:').replace(/'/g, "\\\\'");

      const rawIntervals = body.activeSubtitleIntervals;
      let isIntervalsEmpty = false;
      let enableExpr = null;
      if (rawIntervals !== undefined) {
        if (!Array.isArray(rawIntervals) || rawIntervals.length === 0) {
          isIntervalsEmpty = true;
        } else {
          const validIntervals = rawIntervals
            .filter(
              (item) =>
                item &&
                typeof item.start === 'number' &&
                typeof item.end === 'number' &&
                Number.isFinite(item.start) &&
                Number.isFinite(item.end) &&
                item.end > item.start
            )
            .map((item) => ({
              start: Math.max(0, Math.round(item.start * 1000) / 1000),
              end: Math.max(0, Math.round(item.end * 1000) / 1000),
            }))
            .filter((item) => item.end > item.start)
            .sort((a, b) => a.start - b.start || a.end - b.end);

          if (validIntervals.length === 0) {
            isIntervalsEmpty = true;
          } else {
            const mergedIntervals = [{ ...validIntervals[0] }];
            for (let idx = 1; idx < validIntervals.length; idx++) {
              const curr = validIntervals[idx];
              const last = mergedIntervals[mergedIntervals.length - 1];
              if (curr.start <= last.end + 0.08) {
                last.end = Math.max(last.end, curr.end);
              } else {
                mergedIntervals.push({ ...curr });
              }
            }
            enableExpr = mergedIntervals
              .map((w) => \`between(t,\${w.start.toFixed(3)},\${w.end.toFixed(3)})\`)
              .join('+');
          }
        }
      }

      const baseChain = \`[0:v]scale=\${evenW}:\${evenH}:flags=fast_bilinear,fps=\${fps}\`;
      const assFilter = \`ass=filename='\${escapedAss}'\`;
      let filterComplex = \`\${baseChain},\${assFilter}[vout]\`;

      if (body.blurBand && body.blurBand.enabled && !isIntervalsEmpty) {
        const bx = Math.max(0, Math.min(evenW - 16, Math.round(body.blurBand.x / 2) * 2));
        const by = Math.max(0, Math.min(evenH - 16, Math.round(body.blurBand.y / 2) * 2));
        const bw = Math.max(16, Math.min(evenW - bx, Math.round(body.blurBand.w / 2) * 2));
        const bh = Math.max(16, Math.min(evenH - by, Math.round(body.blurBand.h / 2) * 2));
        const maxR = Math.max(2, Math.floor(Math.min(bw, bh) / 4) - 1);
        const rawR = typeof body.blurBand.lumaRadius === 'number' ? body.blurBand.lumaRadius : 10;
        const lumaR = rawR > 0 ? Math.max(2, Math.min(maxR, rawR)) : 0;
        const bgOp =
          typeof body.blurBand.bgOpacity === 'number'
            ? Math.max(0, Math.min(0.95, body.blurBand.bgOpacity))
            : 0;
        const enableClause = enableExpr ? \`:enable='\${enableExpr}'\` : '';
        const drawboxClause =
          bgOp > 0.02
            ? \`drawbox=x=\${bx}:y=\${by}:w=\${bw}:h=\${bh}:color=black@\${bgOp.toFixed(2)}:t=fill\${enableClause}\`
            : '';

        if (lumaR > 0) {
          const postOverlayFilters = [drawboxClause, assFilter].filter(Boolean).join(',');
          filterComplex = \`\${baseChain},split=2[base][tmp];[tmp]crop=\${bw}:\${bh}:\${bx}:\${by},boxblur=luma_radius=\${lumaR}:luma_power=1\${enableClause}[blurred];[base][blurred]overlay=\${bx}:\${by}\${enableClause},\${postOverlayFilters}[vout]\`;
        } else if (drawboxClause) {
          filterComplex = \`\${baseChain},\${drawboxClause},\${assFilter}[vout]\`;
        }
      }

      const timeArgs = [];
      if (typeof body.startTimeSeconds === 'number' && body.startTimeSeconds > 0) {
        timeArgs.push('-ss', String(body.startTimeSeconds.toFixed(3)));
      }
      if (typeof body.maxDurationSeconds === 'number' && body.maxDurationSeconds > 0) {
        timeArgs.push('-t', String(body.maxDurationSeconds.toFixed(3)));
      }
      const audioArgs =
        body.includeAudio !== false ? ['-map', '0:a?', '-c:a', 'aac', '-b:a', '128k'] : ['-an'];
      const startedAt = Date.now();
      await execFileAsync('ffmpeg', [
        '-hide_banner',
        '-y',
        ...timeArgs,
        '-i',
        inputVideoPath,
        '-filter_complex',
        filterComplex,
        '-map',
        '[vout]',
        '-c:v',
        'libx264',
        '-preset',
        'superfast',
        '-crf',
        String(crf),
        '-pix_fmt',
        'yuv420p',
        '-threads',
        '0',
        ...audioArgs,
        '-movflags',
        '+faststart',
        outputVideoPath,
      ], { timeout: 900000, maxBuffer: 25 * 1024 * 1024 });

      sendJson(res, 200, {
        downloadUrl: \`http://127.0.0.1:\${PORT}/api/media/download-temp/\${encodeURIComponent(cleanJobId)}/\${encodeURIComponent(outputFileName)}\`,
        durationElapsedMs: Date.now() - startedAt,
        encoderUsed: 'Native FFmpeg (Local Companion 8x-15x)',
      });
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/media/download-temp/')) {
      const parts = pathname.split('/').filter(Boolean);
      const jobId = (parts[3] || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const fileName = path.basename(decodeURIComponent(parts[4] || ''));
      const filePath = path.join(TEMP_ROOT, jobId, fileName);
      if (!fs.existsSync(filePath)) {
        sendJson(res, 404, { error: 'File not found' });
        return;
      }
      const stat = fs.statSync(filePath);
      res.writeHead(200, {
        'Content-Type': fileName.endsWith('.mp3') ? 'audio/mpeg' : 'video/mp4',
        'Content-Length': String(stat.size),
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    sendJson(res, 404, { error: 'Unknown companion endpoint' });
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('====================================================================');
  console.log('✅ Myanmar AI Subtitle Studio — Local Browser Companion Active!');
  console.log(\`🌐 Listening on: http://127.0.0.1:\${PORT}\`);
  console.log('🔓 YouTube / Bilibili / TikTok --cookies-from-browser Ready!');
  console.log('🎬 Native FFmpeg & Residential IP Unblocked Mode Active!');
  console.log('====================================================================');
});
`;
}
