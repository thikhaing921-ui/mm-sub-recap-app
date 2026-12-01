import { LogoCornerPosition, OverlayStyleConfig } from '../types/subtitle';

export const MAX_LOGO_DATA_URL_CHARS = 450_000;
export const DEFAULT_LOGO_POSITION: LogoCornerPosition = 'top-right';
export const DEFAULT_LOGO_SCALE_PCT = 12;
export const DEFAULT_LOGO_OPACITY = 0.85;

const SAFE_LOGO_DATA_URL_RE = /^data:image\/(?:png|webp);base64,[A-Za-z0-9+/=]+$/i;
const VALID_CORNER_POSITIONS: ReadonlySet<string> = new Set<LogoCornerPosition>([
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
]);

export interface ResolvedChannelBranding {
  enabled: boolean;
  channelHandle: string;
  logoDataUrl: string | null;
  logoPosition: LogoCornerPosition;
  logoScalePct: number;
  logoOpacity: number;
  hasLogo: boolean;
  hasHandle: boolean;
  isActive: boolean;
}

export interface ChannelBrandingMetrics {
  width: number;
  height: number;
  marginX: number;
  marginY: number;
  gapPx: number;
  logoW: number;
  logoH: number;
  logoX: number;
  logoY: number;
  logoXExpr: string;
  logoYExpr: string;
  handleFontSize: number;
  handleBlockHeight: number;
  handleX: number;
  handleY: number;
  handleAlign: 1 | 3 | 7 | 9;
  isLeft: boolean;
  isTop: boolean;
}

export function clampLogoScalePct(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_LOGO_SCALE_PCT;
  return Math.max(6, Math.min(25, Math.round(value)));
}

export function clampLogoOpacity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_LOGO_OPACITY;
  return Math.max(0.2, Math.min(1.0, Math.round(value * 100) / 100));
}

export function sanitizeLogoPosition(value: unknown): LogoCornerPosition {
  return typeof value === 'string' && VALID_CORNER_POSITIONS.has(value)
    ? (value as LogoCornerPosition)
    : DEFAULT_LOGO_POSITION;
}

export function sanitizeLogoDataUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_LOGO_DATA_URL_CHARS) return null;
  return SAFE_LOGO_DATA_URL_RE.test(trimmed) ? trimmed : null;
}

export function sanitizeChannelHandle(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n]+/g, ' ').slice(0, 80);
}

export function resolveChannelBranding(
  style?: Partial<OverlayStyleConfig> | null
): ResolvedChannelBranding {
  const enabled = Boolean(style?.enableChannelBranding);
  const channelHandle = sanitizeChannelHandle(style?.channelHandle).trim();
  const logoDataUrl = sanitizeLogoDataUrl(style?.logoDataUrl);
  const logoPosition = sanitizeLogoPosition(style?.logoPosition);
  const logoScalePct = clampLogoScalePct(style?.logoScalePct);
  const logoOpacity = clampLogoOpacity(style?.logoOpacity);
  const hasLogo = Boolean(logoDataUrl);
  const hasHandle = channelHandle.length > 0;

  return {
    enabled,
    channelHandle,
    logoDataUrl,
    logoPosition,
    logoScalePct,
    logoOpacity,
    hasLogo,
    hasHandle,
    isActive: enabled && (hasLogo || hasHandle),
  };
}

function decodeBase64Prefix(b64Payload: string, maxChars = 128): Uint8Array | null {
  try {
    const clean = b64Payload.slice(0, maxChars);
    const alignedLen = clean.length - (clean.length % 4);
    if (alignedLen < 8) return null;
    const chunk = clean.slice(0, alignedLen);
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(chunk, 'base64'));
    }
    const bin = atob(chunk);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Synchronously reads PNG/WebP pixel aspect ratio (height / width) from a base64 data URL.
 * Works identically in both browser and Node.js so CSS, Canvas, and FFmpeg ASS align 1:1.
 */
export function getLogoAspectRatioFromDataUrl(dataUrl: string | null): number {
  if (!dataUrl) return 1;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return 1;
  const bytes = decodeBase64Prefix(dataUrl.slice(commaIdx + 1));
  if (!bytes || bytes.length < 24) return 1;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width@16..19, height@20..23 (big-endian)
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const w = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
    const h = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
    if (w > 0 && h > 0) {
      return Math.max(0.2, Math.min(5.0, h / w));
    }
  }

  // WebP: RIFF....WEBP + chunk tag at 12..15
  if (
    bytes.length >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === 'VP8X') {
      const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      if (w > 0 && h > 0) return Math.max(0.2, Math.min(5.0, h / w));
    } else if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >> 14) & 0x3fff) + 1;
      if (w > 0 && h > 0) return Math.max(0.2, Math.min(5.0, h / w));
    } else if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const w = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
      const h = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
      if (w > 0 && h > 0) return Math.max(0.2, Math.min(5.0, h / w));
    }
  }

  return 1;
}

/**
 * Shared 1:1 coordinate layout for Channel Logo + Channel Name across CSS, Canvas, and FFmpeg ASS.
 * Always stacks [Logo] above [Channel Name] with non-overlapping gap at every corner.
 */
