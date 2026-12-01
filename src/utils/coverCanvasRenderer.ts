import { splitMyanmarGraphemes } from './srt';

export type CoverAspectRatio = '16:9' | '9:16';
export type VerticalFramingMode = 'blur-backdrop' | 'full-crop';
export type CoverAccentPreset = 'gold' | 'white' | 'crimson';

export const COVER_ACCENT_HEX: Record<CoverAccentPreset, string> = {
  gold: '#FACC15',
  white: '#FFFFFF',
  crimson: '#F87171',
};

export interface ExtractedCoverFrame {
  timestampSec: number;
  dataUrl: string;
  width: number;
  height: number;
}

export interface RenderCoverPhotoOptions {
  sourceImage: HTMLImageElement | HTMLCanvasElement;
  aspectRatio: CoverAspectRatio;
  verticalMode?: VerticalFramingMode;
  headline?: string;
  badgeText?: string;
  accentHex?: string;
  fontFamily?: string;
}

const METADATA_TIMEOUT_MS = 15_000;
const SEEK_TIMEOUT_MS = 6_000;
const THUMB_MAX_EDGE = 1280;

function clampTimestamp(sec: number, duration: number): number {
  const maxSec = Math.max(2, duration - 1);
  return Math.min(maxSec, Math.max(1, sec));
}

function defaultTimestamps(duration: number): number[] {
  const d = Math.max(3, duration);
  return [
    clampTimestamp(d * 0.15, d),
    clampTimestamp(d * 0.5, d),
    clampTimestamp(d * 0.82, d),
  ];
}

function waitVideoMetadata(video: HTMLVideoElement, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    if (video.readyState >= 1 && Number.isFinite(video.duration)) {
      resolve();
      return;
    }
    let settled = false;
    const cleanup = () => {
      video.removeEventListener('loadedmetadata', onLoaded);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
      window.clearTimeout(timer);
    };
    const onLoaded = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Video metadata load failed.'));
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Aborted'));
    };
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Timed out loading video metadata.'));
    }, METADATA_TIMEOUT_MS);
    video.addEventListener('loadedmetadata', onLoaded);
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function seekVideoToTimestamp(
  video: HTMLVideoElement,
  targetSec: number,
  signal?: AbortSignal
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    let settled = false;
    const cleanup = () => {
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
      window.clearTimeout(timer);
    };
    const onSeeked = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(true);
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(false);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Aborted'));
    };
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(false);
    }, SEEK_TIMEOUT_MS);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (Math.abs(video.currentTime - targetSec) < 0.01 && video.readyState >= 2) {
        settled = true;
        cleanup();
        resolve(true);
        return;
      }
      video.currentTime = targetSec;
    } catch {
      settled = true;
      cleanup();
      resolve(false);
    }
  });
}

function captureFrameFromVideo(video: HTMLVideoElement): ExtractedCoverFrame {
  const vw = video.videoWidth || 640;
  const vh = video.videoHeight || 360;
  const scale = THUMB_MAX_EDGE / Math.max(vw, vh);
  const tw = Math.max(1, Math.round(vw * Math.min(1, scale)));
  const th = Math.max(1, Math.round(vh * Math.min(1, scale)));
  const canvas = document.createElement('canvas');
  canvas.width = tw;
  canvas.height = th;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) {
    throw new Error('Could not create 2D canvas for frame capture.');
  }
  ctx.drawImage(video, 0, 0, tw, th);
  return {
    timestampSec: video.currentTime,
    dataUrl: canvas.toDataURL('image/jpeg', 0.92),
    width: tw,
    height: th,
  };
}

function blackPlaceholder(ts: number): ExtractedCoverFrame {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 360;
  const ctx = canvas.getContext('2d');
  ctx?.fillRect(0, 0, canvas.width, canvas.height);
  return {
    timestampSec: ts,
    dataUrl: canvas.toDataURL('image/jpeg', 0.8),
    width: canvas.width,
    height: canvas.height,
  };
}

