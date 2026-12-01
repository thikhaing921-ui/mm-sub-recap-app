import { OverlayStyleConfig, OverlayTextColorId } from '../../types/subtitle';
import { clampVideoZoom } from '../../utils/videoRatioPreset';
import {
  DEFAULT_LOGO_OPACITY,
  DEFAULT_LOGO_POSITION,
  DEFAULT_LOGO_SCALE_PCT,
  clampLogoOpacity,
  clampLogoScalePct,
  sanitizeChannelHandle,
  sanitizeLogoDataUrl,
  sanitizeLogoPosition,
} from '../../utils/channelBranding';

export const OVERLAY_STYLE_STORAGE_KEY = 'subtitle_video_overlay_style_v1';

export const DEFAULT_OVERLAY_STYLE: OverlayStyleConfig = {
  xStep: 8,
  yStep: 15,
  xPercent: 50,
  yPercent: 84,
  blurBoxMode: 'auto_fit',
  blurXPercent: 50,
  blurYPercent: 86,
  blurWidthPercent: 76,
  blurHeightPercent: 10,
  maxCharsPerScreen: 48,
  fontSizeStep: 2,
  fontWeightStep: 2,
  textColor: 'amber',
  blurStep: 4,
  bgOpacityStep: 6,
  maskMode: 'frosted_blur',
  maskDarkOpacity: 85,
  mirrorVideo: false,
  videoZoom: 1.0,
  boxPaddingStep: 2,
  boxWidthStep: 3,
  autoFitByRatio: true,
  showVisualCaptions: true,
  visualCaptionFontSizeStep: 2,
  enableChannelBranding: false,
  channelHandle: '',
  logoDataUrl: null,
  logoPosition: DEFAULT_LOGO_POSITION,
  logoScalePct: DEFAULT_LOGO_SCALE_PCT,
  logoOpacity: DEFAULT_LOGO_OPACITY,
};

// 1% fine-resolution static Tailwind classes (0% to 100%) so users can move Blur & Subtitle freely with 1% precision
export const LEFT_PCT_CLASSES: readonly string[] = [
  'left-[0%]', 'left-[1%]', 'left-[2%]', 'left-[3%]', 'left-[4%]', 'left-[5%]', 'left-[6%]', 'left-[7%]', 'left-[8%]', 'left-[9%]',
  'left-[10%]', 'left-[11%]', 'left-[12%]', 'left-[13%]', 'left-[14%]', 'left-[15%]', 'left-[16%]', 'left-[17%]', 'left-[18%]', 'left-[19%]',
  'left-[20%]', 'left-[21%]', 'left-[22%]', 'left-[23%]', 'left-[24%]', 'left-[25%]', 'left-[26%]', 'left-[27%]', 'left-[28%]', 'left-[29%]',
  'left-[30%]', 'left-[31%]', 'left-[32%]', 'left-[33%]', 'left-[34%]', 'left-[35%]', 'left-[36%]', 'left-[37%]', 'left-[38%]', 'left-[39%]',
  'left-[40%]', 'left-[41%]', 'left-[42%]', 'left-[43%]', 'left-[44%]', 'left-[45%]', 'left-[46%]', 'left-[47%]', 'left-[48%]', 'left-[49%]',
  'left-[50%]', 'left-[51%]', 'left-[52%]', 'left-[53%]', 'left-[54%]', 'left-[55%]', 'left-[56%]', 'left-[57%]', 'left-[58%]', 'left-[59%]',
  'left-[60%]', 'left-[61%]', 'left-[62%]', 'left-[63%]', 'left-[64%]', 'left-[65%]', 'left-[66%]', 'left-[67%]', 'left-[68%]', 'left-[69%]',
  'left-[70%]', 'left-[71%]', 'left-[72%]', 'left-[73%]', 'left-[74%]', 'left-[75%]', 'left-[76%]', 'left-[77%]', 'left-[78%]', 'left-[79%]',
  'left-[80%]', 'left-[81%]', 'left-[82%]', 'left-[83%]', 'left-[84%]', 'left-[85%]', 'left-[86%]', 'left-[87%]', 'left-[88%]', 'left-[89%]',
  'left-[90%]', 'left-[91%]', 'left-[92%]', 'left-[93%]', 'left-[94%]', 'left-[95%]', 'left-[96%]', 'left-[97%]', 'left-[98%]', 'left-[99%]',
  'left-[100%]',
];