export function computeChannelBrandingMetrics(
  width: number,
  height: number,
  branding: ResolvedChannelBranding
): ChannelBrandingMetrics {
  const safeW = Math.max(320, Math.round(width));
  const safeH = Math.max(240, Math.round(height));
  const shortSide = Math.min(safeW, safeH);

  const marginX = Math.max(12, Math.round(safeW * 0.022));
  const marginY = Math.max(12, Math.round(safeH * 0.022));
  const gapPx = Math.max(4, Math.round(shortSide * 0.008));

  const logoAspect = branding.hasLogo ? getLogoAspectRatioFromDataUrl(branding.logoDataUrl) : 1;
  const logoW = branding.hasLogo
    ? Math.max(24, Math.round((safeW * branding.logoScalePct) / 100))
    : 0;
  const logoH = branding.hasLogo ? Math.max(16, Math.round(logoW * logoAspect)) : 0;

  const handleFontSize = Math.max(14, Math.round(shortSide * 0.027));
  const handleBlockHeight = branding.hasHandle ? Math.ceil(handleFontSize * 1.35) : 0;

  const isLeft = branding.logoPosition === 'top-left' || branding.logoPosition === 'bottom-left';
  const isTop = branding.logoPosition === 'top-left' || branding.logoPosition === 'top-right';

  const bottomReservedForHandle = !isTop && branding.hasHandle ? handleBlockHeight + gapPx : 0;
  const logoX = isLeft ? marginX : Math.max(marginX, safeW - marginX - logoW);
  const logoY = isTop
    ? marginY
    : Math.max(marginY, safeH - marginY - bottomReservedForHandle - logoH);

  const logoXExpr = isLeft ? String(marginX) : `W-w-${marginX}`;
  const logoYExpr = isTop ? String(marginY) : `H-h-${marginY + bottomReservedForHandle}`;

  const handleX = isLeft ? marginX : safeW - marginX;
  const handleY = isTop
    ? marginY + (branding.hasLogo ? logoH + gapPx : 0)
    : safeH - marginY;

  const handleAlign: 1 | 3 | 7 | 9 = isTop ? (isLeft ? 7 : 9) : isLeft ? 1 : 3;

  return {
    width: safeW,
    height: safeH,
    marginX,
    marginY,
    gapPx,
    logoW,
    logoH,
    logoX,
    logoY,
    logoXExpr,
    logoYExpr,
    handleFontSize,
    handleBlockHeight,
    handleX,
    handleY,
    handleAlign,
    isLeft,
    isTop,
  };
}

function escapeAssText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, ' ');
}

function toAssAlphaHex(visibleOpacity: number): string {
  const alpha = Math.max(0, Math.min(255, Math.round((1 - visibleOpacity) * 255)));
  return alpha.toString(16).toUpperCase().padStart(2, '0');
}

/**
 * Generates an independent Padauk ASS script for the Channel Name watermark
 * so Native FFmpeg can burn English & Myanmar Unicode cleanly without drawtext.
 */
export function buildChannelBrandingAssScript(
  width: number,
  height: number,
  style: Partial<OverlayStyleConfig> | ResolvedChannelBranding
): string {
  const branding =
    'isActive' in style && 'hasLogo' in style && 'hasHandle' in style
      ? style
      : resolveChannelBranding(style);
  if (!branding.enabled || !branding.hasHandle) return '';

  const metrics = computeChannelBrandingMetrics(width, height, branding);
  const textAlpha = toAssAlphaHex(branding.logoOpacity);
  const outlineAlpha = toAssAlphaHex(Math.max(0.25, branding.logoOpacity * 0.75));
  const shadowAlpha = toAssAlphaHex(Math.max(0.2, branding.logoOpacity * 0.6));
  const safeHandle = escapeAssText(branding.channelHandle);

  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${metrics.width}`,
    `PlayResY: ${metrics.height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: ChannelHandle,Padauk,${metrics.handleFontSize},&H${textAlpha}FFFFFF,&H00FFFFFF,&H${outlineAlpha}000000,&H${shadowAlpha}000000,-1,0,0,0,100,100,0,0,1,1.6,1.0,${metrics.handleAlign},${metrics.marginX},${metrics.marginX},${metrics.marginY},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    `Dialogue: 0,0:00:00.00,99:59:59.00,ChannelHandle,,0,0,0,,{\\an${metrics.handleAlign}\\pos(${metrics.handleX},${metrics.handleY})}${safeHandle}`,
    '',
  ].join('\n');
}

/**
 * Normalizes uploaded PNG/WebP logo files so dimensions stay compact (<=512px)
 * and the encoded base64 data URL remains safely under localStorage quota limits.
 */
export async function compressLogoImageToDataUrl(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode logo image file.'));
      el.src = objectUrl;
    });

    const natW = Math.max(1, img.naturalWidth || img.width);
    const natH = Math.max(1, img.naturalHeight || img.height);
    const maxDimSteps = [512, 384, 256, 192];

    for (const maxDim of maxDimSteps) {
      const scale = Math.min(1, maxDim / Math.max(natW, natH));
      const targetW = Math.max(16, Math.round(natW * scale));
      const targetH = Math.max(16, Math.round(natH * scale));
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Canvas 2D context unavailable for logo optimization.');
      }
      ctx.clearRect(0, 0, targetW, targetH);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, targetW, targetH);

      const pngUrl = canvas.toDataURL('image/png');
      if (pngUrl.length <= MAX_LOGO_DATA_URL_CHARS) {
        return pngUrl;
      }

      const webpUrl = canvas.toDataURL('image/webp', 0.88);
      if (
        webpUrl.startsWith('data:image/webp;base64,') &&
        webpUrl.length <= MAX_LOGO_DATA_URL_CHARS
      ) {
        return webpUrl;
      }
    }

    throw new Error('Logo file is still too large after compression. Please use a simpler PNG/WebP.');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
