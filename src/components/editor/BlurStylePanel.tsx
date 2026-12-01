import React from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Eye,
  EyeOff,
  Layers,
  Loader2,
  Move,
  RotateCcw,
  Scissors,
  Sparkles,
} from 'lucide-react';
import { BlurBoxMode, OverlayStyleConfig, UILanguage } from '../../types/subtitle';
import type { AutoBlurDetectionResult } from '../../utils/autoBlurDetector';
import {
  VideoAspectPresetMeta,
  buildAutoFixedOverlayStyle,
  clampVideoZoom,
  resolveOverlayMaskCover,
} from '../../utils/videoRatioPreset';
import {
  BG_OPACITY_CLASSES,
  BLUR_STRENGTH_CLASSES,
  BLUR_STRENGTH_LABELS,
  BOX_PADDING_CLASSES,
  BOX_PADDING_LABELS,
  BOX_WIDTH_CLASSES,
  BOX_WIDTH_LABELS,
  BURMESE_FONT_SIZE_CLASSES,
  DEFAULT_OVERLAY_STYLE,
  FONT_SIZE_LABELS,
  FONT_WEIGHT_CLASSES,
  FONT_WEIGHT_LABELS_EN,
  FONT_WEIGHT_LABELS_MY,
  TEXT_COLOR_OPTIONS,
} from './overlayStyleConstants';

export interface BlurStylePanelProps {
  uiLanguage: UILanguage;
  overlayStyle: OverlayStyleConfig;
  onUpdateOverlayStyle: (partial: Partial<OverlayStyleConfig>) => void;
  onResetOverlayStyle: (next: OverlayStyleConfig) => void;
  activeAspectPreset: VideoAspectPresetMeta;
  maxCharsPerScreen: number;
  autoBlurResult?: AutoBlurDetectionResult | null;
  isDetectingAutoBlur?: boolean;
  onRunAutoBlurDetection?: () => void;
}