export const TOP_PCT_CLASSES: readonly string[] = [
  'top-[0%]', 'top-[1%]', 'top-[2%]', 'top-[3%]', 'top-[4%]', 'top-[5%]', 'top-[6%]', 'top-[7%]', 'top-[8%]', 'top-[9%]',
  'top-[10%]', 'top-[11%]', 'top-[12%]', 'top-[13%]', 'top-[14%]', 'top-[15%]', 'top-[16%]', 'top-[17%]', 'top-[18%]', 'top-[19%]',
  'top-[20%]', 'top-[21%]', 'top-[22%]', 'top-[23%]', 'top-[24%]', 'top-[25%]', 'top-[26%]', 'top-[27%]', 'top-[28%]', 'top-[29%]',
  'top-[30%]', 'top-[31%]', 'top-[32%]', 'top-[33%]', 'top-[34%]', 'top-[35%]', 'top-[36%]', 'top-[37%]', 'top-[38%]', 'top-[39%]',
  'top-[40%]', 'top-[41%]', 'top-[42%]', 'top-[43%]', 'top-[44%]', 'top-[45%]', 'top-[46%]', 'top-[47%]', 'top-[48%]', 'top-[49%]',
  'top-[50%]', 'top-[51%]', 'top-[52%]', 'top-[53%]', 'top-[54%]', 'top-[55%]', 'top-[56%]', 'top-[57%]', 'top-[58%]', 'top-[59%]',
  'top-[60%]', 'top-[61%]', 'top-[62%]', 'top-[63%]', 'top-[64%]', 'top-[65%]', 'top-[66%]', 'top-[67%]', 'top-[68%]', 'top-[69%]',
  'top-[70%]', 'top-[71%]', 'top-[72%]', 'top-[73%]', 'top-[74%]', 'top-[75%]', 'top-[76%]', 'top-[77%]', 'top-[78%]', 'top-[79%]',
  'top-[80%]', 'top-[81%]', 'top-[82%]', 'top-[83%]', 'top-[84%]', 'top-[85%]', 'top-[86%]', 'top-[87%]', 'top-[88%]', 'top-[89%]',
  'top-[90%]', 'top-[91%]', 'top-[92%]', 'top-[93%]', 'top-[94%]', 'top-[95%]', 'top-[96%]', 'top-[97%]', 'top-[98%]', 'top-[99%]',
  'top-[100%]',
];

export const WIDTH_PCT_CLASSES: readonly string[] = [
  'w-[0%]', 'w-[1%]', 'w-[2%]', 'w-[3%]', 'w-[4%]', 'w-[5%]', 'w-[6%]', 'w-[7%]', 'w-[8%]', 'w-[9%]',
  'w-[10%]', 'w-[11%]', 'w-[12%]', 'w-[13%]', 'w-[14%]', 'w-[15%]', 'w-[16%]', 'w-[17%]', 'w-[18%]', 'w-[19%]',
  'w-[20%]', 'w-[21%]', 'w-[22%]', 'w-[23%]', 'w-[24%]', 'w-[25%]', 'w-[26%]', 'w-[27%]', 'w-[28%]', 'w-[29%]',
  'w-[30%]', 'w-[31%]', 'w-[32%]', 'w-[33%]', 'w-[34%]', 'w-[35%]', 'w-[36%]', 'w-[37%]', 'w-[38%]', 'w-[39%]',
  'w-[40%]', 'w-[41%]', 'w-[42%]', 'w-[43%]', 'w-[44%]', 'w-[45%]', 'w-[46%]', 'w-[47%]', 'w-[48%]', 'w-[49%]',
  'w-[50%]', 'w-[51%]', 'w-[52%]', 'w-[53%]', 'w-[54%]', 'w-[55%]', 'w-[56%]', 'w-[57%]', 'w-[58%]', 'w-[59%]',
  'w-[60%]', 'w-[61%]', 'w-[62%]', 'w-[63%]', 'w-[64%]', 'w-[65%]', 'w-[66%]', 'w-[67%]', 'w-[68%]', 'w-[69%]',
  'w-[70%]', 'w-[71%]', 'w-[72%]', 'w-[73%]', 'w-[74%]', 'w-[75%]', 'w-[76%]', 'w-[77%]', 'w-[78%]', 'w-[79%]',
  'w-[80%]', 'w-[81%]', 'w-[82%]', 'w-[83%]', 'w-[84%]', 'w-[85%]', 'w-[86%]', 'w-[87%]', 'w-[88%]', 'w-[89%]',
  'w-[90%]', 'w-[91%]', 'w-[92%]', 'w-[93%]', 'w-[94%]', 'w-[95%]', 'w-[96%]', 'w-[97%]', 'w-[98%]', 'w-[99%]',
  'w-[100%]',
];