export async function extractVideoFramesAtTimestamps(
  videoSource: File | Blob | string,
  timestampsSec?: number[],
  opts?: { signal?: AbortSignal }
): Promise<ExtractedCoverFrame[]> {
  let objectUrl: string | null = null;
  const src =
    typeof videoSource === 'string'
      ? videoSource
      : (objectUrl = URL.createObjectURL(videoSource));

  const video = document.createElement('video');
  video.preload = 'auto';
  video.muted = true;
  video.playsInline = true;
  video.src = src;

  try {
    await waitVideoMetadata(video, opts?.signal);
    const duration = Number.isFinite(video.duration) ? video.duration : 120;
    const requested =
      timestampsSec && timestampsSec.length > 0
        ? timestampsSec.map((t) => clampTimestamp(t, duration))
        : defaultTimestamps(duration);
    const unique: number[] = [];
    const seen = new Set<string>();
    for (const t of requested) {
      const key = t.toFixed(2);
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(t);
      }
    }
    while (unique.length < 3) {
      unique.push(clampTimestamp((unique.length + 1) * (duration / 4), duration));
    }
    const targets = unique.slice(0, 3);

    const frames: ExtractedCoverFrame[] = [];
    for (const ts of targets) {
      if (opts?.signal?.aborted) {
        throw new Error('Aborted');
      }
      const ok = await seekVideoToTimestamp(video, ts, opts?.signal);
      if (ok && video.readyState >= 2) {
        frames.push(captureFrameFromVideo(video));
      } else if (frames.length > 0) {
        frames.push({ ...frames[frames.length - 1], timestampSec: ts });
      } else {
        frames.push(blackPlaceholder(ts));
      }
    }
    return frames;
  } finally {
    video.removeAttribute('src');
    video.load();
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

export function resolveCoverOutputSize(
  aspect: CoverAspectRatio,
  sourceWidth?: number,
  sourceHeight?: number
): { width: number; height: number } {
  if (aspect === '16:9') {
    if (sourceWidth && sourceHeight && sourceWidth >= 1280 && sourceHeight >= 720) {
      const evenW = Math.min(1920, Math.round(sourceWidth / 2) * 2);
      const evenH = Math.max(720, Math.min(1080, Math.round((evenW * 9) / 16 / 2) * 2));
      return { width: evenW, height: evenH };
    }
    return { width: 1280, height: 720 };
  }
  return { width: 1080, height: 1920 };
}

function drawImageCover(
  ctx: CanvasRenderingContext2D,
  img: CanvasImageSource,
  sw: number,
  sh: number,
  dw: number,
  dh: number
): void {
  const srcAspect = sw / sh;
  const dstAspect = dw / dh;
  let sx = 0;
  let sy = 0;
  let sWidth = sw;
  let sHeight = sh;
  if (srcAspect > dstAspect) {
    sWidth = sh * dstAspect;
    sx = (sw - sWidth) / 2;
  } else {
    sHeight = sw / dstAspect;
    sy = (sh - sHeight) / 2;
  }
  ctx.drawImage(img, sx, sy, sWidth, sHeight, 0, 0, dw, dh);
}

export function wrapMyanmarHeadline(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const clean = text.trim();
  if (!clean) return [];
  const words = clean.split(/\s+/);
  const lines: string[] = [];
  let current = '';
  const pushLine = (line: string) => {
    if (line.trim()) lines.push(line.trim());
  };
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (ctx.measureText(next).width <= maxWidth) {
      current = next;
    } else if (current) {
      pushLine(current);
      current = word;
    } else {
      let chunk = '';
      for (const g of splitMyanmarGraphemes(word)) {
        const trial = chunk + g;
        if (ctx.measureText(trial).width <= maxWidth) {
          chunk = trial;
        } else {
          pushLine(chunk);
          chunk = g;
        }
      }
      current = chunk;
    }
    if (lines.length >= maxLines) break;
  }
  if (lines.length < maxLines && current) pushLine(current);
  return lines.slice(0, maxLines);
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

export function renderCoverPhotoCanvas(options: RenderCoverPhotoOptions): HTMLCanvasElement {
  const {
    sourceImage,
    aspectRatio,
    verticalMode = 'blur-backdrop',
  } = options;

  const sw =
    sourceImage instanceof HTMLImageElement
      ? sourceImage.naturalWidth || sourceImage.width
      : sourceImage.width;
  const sh =
    sourceImage instanceof HTMLImageElement
      ? sourceImage.naturalHeight || sourceImage.height
      : sourceImage.height;

  const { width, height } = resolveCoverOutputSize(aspectRatio, sw, sh);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) {
    throw new Error('Could not initialize cover canvas.');
  }

  // Clean cover export only: zero baked-in headline text, episode badge, or dark vignette.
  if (aspectRatio === '16:9') {
    drawImageCover(ctx, sourceImage, sw, sh, width, height);
  } else if (verticalMode === 'full-crop') {
    drawImageCover(ctx, sourceImage, sw, sh, width, height);
  } else {
    const prevFilter = ctx.filter;
    ctx.filter = 'blur(24px)';
    drawImageCover(ctx, sourceImage, sw, sh, width, height);
    ctx.filter = prevFilter;

    const insetW = width * 0.88;
    const insetH = (insetW * 9) / 16;
    const ix = (width - insetW) / 2;
    const iy = (height - insetH) / 2;
    ctx.save();
    roundRect(ctx, ix, iy, insetW, insetH, 8);
    ctx.clip();
    drawImageCover(ctx, sourceImage, sw, sh, insetW, insetH);
    ctx.restore();
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    ctx.lineWidth = 2;
    roundRect(ctx, ix, iy, insetW, insetH, 8);
    ctx.stroke();
  }

  return canvas;
}

export function buildThumbnailProxyUrl(
  imageUrl: string,
  sourceUrl?: string,
  download?: boolean
): string {
  const params = new URLSearchParams();
  params.set('url', imageUrl);
  if (sourceUrl?.trim()) {
    params.set('sourceUrl', sourceUrl.trim());
  }
  if (download) {
    params.set('download', '1');
  }
  return `/api/media/thumbnail-proxy?${params.toString()}`;
}

export function loadProxiedCoverImage(proxyUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load thumbnail via local proxy.'));
    img.src = proxyUrl;
  });
}

export function loadImageFromDataUrl(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load frame image.'));
    img.src = dataUrl;
  });
}

export function sanitizeCoverFilename(base: string): string {
  return (
    (base || 'episode')
      .trim()
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, '_')
      .slice(0, 72) || 'episode'
  );
}

export function buildCoverDownloadFilename(projectTitle: string, aspect: CoverAspectRatio): string {
  const safe = sanitizeCoverFilename(projectTitle);
  const ratio = aspect === '16:9' ? '16x9' : '9x16';
  return `${safe}_cover_${ratio}.png`;
}

export function downloadCoverPng(canvas: HTMLCanvasElement, filename: string): void {
  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }, 'image/png');
}