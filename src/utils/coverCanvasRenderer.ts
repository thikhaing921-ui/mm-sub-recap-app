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
  headline: string;
  badgeText?: string;
  accentHex?: string;
  fontFamily?: string;
}

const METADATA_TIMEOUT_MS = 15_000;
const SEEK_TIMEOUT_MS = 6_000;
const THUMB_MAX_EDGE = 720;
const DEFAULT_FONT = "'Noto Sans Myanmar', sans-serif";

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

export function resolveCoverOutputSize(aspect: CoverAspectRatio): { width: number; height: number } {
  return aspect === '16:9' ? { width: 1280, height: 720 } : { width: 1080, height: 1920 };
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

function drawGradientVignette(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const top = ctx.createLinearGradient(0, 0, 0, h * 0.45);
  top.addColorStop(0, 'rgba(0,0,0,0.72)');
  top.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = top;
  ctx.fillRect(0, 0, w, h * 0.45);

  const bottom = ctx.createLinearGradient(0, h * 0.55, 0, h);
  bottom.addColorStop(0, 'rgba(0,0,0,0)');
  bottom.addColorStop(1, 'rgba(0,0,0,0.78)');
  ctx.fillStyle = bottom;
  ctx.fillRect(0, h * 0.55, w, h * 0.45);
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

function drawHeadline(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  headline: string,
  accentHex: string,
  fontFamily: string,
  aspect: CoverAspectRatio
): void {
  let fontSize = aspect === '16:9' ? 52 : 64;
  const maxWidth = w * 0.85;
  const maxLines = 3;
  const minFont = aspect === '16:9' ? 32 : 40;

  let lines: string[] = [];
  while (fontSize >= minFont) {
    ctx.font = `bold ${fontSize}px ${fontFamily}`;
    lines = wrapMyanmarHeadline(ctx, headline, maxWidth, maxLines);
    const lineHeight = fontSize * 1.35;
    const blockHeight = lines.length * lineHeight;
    if (blockHeight <= h * 0.28 || fontSize === minFont) break;
    fontSize -= 4;
  }

  const lineHeight = fontSize * 1.35;
  const startY = h - h * 0.12 - (lines.length - 1) * lineHeight;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  ctx.lineWidth = Math.max(6, Math.round(fontSize * 0.16));
  ctx.strokeStyle = '#000000';
  ctx.fillStyle = accentHex;
  ctx.shadowColor = 'rgba(0,0,0,0.85)';
  ctx.shadowBlur = 14;
  ctx.shadowOffsetY = 4;

  lines.forEach((line, i) => {
    const y = startY + i * lineHeight;
    const x = w / 2;
    ctx.strokeText(line, x, y);
    ctx.fillText(line, x, y);
  });
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
}

function drawBadge(
  ctx: CanvasRenderingContext2D,
  w: number,
  canvasH: number,
  badgeText: string,
  fontFamily: string
): void {
  const text = badgeText.trim();
  if (!text) return;
  const padX = 18;
  const padY = 10;
  ctx.font = `bold 28px ${fontFamily}`;
  const tw = ctx.measureText(text).width;
  const bw = tw + padX * 2;
  const bh = 28 + padY * 2;
  const x = w * 0.05;
  const y = canvasH * 0.06;

  ctx.fillStyle = 'rgba(15,23,42,0.72)';
  roundRect(ctx, x, y, bw, bh, 12);
  ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + padX, y + bh / 2);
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
    headline,
    badgeText,
    accentHex = COVER_ACCENT_HEX.gold,
    fontFamily = DEFAULT_FONT,
  } = options;

  const { width, height } = resolveCoverOutputSize(aspectRatio);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) {
    throw new Error('Could not initialize cover canvas.');
  }

  const sw =
    sourceImage instanceof HTMLImageElement
      ? sourceImage.naturalWidth || sourceImage.width
      : sourceImage.width;
  const sh =
    sourceImage instanceof HTMLImageElement
      ? sourceImage.naturalHeight || sourceImage.height
      : sourceImage.height;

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

  drawGradientVignette(ctx, width, height);
  drawBadge(ctx, width, height, badgeText || '', fontFamily);
  drawHeadline(ctx, width, height, headline, accentHex, fontFamily, aspectRatio);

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