export const MIN_HEIGHT_PCT_CLASSES: readonly string[] = [
  'min-h-[0%]', 'min-h-[1%]', 'min-h-[2%]', 'min-h-[3%]', 'min-h-[4%]', 'min-h-[5%]', 'min-h-[6%]', 'min-h-[7%]', 'min-h-[8%]', 'min-h-[9%]',
  'min-h-[10%]', 'min-h-[11%]', 'min-h-[12%]', 'min-h-[13%]', 'min-h-[14%]', 'min-h-[15%]', 'min-h-[16%]', 'min-h-[17%]', 'min-h-[18%]', 'min-h-[19%]',
  'min-h-[20%]', 'min-h-[21%]', 'min-h-[22%]', 'min-h-[23%]', 'min-h-[24%]', 'min-h-[25%]', 'min-h-[26%]', 'min-h-[27%]', 'min-h-[28%]', 'min-h-[29%]',
  'min-h-[30%]', 'min-h-[31%]', 'min-h-[32%]', 'min-h-[33%]', 'min-h-[34%]', 'min-h-[35%]',
];

export const HEIGHT_PCT_CLASSES: readonly string[] = [
  'h-[0%]', 'h-[1%]', 'h-[2%]', 'h-[3%]', 'h-[4%]', 'h-[5%]', 'h-[6%]', 'h-[7%]', 'h-[8%]', 'h-[9%]',
  'h-[10%]', 'h-[11%]', 'h-[12%]', 'h-[13%]', 'h-[14%]', 'h-[15%]', 'h-[16%]', 'h-[17%]', 'h-[18%]', 'h-[19%]',
  'h-[20%]', 'h-[21%]', 'h-[22%]', 'h-[23%]', 'h-[24%]', 'h-[25%]', 'h-[26%]', 'h-[27%]', 'h-[28%]', 'h-[29%]',
  'h-[30%]', 'h-[31%]', 'h-[32%]', 'h-[33%]', 'h-[34%]', 'h-[35%]',
];

// 1:1 WYSIWYG Container-Proportional Font Sizes (`1cqmin = Math.min(videoW, videoH) / 100`)
// Identical mathematically to BURMESE_FONT_CQMIN & SECONDARY_FONT_CQMIN in videoRatioPreset.ts / videoRenderService.ts
export const BURMESE_FONT_SIZE_CLASSES = [
  'text-[length:3.0cqmin]',
  'text-[length:3.6cqmin]',
  'text-[length:4.4cqmin]',
  'text-[length:5.2cqmin]',
  'text-[length:6.0cqmin]',
  'text-[length:7.0cqmin]',
  'text-[length:8.2cqmin]',
  'text-[length:9.6cqmin]',
];

export const ORIGINAL_FONT_SIZE_CLASSES = [
  'text-[length:2.4cqmin]',
  'text-[length:2.9cqmin]',
  'text-[length:3.4cqmin]',
  'text-[length:4.0cqmin]',
  'text-[length:4.6cqmin]',
  'text-[length:5.4cqmin]',
  'text-[length:6.2cqmin]',
  'text-[length:7.2cqmin]',
];

// 0.86x scale of BURMESE_FONT_SIZE_CLASSES for floating spatial Visual OCR captions
export const VISUAL_CAPTION_FONT_SIZE_CLASSES = [
  'text-[length:2.58cqmin]',
  'text-[length:3.10cqmin]',
  'text-[length:3.78cqmin]',
  'text-[length:4.47cqmin]',
  'text-[length:5.16cqmin]',
  'text-[length:6.02cqmin]',
  'text-[length:7.05cqmin]',
  'text-[length:8.26cqmin]',
];