export const BlurStylePanel: React.FC<BlurStylePanelProps> = ({
  uiLanguage,
  overlayStyle,
  onUpdateOverlayStyle,
  onResetOverlayStyle,
  activeAspectPreset,
  maxCharsPerScreen,
  autoBlurResult,
  isDetectingAutoBlur = false,
  onRunAutoBlurDetection,
}) => {
  const textXPct = Math.max(
    2,
    Math.min(98, Math.round(overlayStyle.xPercent ?? 10 + overlayStyle.xStep * 5))
  );
  const textYPct = Math.max(
    2,
    Math.min(98, Math.round(overlayStyle.yPercent ?? 5 + overlayStyle.yStep * 5))
  );
  const blurMode: BlurBoxMode = overlayStyle.blurBoxMode ?? 'auto_fit';
  const blurXPct = Math.max(2, Math.min(98, Math.round(overlayStyle.blurXPercent ?? textXPct)));
  const blurYPct = Math.max(2, Math.min(98, Math.round(overlayStyle.blurYPercent ?? textYPct)));
  const blurWPct = Math.max(15, Math.min(100, Math.round(overlayStyle.blurWidthPercent ?? 76)));
  const blurHPct = Math.max(4, Math.min(35, Math.round(overlayStyle.blurHeightPercent ?? 10)));
  const maskCover = resolveOverlayMaskCover(overlayStyle);
  const currentZoom = clampVideoZoom(overlayStyle.videoZoom);
  const isMirrored = Boolean(overlayStyle.mirrorVideo);

  return (
    <div className="space-y-3">
      {/* Header + Quick Vertical Position Presets + Reset */}
      <div className="bg-slate-950/90 border border-slate-800/90 rounded-lg p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-slate-100 font-myanmar flex items-center gap-1.5">
            <Move className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
            <span>
              {uiLanguage === 'my'
                ? '1% အသေးစိတ် နေရာချိန်ညှိစနစ်'
                : '1% Fine Position Control'}
            </span>
          </span>
          <div className="flex items-center gap-1.5">
            {onRunAutoBlurDetection && (
              <button
                type="button"
                disabled={isDetectingAutoBlur}
                onClick={onRunAutoBlurDetection}
                title={
                  uiLanguage === 'my'
                    ? 'ဗီဒီယိုပေါ်ရှိ မူရင်းစာတန်းနေရာကို AI/Vision ဖြင့် အလိုအလျောက်ရှာဖွေ၍ Blur ဖုံးပေးရန်'
                    : 'Auto-detect burned-in subtitle coordinates & align Blur Box'
                }
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-600/25 hover:bg-emerald-600/40 text-emerald-200 border border-emerald-500/40 text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50 font-myanmar"
              >
                {isDetectingAutoBlur ? (
                  <Loader2 className="w-3 h-3 text-emerald-300 animate-spin" />
                ) : (
                  <Sparkles className="w-3 h-3 text-emerald-300" />
                )}
                <span>{uiLanguage === 'my' ? 'AI Auto-Blur' : 'AI Auto-Blur'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                onResetOverlayStyle(
                  buildAutoFixedOverlayStyle(activeAspectPreset.id, DEFAULT_OVERLAY_STYLE)
                )
              }
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-800 text-[11px] transition-colors cursor-pointer font-myanmar"
            >
              <RotateCcw className="w-3 h-3 text-amber-400" />
              <span>{uiLanguage === 'my' ? 'မူလအတိုင်း' : 'Reset'}</span>
            </button>
          </div>
        </div>

        {autoBlurResult && (
          <div className="px-2 py-1.5 rounded bg-emerald-950/35 border border-emerald-500/35 text-[10px] text-emerald-200 font-myanmar leading-snug">
            ✓ {uiLanguage === 'my' ? autoBlurResult.summaryMy : autoBlurResult.summaryEn}
          </div>
        )}

        <p className="text-[11px] text-slate-400 font-myanmar leading-snug">
          {uiLanguage === 'my'
            ? 'ဗီဒီယိုတင်လိုက်သည်နှင့် AI Auto-Blur က မူရင်းစာတန်းနေရာကို အလိုအလျောက် ချိန်ညှိပေးပါသည်။ လိုအပ်မှသာ Mouse သို့မဟုတ် ◄ ► ▲ ▼ ဖြင့် ထပ်ရွှေ့နိုင်ပါသည်။'
            : 'AI Auto-Blur automatically aligns the blur box to burned-in subtitles. Drag on the Video Preview or use 1% sliders only if manual fine-tuning is needed.'}
        </p>

        <div className="grid grid-cols-3 gap-1.5 pt-1">
          <button
            type="button"
            onClick={() => onUpdateOverlayStyle({ xPercent: 50, yPercent: 12 })}
            className={`px-2 py-1 rounded text-[11px] font-medium border transition-colors cursor-pointer font-myanmar ${
              textYPct <= 20 && textXPct === 50
                ? 'bg-indigo-600/30 border-indigo-500/60 text-indigo-200'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            {uiLanguage === 'my' ? 'အပေါ် (12%)' : 'Top (12%)'}
          </button>
          <button
            type="button"
            onClick={() => onUpdateOverlayStyle({ xPercent: 50, yPercent: 50 })}
            className={`px-2 py-1 rounded text-[11px] font-medium border transition-colors cursor-pointer font-myanmar ${
              textYPct === 50 && textXPct === 50
                ? 'bg-indigo-600/30 border-indigo-500/60 text-indigo-200'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            {uiLanguage === 'my' ? 'အလယ် (50%)' : 'Center (50%)'}
          </button>
          <button
            type="button"
            onClick={() => onUpdateOverlayStyle({ xPercent: 50, yPercent: 84 })}
            className={`px-2 py-1 rounded text-[11px] font-medium border transition-colors cursor-pointer font-myanmar ${
              textYPct === 84 && textXPct === 50
                ? 'bg-indigo-600/30 border-indigo-500/60 text-indigo-200'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            {uiLanguage === 'my' ? 'အောက်ခြေ (84%)' : 'Bottom (84%)'}
          </button>
        </div>
      </div>

      {/* Blur Box Mode Selector */}
      <div className="bg-slate-950/90 border border-slate-800/90 rounded-lg p-3 space-y-2">
        <span className="text-xs font-semibold text-slate-200 font-myanmar flex items-center gap-1.5">
          <Layers className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
          <span>
            {uiLanguage === 'my'
              ? 'Blur အကွက် နှင့် စာတန်းထိုး နေရာချပုံစံ'
              : 'Blur Box & Subtitle Mode'}
          </span>
        </span>
        <div className="grid grid-cols-1 gap-1.5">
          {(
            [
              {
                id: 'fixed_bar',
                labelMy: '၁။ အမြဲဖုံး ပုံသေ Blur တန်း (Always-On Fixed Bar)',
                labelEn: '1. Always-On Fixed Blur Bar',
              },
              {
                id: 'independent',
                labelMy: '၂။ Blur နှင့် စာသား သီးခြားစီ လွတ်လပ်စွာ ရွှေ့ရန်',
                labelEn: '2. Independent Free Blur & Text',
              },
            ] as const
          ).map((m) => {
            const isSelected =
              m.id === 'fixed_bar'
                ? blurMode === 'fixed_bar' || blurMode === 'auto_fit'
                : blurMode === 'independent';
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => onUpdateOverlayStyle({ blurBoxMode: m.id })}
                className={`px-2.5 py-1.5 rounded-md text-xs font-medium border transition-colors cursor-pointer font-myanmar text-left ${
                  isSelected
                    ? 'bg-cyan-600/25 border-cyan-500/70 text-cyan-200 font-semibold'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                {uiLanguage === 'my' ? m.labelMy : m.labelEn}
              </button>
            );
          })}
        </div>

        <p className="text-[10.5px] text-emerald-300/90 bg-emerald-950/30 border border-emerald-500/25 rounded px-2 py-1 font-myanmar leading-snug">
          {uiLanguage === 'my'
            ? '✓ Blur သည် စာတန်းထိုးအချိန်အလိုက် ပေါ်လိုက်ပျောက်လိုက် မဖြစ်တော့ဘဲ ဗီဒီယိုတစ်လျှောက်လုံး မူရင်းစာသားကို အမြဲဖုံးထားပေးပါမည်။'
            : '✓ Blur stays permanently active across 100% of the video — never flickering on/off with subtitle timestamps.'}
        </p>

        {/* Quick Toggle: Show / Hide Subtitle Text while keeping Blur ON */}
        <button
          type="button"
          onClick={() =>
            onUpdateOverlayStyle({ hideSubtitleText: !overlayStyle.hideSubtitleText })
          }
          className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-md text-xs font-semibold border transition-colors cursor-pointer font-myanmar ${
            overlayStyle.hideSubtitleText
              ? 'bg-amber-600/25 border-amber-500/60 text-amber-200'
              : 'bg-slate-900 border-slate-800 text-slate-300 hover:text-white hover:border-slate-700'
          }`}
        >
          <span className="inline-flex items-center gap-1.5">
            {overlayStyle.hideSubtitleText ? (
              <EyeOff className="w-3.5 h-3.5 text-amber-300 shrink-0" />
            ) : (
              <Eye className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            )}
            <span>
              {overlayStyle.hideSubtitleText
                ? uiLanguage === 'my'
                  ? 'စာသား ဖျောက်ထားသည် (Blur သီးသန့်)'
                  : 'Text Hidden (Blur Only)'
                : uiLanguage === 'my'
                ? 'စာတန်းထိုး စာသား ဖော်ပြနေသည်'
                : 'Subtitle Text Visible'}
            </span>
          </span>
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-black/40 border border-white/10">
            {overlayStyle.hideSubtitleText
              ? uiLanguage === 'my'
                ? 'ပြန်ဖွင့်ရန်'
                : 'Show'
              : uiLanguage === 'my'
              ? 'ဖျောက်ရန်'
              : 'Hide'}
          </span>
        </button>
      </div>

      {/* 1% Sliders for Subtitle X/Y and Blur Box X/Y/Width/Height */}
      <div className="bg-slate-950/90 border border-slate-800/90 rounded-lg p-3 space-y-3">
        {/* Text X */}
        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-300 font-medium font-myanmar">
              {uiLanguage === 'my' ? 'စာတန်း ဘယ်/ညာ (Text X)' : 'Subtitle X'}
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => onUpdateOverlayStyle({ xPercent: textXPct - 1 })}
                className="p-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 cursor-pointer"
              >
                <ChevronLeft className="w-3 h-3" />
              </button>
              <span className="font-mono-tabular text-indigo-400 font-semibold text-[11px] min-w-[34px] text-center">
                {textXPct}%
              </span>
              <button
                type="button"
                onClick={() => onUpdateOverlayStyle({ xPercent: textXPct + 1 })}
                className="p-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 cursor-pointer"
              >
                <ChevronRight className="w-3 h-3" />
              </button>
            </div>
          </div>
          <input
            type="range"
            min={2}
            max={98}
            step={1}
            value={textXPct}
            onChange={(e) => onUpdateOverlayStyle({ xPercent: parseInt(e.target.value, 10) })}
            className="w-full accent-indigo-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
          />
        </div>

        {/* Text Y */}
        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-300 font-medium font-myanmar">
              {uiLanguage === 'my' ? 'စာတန်း အပေါ်/အောက် (Text Y)' : 'Subtitle Y'}
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => onUpdateOverlayStyle({ yPercent: textYPct - 1 })}
                className="p-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 cursor-pointer"
              >
                <ChevronUp className="w-3 h-3" />
              </button>
              <span className="font-mono-tabular text-indigo-400 font-semibold text-[11px] min-w-[34px] text-center">
                {textYPct}%
              </span>
              <button
                type="button"
                onClick={() => onUpdateOverlayStyle({ yPercent: textYPct + 1 })}
                className="p-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 cursor-pointer"
              >
                <ChevronDown className="w-3 h-3" />
              </button>
            </div>
          </div>
          <input
            type="range"
            min={2}
            max={98}
            step={1}
            value={textYPct}
            onChange={(e) => onUpdateOverlayStyle({ yPercent: parseInt(e.target.value, 10) })}
            className="w-full accent-indigo-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
          />
        </div>

        {/* Independent Blur X & Y */}
        {blurMode === 'independent' && (
          <div className="pt-2 border-t border-cyan-900/50 space-y-2.5">
            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs">
                <span className="text-cyan-200 font-medium font-myanmar">
                  {uiLanguage === 'my' ? 'Blur အကွက် ဘယ်/ညာ (Blur X)' : 'Blur Box X'}
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onUpdateOverlayStyle({ blurXPercent: blurXPct - 1 })}
                    className="p-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-cyan-700/60 text-cyan-200 cursor-pointer"
                  >
                    <ChevronLeft className="w-3 h-3" />
                  </button>
                  <span className="font-mono-tabular text-cyan-300 font-semibold text-[11px] min-w-[34px] text-center">
                    {blurXPct}%
                  </span>
                  <button
                    type="button"
                    onClick={() => onUpdateOverlayStyle({ blurXPercent: blurXPct + 1 })}
                    className="p-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-cyan-700/60 text-cyan-200 cursor-pointer"
                  >
                    <ChevronRight className="w-3 h-3" />
                  </button>
                </div>
              </div>
              <input
                type="range"
                min={2}
                max={98}
                step={1}
                value={blurXPct}
                onChange={(e) =>
                  onUpdateOverlayStyle({ blurXPercent: parseInt(e.target.value, 10) })
                }
                className="w-full accent-cyan-400 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
              />
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs">
                <span className="text-cyan-200 font-medium font-myanmar">
                  {uiLanguage === 'my' ? 'Blur အကွက် အပေါ်/အောက် (Blur Y)' : 'Blur Box Y'}
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onUpdateOverlayStyle({ blurYPercent: blurYPct - 1 })}
                    className="p-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-cyan-700/60 text-cyan-200 cursor-pointer"
                  >
                    <ChevronUp className="w-3 h-3" />
                  </button>
                  <span className="font-mono-tabular text-cyan-300 font-semibold text-[11px] min-w-[34px] text-center">
                    {blurYPct}%
                  </span>
                  <button
                    type="button"
                    onClick={() => onUpdateOverlayStyle({ blurYPercent: blurYPct + 1 })}
                    className="p-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-cyan-700/60 text-cyan-200 cursor-pointer"
                  >
                    <ChevronDown className="w-3 h-3" />
                  </button>
                </div>
              </div>
              <input
                type="range"
                min={2}
                max={98}
                step={1}
                value={blurYPct}
                onChange={(e) =>
                  onUpdateOverlayStyle({ blurYPercent: parseInt(e.target.value, 10) })
                }
                className="w-full accent-cyan-400 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
              />
            </div>
          </div>
        )}

        {/* Blur Width % & Height % (Always visible for consistent Permanent Blur sizing) */}
        <div className="pt-2 border-t border-cyan-900/50 space-y-2.5">
          <div className="space-y-1">
            <div className="flex items-center justify-between text-xs">
              <span className="text-cyan-200 font-medium font-myanmar">
                {uiLanguage === 'my' ? 'Blur အကျယ် (Blur Width %)' : 'Blur Width %'}
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => onUpdateOverlayStyle({ blurWidthPercent: blurWPct - 1 })}
                  className="p-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-cyan-700/60 text-cyan-200 cursor-pointer"
                >
                  <ChevronLeft className="w-3 h-3" />
                </button>
                <span className="font-mono-tabular text-cyan-300 font-semibold text-[11px] min-w-[34px] text-center">
                  {blurWPct}%
                </span>
                <button
                  type="button"
                  onClick={() => onUpdateOverlayStyle({ blurWidthPercent: blurWPct + 1 })}
                  className="p-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-cyan-700/60 text-cyan-200 cursor-pointer"
                >
                  <ChevronRight className="w-3 h-3" />
                </button>
              </div>
            </div>
            <input
              type="range"
              min={15}
              max={100}
              step={1}
              value={blurWPct}
              onChange={(e) =>
                onUpdateOverlayStyle({ blurWidthPercent: parseInt(e.target.value, 10) })
              }
              className="w-full accent-cyan-400 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
            />
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between text-xs">
              <span className="text-cyan-200 font-medium font-myanmar">
                {uiLanguage === 'my' ? 'Blur အမြင့် (Blur Height %)' : 'Blur Height %'}
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => onUpdateOverlayStyle({ blurHeightPercent: blurHPct - 1 })}
                  className="p-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-cyan-700/60 text-cyan-200 cursor-pointer"
                >
                  <ChevronDown className="w-3 h-3" />
                </button>
                <span className="font-mono-tabular text-cyan-300 font-semibold text-[11px] min-w-[34px] text-center">
                  {blurHPct}%
                </span>
                <button
                  type="button"
                  onClick={() => onUpdateOverlayStyle({ blurHeightPercent: blurHPct + 1 })}
                  className="p-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-cyan-700/60 text-cyan-200 cursor-pointer"
                >
                  <ChevronUp className="w-3 h-3" />
                </button>
              </div>
            </div>
            <input
              type="range"
              min={4}
              max={35}
              step={1}
              value={blurHPct}
              onChange={(e) =>
                onUpdateOverlayStyle({ blurHeightPercent: parseInt(e.target.value, 10) })
              }
              className="w-full accent-cyan-400 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
            />
          </div>
        </div>
      </div>

      {/* Max Chars Per Screen (Prevent Scene Obstruction) */}
      <div className="bg-slate-950/90 border border-slate-800/90 rounded-lg p-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-slate-200 font-myanmar flex items-center gap-1.5">
            <Scissors className="w-3.5 h-3.5 text-violet-400 shrink-0" />
            <span>
              {uiLanguage === 'my'
                ? 'တစ်ခါပြ စာလုံးရေ ကန့်သတ်ချက်'
                : 'Max Chars Per Screen'}
            </span>
          </span>
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          {(
            [
              { val: 34, labelMy: '≤ ၃၄ လုံး (အတို)', labelEn: '≤ 34 Chars' },
              { val: 48, labelMy: '≤ ၄၈ လုံး (စံနှုန်း)', labelEn: '≤ 48 Chars' },
              { val: 68, labelMy: '≤ ၆၈ လုံး (အလတ်)', labelEn: '≤ 68 Chars' },
              { val: 0, labelMy: 'အကန့်အသတ်မဲ့', labelEn: 'No Limit' },
            ] as const
          ).map((opt) => (
            <button
              key={opt.val}
              type="button"
              onClick={() => onUpdateOverlayStyle({ maxCharsPerScreen: opt.val })}
              className={`px-2 py-1.5 rounded-md text-xs font-medium border transition-colors cursor-pointer font-myanmar text-center ${
                maxCharsPerScreen === opt.val
                  ? 'bg-violet-600/25 border-violet-500/70 text-violet-200 font-semibold'
                  : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              {uiLanguage === 'my' ? opt.labelMy : opt.labelEn}
            </button>
          ))}
        </div>
      </div>

      {/* Font Size, Weight, Blur Strength, Opacity & Color */}
      <div className="bg-slate-950/90 border border-slate-800/90 rounded-lg p-3 space-y-2.5">
        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-300 font-myanmar">
              {uiLanguage === 'my' ? 'စာလုံး အရွယ်အစား (Font Size)' : 'Font Size'}
            </span>
            <span className="font-mono-tabular text-indigo-400 font-semibold text-[11px]">
              {FONT_SIZE_LABELS[overlayStyle.fontSizeStep]}
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={BURMESE_FONT_SIZE_CLASSES.length - 1}
            step={1}
            value={overlayStyle.fontSizeStep}
            onChange={(e) =>
              onUpdateOverlayStyle({ fontSizeStep: parseInt(e.target.value, 10) })
            }
            className="w-full accent-indigo-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
          />
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-300 font-myanmar">
              {uiLanguage === 'my' ? 'စာလုံး အထူအပါး (Weight)' : 'Font Weight'}
            </span>
            <span className="font-mono-tabular text-indigo-400 font-semibold text-[11px] font-myanmar">
              {uiLanguage === 'my'
                ? FONT_WEIGHT_LABELS_MY[overlayStyle.fontWeightStep]
                : FONT_WEIGHT_LABELS_EN[overlayStyle.fontWeightStep]}
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={FONT_WEIGHT_CLASSES.length - 1}
            step={1}
            value={overlayStyle.fontWeightStep}
            onChange={(e) =>
              onUpdateOverlayStyle({ fontWeightStep: parseInt(e.target.value, 10) })
            }
            className="w-full accent-indigo-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
          />
        </div>

        {/* Mask Mode Toggle: Frosted Blur vs Solid Black Bar */}
        <div className="space-y-1.5 pt-1 border-t border-slate-800/80">
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-300 font-medium font-myanmar">
              {uiLanguage === 'my' ? 'မူရင်းစာတန်း ဖုံးကွယ်ပုံ (Mask Mode)' : 'Subtitle Mask Mode'}
            </span>
            <span className="font-mono-tabular text-[10.5px] text-cyan-300 font-semibold">
              {maskCover.isSolidBar ? 'Solid Bar' : 'Frosted Blur'}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {(
              [
                {
                  id: 'frosted_blur',
                  labelMy: 'Frosted Blur + အရိပ်',
                  labelEn: 'Frosted Blur',
                },
                {
                  id: 'solid_bar',
                  labelMy: 'Solid Black Bar (100%)',
                  labelEn: 'Solid Black Bar',
                },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => onUpdateOverlayStyle({ maskMode: opt.id })}
                className={`px-2 py-1.5 rounded-md text-[11px] font-medium border transition-colors cursor-pointer font-myanmar ${
                  maskCover.maskMode === opt.id
                    ? 'bg-cyan-600/25 border-cyan-500/70 text-cyan-200 font-semibold'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                {uiLanguage === 'my' ? opt.labelMy : opt.labelEn}
              </button>
            ))}
          </div>
        </div>

        <div className={`space-y-1 transition-opacity ${maskCover.isSolidBar ? 'opacity-45' : ''}`}>
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-300 font-myanmar">
              {uiLanguage === 'my' ? 'Blur အထူအပါး (Strength)' : 'Blur Intensity'}
            </span>
            <span className="font-mono-tabular text-indigo-400 font-semibold text-[11px]">
              {maskCover.isSolidBar
                ? uiLanguage === 'my'
                  ? 'Solid Bar ဖွင့်ထားသည်'
                  : 'Off (Solid Bar)'
                : BLUR_STRENGTH_LABELS[overlayStyle.blurStep]}
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={BLUR_STRENGTH_CLASSES.length - 1}
            step={1}
            disabled={maskCover.isSolidBar}
            value={overlayStyle.blurStep}
            onChange={(e) => onUpdateOverlayStyle({ blurStep: parseInt(e.target.value, 10) })}
            className="w-full accent-indigo-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg disabled:cursor-not-allowed"
          />
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-300 font-myanmar">
              {uiLanguage === 'my' ? 'အမည်းရောင် ဖုံးအုပ်မှု (Mask Dark Opacity)' : 'Mask Dark Opacity'}
            </span>
            <span className="font-mono-tabular text-indigo-400 font-semibold text-[11px]">
              {maskCover.isSolidBar
                ? `${Math.round(maskCover.effectiveBgOpacity * 100)}% (Solid)`
                : `${maskCover.darkOpacityPct}%`}
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            value={maskCover.darkOpacityPct}
            onChange={(e) => {
              const pct = Math.max(0, Math.min(100, parseInt(e.target.value, 10)));
              const approxStep = Math.max(
                0,
                Math.min(BG_OPACITY_CLASSES.length - 1, Math.round((pct / 100) * 7))
              );
              onUpdateOverlayStyle({ maskDarkOpacity: pct, bgOpacityStep: approxStep });
            }}
            className="w-full accent-indigo-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
          />
        </div>

        {/* Preview & FFmpeg Render Transform: Mirror Flip + Center Zoom (100% - 150%) */}
        <div className="pt-2 border-t border-slate-800/80 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-300 font-myanmar">
              {uiLanguage === 'my'
                ? 'ဗီဒီယို Mirror Flip နှင့် Center Zoom'
                : 'Video Mirror & Center Zoom'}
            </span>
            {(isMirrored || currentZoom > 1.0) && (
              <button
                type="button"
                onClick={() => onUpdateOverlayStyle({ mirrorVideo: false, videoZoom: 1.0 })}
                className="text-[10.5px] px-1.5 py-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-amber-300 cursor-pointer font-myanmar"
              >
                {uiLanguage === 'my' ? 'ပြန်စမည်' : 'Reset'}
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => onUpdateOverlayStyle({ mirrorVideo: !isMirrored })}
            className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-xs font-medium border transition-colors cursor-pointer font-myanmar ${
              isMirrored
                ? 'bg-indigo-600/25 border-indigo-500/70 text-indigo-200 font-semibold'
                : 'bg-slate-900 border-slate-800 text-slate-300 hover:text-white'
            }`}
          >
            <span>
              {uiLanguage === 'my'
                ? '⇄ ဗီဒီယို ဘယ်/ညာ ပြောင်းပြန်လှန်မည် (Mirror Video)'
                : '⇄ Mirror Video (Horizontal Flip)'}
            </span>
            <span className="text-[10px] font-mono-tabular px-1.5 py-0.5 rounded bg-black/40 border border-white/10">
              {isMirrored ? 'ON' : 'OFF'}
            </span>
          </button>

          <div className="space-y-1">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-300 font-myanmar">
                {uiLanguage === 'my'
                  ? 'အလယ်ဗဟို Zoom ချဲ့ရန် (ဘေး Watermark ဖြတ်ထုတ်)'
                  : 'Center Video Zoom (Crop Edges)'}
              </span>
              <span className="font-mono-tabular text-indigo-400 font-semibold text-[11px]">
                {Math.round(currentZoom * 100)}%
              </span>
            </div>
            <input
              type="range"
              min={1.0}
              max={1.5}
              step={0.05}
              value={currentZoom}
              onChange={(e) =>
                onUpdateOverlayStyle({
                  videoZoom: clampVideoZoom(parseFloat(e.target.value)),
                })
              }
              className="w-full accent-indigo-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
            />
          </div>
        </div>

        {blurMode === 'auto_fit' && (
          <div className="grid grid-cols-2 gap-2 pt-1">
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-400 font-myanmar">Padding</span>
                <span className="font-mono-tabular text-indigo-400">
                  {BOX_PADDING_LABELS[overlayStyle.boxPaddingStep]}
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={BOX_PADDING_CLASSES.length - 1}
                step={1}
                value={overlayStyle.boxPaddingStep}
                onChange={(e) =>
                  onUpdateOverlayStyle({ boxPaddingStep: parseInt(e.target.value, 10) })
                }
                className="w-full accent-indigo-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
              />
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-400 font-myanmar">Max Width</span>
                <span className="font-mono-tabular text-indigo-400">
                  {BOX_WIDTH_LABELS[overlayStyle.boxWidthStep]}
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={BOX_WIDTH_CLASSES.length - 1}
                step={1}
                value={overlayStyle.boxWidthStep}
                onChange={(e) =>
                  onUpdateOverlayStyle({ boxWidthStep: parseInt(e.target.value, 10) })
                }
                className="w-full accent-indigo-500 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
              />
            </div>
          </div>
        )}

        {/* Font Color Swatches */}
        <div className="pt-2 border-t border-slate-800/80 space-y-1.5">
          <span className="block text-[11px] font-medium text-slate-300 font-myanmar">
            {uiLanguage === 'my' ? 'စာလုံး အရောင် ရွေးရန်:' : 'Subtitle Font Color:'}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {TEXT_COLOR_OPTIONS.map((colorOpt) => {
              const isSelected = overlayStyle.textColor === colorOpt.id;
              return (
                <button
                  key={colorOpt.id}
                  type="button"
                  onClick={() => onUpdateOverlayStyle({ textColor: colorOpt.id })}
                  className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-[11px] font-medium border transition-colors cursor-pointer font-myanmar ${
                    isSelected
                      ? 'bg-slate-800 border-indigo-500 text-slate-100 ring-1 ring-indigo-500/50'
                      : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <span className={`w-2.5 h-2.5 rounded-full ${colorOpt.swatchClass}`} />
                  <span>{uiLanguage === 'my' ? colorOpt.labelMy : colorOpt.labelEn}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Track 2: Floating Visual OCR Captions Visibility & Independent Font Size */}
      <div className="bg-slate-950/90 border border-cyan-500/35 rounded-lg p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <span className="block text-xs font-semibold text-cyan-200 font-myanmar">
              {uiLanguage === 'my'
                ? 'ဖန်သားပြင်ပေါ်က OCR စာတန်းများ (Floating OCR)'
                : 'Floating Visual OCR Captions'}
            </span>
            <span className="block text-[10px] text-slate-400 font-myanmar">
              {uiLanguage === 'my'
                ? 'ဗီဒီယိုပေါ်ရှိ မူရင်းစာသားအနီးတွင် ပြသသော Floating စာတန်း'
                : 'On-screen captions positioned near original video text'}
            </span>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={overlayStyle.showVisualCaptions !== false}
            onClick={() =>
              onUpdateOverlayStyle({
                showVisualCaptions: overlayStyle.showVisualCaptions === false,
              })
            }
            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer ${
              overlayStyle.showVisualCaptions !== false
                ? 'bg-cyan-500 border-cyan-400'
                : 'bg-slate-800 border-slate-700'
            }`}
            title={
              uiLanguage === 'my'
                ? 'Floating OCR စာတန်းများ ပြရန် / ဖျောက်ရန်'
                : 'Show or hide Floating Visual OCR captions'
            }
          >
            <span
              className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                overlayStyle.showVisualCaptions !== false ? 'translate-x-4' : 'translate-x-0.5'
              }`}
            />
          </button>
        </div>

        {overlayStyle.showVisualCaptions !== false && (
          <div className="space-y-1 pt-1 border-t border-slate-800/80">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-300 font-myanmar">
                {uiLanguage === 'my'
                  ? 'Floating OCR စာလုံးအရွယ်အစား'
                  : 'Floating OCR Font Size'}
              </span>
              <span className="font-mono-tabular text-cyan-400 font-semibold text-[11px]">
                {
                  FONT_SIZE_LABELS[
                    overlayStyle.visualCaptionFontSizeStep ?? overlayStyle.fontSizeStep
                  ]
                }
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={BURMESE_FONT_SIZE_CLASSES.length - 1}
              step={1}
              value={overlayStyle.visualCaptionFontSizeStep ?? overlayStyle.fontSizeStep}
              onChange={(e) =>
                onUpdateOverlayStyle({
                  visualCaptionFontSizeStep: parseInt(e.target.value, 10),
                })
              }
              className="w-full accent-cyan-400 cursor-pointer h-1.5 bg-slate-800 rounded-lg"
            />
          </div>
        )}
      </div>
    </div>
  );
};