export const FONT_SIZE_LABELS = ['XS', 'SM', 'MD (Default)', 'LG', 'XL', '2XL', '3XL', '4XL'];

export const FONT_WEIGHT_CLASSES = [
  'font-normal',
  'font-medium',
  'font-semibold',
  'font-bold',
  'font-extrabold',
];

export const FONT_WEIGHT_LABELS_MY = [
  'အပါး (Normal)',
  'အလယ်အလတ် (Medium)',
  'စံနှုန်း (Semi-Bold)',
  'အထူ (Bold)',
  'အထူဆုံး (Extra-Bold)',
];

export const FONT_WEIGHT_LABELS_EN = [
  'Normal (400)',
  'Medium (500)',
  'Semi-Bold (600)',
  'Bold (700)',
  'Extra-Bold (800)',
];

export const TEXT_COLOR_OPTIONS: {
  id: OverlayTextColorId;
  labelMy: string;
  labelEn: string;
  textClass: string;
  swatchClass: string;
}[] = [
  {
    id: 'amber',
    labelMy: 'ရွှေဝါရောင် (Gold)',
    labelEn: 'Gold Amber',
    textClass: 'text-amber-300',
    swatchClass: 'bg-amber-300',
  },
  {
    id: 'white',
    labelMy: 'အဖြူရောင် (White)',
    labelEn: 'Pure White',
    textClass: 'text-white',
    swatchClass: 'bg-white',
  },
  {
    id: 'yellow',
    labelMy: 'အဝါနု (Soft Yellow)',
    labelEn: 'Soft Yellow',
    textClass: 'text-yellow-200',
    swatchClass: 'bg-yellow-200',
  },
  {
    id: 'emerald',
    labelMy: 'မြစိမ်းရောင် (Emerald)',
    labelEn: 'Emerald',
    textClass: 'text-emerald-300',
    swatchClass: 'bg-emerald-300',
  },
  {
    id: 'cyan',
    labelMy: 'မိုးပြာရောင် (Cyan)',
    labelEn: 'Cyan',
    textClass: 'text-cyan-300',
    swatchClass: 'bg-cyan-300',
  },
  {
    id: 'rose',
    labelMy: 'ပန်းရောင် (Rose)',
    labelEn: 'Rose Pink',
    textClass: 'text-rose-300',
    swatchClass: 'bg-rose-300',
  },
];

// Proportional Blur Strength matching BLUR_STRENGTH_CQMIN in videoRatioPreset.ts
export const BLUR_STRENGTH_CLASSES = [
  'backdrop-blur-none',
  'backdrop-blur-[0.8cqmin]',
  'backdrop-blur-[1.6cqmin]',
  'backdrop-blur-[2.8cqmin]',
  'backdrop-blur-[4.4cqmin]',
  'backdrop-blur-[6.5cqmin]',
  'backdrop-blur-[9.5cqmin]',
  'backdrop-blur-[13.5cqmin]',
];

export const BLUR_STRENGTH_LABELS = [
  'Off (0%)',
  'Subtle (0.8%)',
  'XS (1.6%)',
  'SM (2.8%)',
  'MD (4.4%)',
  'LG (6.5%)',
  'XL (9.5%)',
  '2XL (13.5%)',
];

export const BG_OPACITY_CLASSES = [
  'bg-black/0 border-transparent',
  'bg-black/20 border-white/5',
  'bg-black/35 border-white/10',
  'bg-black/50 border-white/10',
  'bg-black/65 border-white/15',
  'bg-black/75 border-white/15',
  'bg-black/85 border-white/20',
  'bg-black/95 border-white/25',
];

export const BG_OPACITY_LABELS = ['0%', '20%', '35%', '50%', '65%', '75%', '85%', '95%'];

// Proportional Box Padding & Radius matching BOX_PADDING_CQMIN in videoRatioPreset.ts
export const BOX_PADDING_CLASSES = [
  'px-[1.6cqmin] py-[0.6cqmin] rounded-[0.8cqmin]',
  'px-[2.4cqmin] py-[1.0cqmin] rounded-[1.2cqmin]',
  'px-[3.4cqmin] py-[1.6cqmin] rounded-[1.6cqmin]',
  'px-[4.8cqmin] py-[2.4cqmin] rounded-[2.2cqmin]',
  'px-[6.4cqmin] py-[3.2cqmin] rounded-[2.4cqmin]',
  'px-[8.0cqmin] py-[4.0cqmin] rounded-[3.0cqmin]',
];

export const BOX_PADDING_LABELS = ['XS', 'SM', 'MD (Default)', 'LG', 'XL', '2XL'];

// Proportional Box Widths matching BOX_WIDTH_RATIOS = [0.38, 0.52, 0.66, 0.78, 0.88, 0.96]
export const BOX_WIDTH_CLASSES = [
  'max-w-[38%] w-auto',
  'max-w-[52%] w-auto',
  'max-w-[66%] w-auto',
  'max-w-[78%] w-auto',
  'max-w-[88%] w-[88%]',
  'max-w-[96%] w-[96%]',
];

export const BOX_WIDTH_LABELS = ['38% Compact', '52% Medium', '66% Wide', '78% Cinema', '88% Bar', '96% Full Bar'];

export function loadSavedOverlayStyle(): OverlayStyleConfig {
  try {
    const raw = localStorage.getItem(OVERLAY_STYLE_STORAGE_KEY);
    if (!raw) return DEFAULT_OVERLAY_STYLE;
    const parsed = JSON.parse(raw) as Partial<OverlayStyleConfig>;
    const legacyX = typeof parsed.xStep === 'number' ? 10 + parsed.xStep * 5 : 50;
    const legacyY = typeof parsed.yStep === 'number' ? 5 + parsed.yStep * 5 : 84;
    return {
      ...DEFAULT_OVERLAY_STYLE,
      ...parsed,
      xPercent: typeof parsed.xPercent === 'number' ? parsed.xPercent : legacyX,
      yPercent: typeof parsed.yPercent === 'number' ? parsed.yPercent : legacyY,
      blurBoxMode: parsed.blurBoxMode ?? 'auto_fit',
      blurXPercent:
        typeof parsed.blurXPercent === 'number'
          ? parsed.blurXPercent
          : typeof parsed.xPercent === 'number'
          ? parsed.xPercent
          : legacyX,
      blurYPercent:
        typeof parsed.blurYPercent === 'number'
          ? parsed.blurYPercent
          : typeof parsed.yPercent === 'number'
          ? parsed.yPercent
          : legacyY,
      blurWidthPercent:
        typeof parsed.blurWidthPercent === 'number' ? parsed.blurWidthPercent : 76,
      blurHeightPercent:
        typeof parsed.blurHeightPercent === 'number' ? parsed.blurHeightPercent : 10,
      maxCharsPerScreen:
        typeof parsed.maxCharsPerScreen === 'number' ? parsed.maxCharsPerScreen : 48,
      autoFitByRatio: typeof parsed.autoFitByRatio === 'boolean' ? parsed.autoFitByRatio : true,
      showVisualCaptions:
        typeof parsed.showVisualCaptions === 'boolean' ? parsed.showVisualCaptions : true,
      visualCaptionFontSizeStep:
        typeof parsed.visualCaptionFontSizeStep === 'number'
          ? parsed.visualCaptionFontSizeStep
          : typeof parsed.fontSizeStep === 'number'
          ? parsed.fontSizeStep
          : 2,
      maskMode: parsed.maskMode === 'solid_bar' ? 'solid_bar' : 'frosted_blur',
      maskDarkOpacity:
        typeof parsed.maskDarkOpacity === 'number' && Number.isFinite(parsed.maskDarkOpacity)
          ? Math.max(0, Math.min(100, Math.round(parsed.maskDarkOpacity)))
          : DEFAULT_OVERLAY_STYLE.maskDarkOpacity,
      mirrorVideo: Boolean(parsed.mirrorVideo),
      videoZoom: clampVideoZoom(parsed.videoZoom),
      enableChannelBranding: Boolean(parsed.enableChannelBranding),
      channelHandle: sanitizeChannelHandle(parsed.channelHandle),
      logoDataUrl: sanitizeLogoDataUrl(parsed.logoDataUrl),
      logoPosition: sanitizeLogoPosition(parsed.logoPosition),
      logoScalePct: clampLogoScalePct(parsed.logoScalePct),
      logoOpacity: clampLogoOpacity(parsed.logoOpacity),
    };
  } catch {
    return DEFAULT_OVERLAY_STYLE;
  }
}
