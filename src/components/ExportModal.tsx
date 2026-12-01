import React, { useEffect, useState } from 'react';
import {
  Check,
  Clapperboard,
  Copy,
  Download,
  FileCode2,
  FileDown,
  FileText,
  Flame,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react';
import {
  LogLevel,
  MasterPromoLock,
  OverlayDisplayMode,
  OverlayStyleConfig,
  PreviewSourceMode,
  PromoKitResult,
  ProjectSourceMetadata,
  SrtStylingConfig,
  SubtitleSegment,
  TargetLanguageMode,
  UILanguage,
} from '../types/subtitle';
import { PromoKitPanel } from './PromoKitPanel';
import {
  HardsubRenderPanel,
  LiveHardsubRenderStatus,
} from './editor/HardsubRenderPanel';

export type ExportModalTab = 'subtitles' | 'hardsub_mp4';

interface ExportModalProps {
  isOpen: boolean;
  initialTab?: ExportModalTab;
  onClose: () => void;
  uiLanguage: UILanguage;
  targetLanguage: TargetLanguageMode;
  slangMode: boolean;
  isEnglishSource: boolean;
  segments: SubtitleSegment[];
  subtitleSegments?: SubtitleSegment[];
  recapSegments?: SubtitleSegment[];
  selectedSegment: SubtitleSegment | null;
  mediaFile: File | null;
  overlayMode: OverlayDisplayMode;
  overlayStyle: OverlayStyleConfig;
  onUpdateOverlayStyle?: (partial: Partial<OverlayStyleConfig>) => void;
  baseFileName: string;
  srtStylingConfig: SrtStylingConfig;
  videoDimensions: { width: number; height: number } | null;
  isProcessing: boolean;
  onPauseVideo: () => void;
  onRequestSelectVideo: () => void;
  onAppendLog?: (stage: string, message: string, level?: LogLevel) => void;
  onDownloadPrimarySrt: () => void;
  onDownloadPerfectMyanmarSrt: () => void;
  onDownloadSlangMyanmarSrt: () => void;
  onDownloadBilingualSrt: () => void;
  onDownloadEnglishSrt: () => void;
  onDownloadCustomStyledSrt: (config: SrtStylingConfig) => void;
  onDownloadCustomStyledAss: (
    config: SrtStylingConfig,
    videoDimensions?: { width: number; height: number } | null
  ) => void;
  onCopyCustomStyledSrt: (config: SrtStylingConfig) => Promise<boolean> | boolean;
  onOpenStyleHighlights?: () => void;
  onRenderStateChange?: (status: LiveHardsubRenderStatus) => void;
  previewSourceMode?: PreviewSourceMode;
  promoKit?: PromoKitResult | null;
  isGeneratingPromoKit?: boolean;
  canGeneratePromoKit?: boolean;
  onGeneratePromoKit?: () => void;
  onRegeneratePromoKit?: () => void;
  projectTitle?: string;
  projectScopeKey?: string;
  getPreviewCurrentTime?: () => number;
  onSeekPreview?: (sec: number) => void;
  sourceMetadata?: ProjectSourceMetadata;
  masterPromoLock?: MasterPromoLock;
  partNumber?: number;
  totalParts?: number;
  onUpdateMasterPromoLock?: (patch: Partial<MasterPromoLock>) => void;
  onUpdateSourceMetadata?: (patch: Partial<ProjectSourceMetadata>) => void;
}

export const ExportModal: React.FC<ExportModalProps> = ({
  isOpen,
  initialTab = 'subtitles',
  onClose,
  uiLanguage,
  targetLanguage,
  slangMode,
  isEnglishSource,
  segments,
  subtitleSegments,
  recapSegments,
  selectedSegment,
  mediaFile,
  overlayMode,
  overlayStyle,
  onUpdateOverlayStyle,
  baseFileName,
  srtStylingConfig,
  videoDimensions,
  isProcessing,
  onPauseVideo,
  onRequestSelectVideo,
  onAppendLog,
  onDownloadPrimarySrt,
  onDownloadPerfectMyanmarSrt,
  onDownloadSlangMyanmarSrt,
  onDownloadBilingualSrt,
  onDownloadEnglishSrt,
  onDownloadCustomStyledSrt,
  onDownloadCustomStyledAss,
  onCopyCustomStyledSrt,
  onOpenStyleHighlights,
  onRenderStateChange,
  previewSourceMode = 'original',
  promoKit = null,
  isGeneratingPromoKit = false,
  canGeneratePromoKit = false,
  onGeneratePromoKit,
  onRegeneratePromoKit,
  projectTitle = 'episode',
  projectScopeKey = '',
  getPreviewCurrentTime,
  onSeekPreview,
  sourceMetadata,
  masterPromoLock,
  partNumber,
  totalParts,
  onUpdateMasterPromoLock,
  onUpdateSourceMetadata,
}) => {
  const isMy = uiLanguage === 'my';
  const [activeTab, setActiveTab] = useState<ExportModalTab>(initialTab);
  const [copiedSrt, setCopiedSrt] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
    }
  }, [isOpen, initialTab]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const canExport = segments.length > 0;
  const isAudioOnlyMedia = Boolean(
    mediaFile &&
      (mediaFile.type.startsWith('audio/') || /\.(mp3|wav|m4a|ogg|flac)$/i.test(mediaFile.name))
  );
  const bilingualTag = isEnglishSource ? 'MY+ZH' : 'MY+EN';

  const activeTrackLabel =
    targetLanguage === 'bilingual'
      ? isMy
        ? isEnglishSource
          ? 'နှစ်ဘာသာ (မြန်မာ+တရုတ်)'
          : 'နှစ်ဘာသာ (မြန်မာ+EN)'
        : `Bilingual (${bilingualTag})`
      : targetLanguage === 'english'
      ? isMy
        ? isEnglishSource
          ? 'တရုတ်စာ (中文)'
          : 'English'
        : isEnglishSource
        ? 'Chinese (中文)'
        : 'English'
      : slangMode
      ? isMy
        ? 'မြန်မာ Slang'
        : 'Myanmar Slang'
      : isMy
      ? 'Perfect Myanmar'
      : 'Perfect Myanmar';

  const handleCopySrt = async () => {
    if (!canExport) return;
    const ok = await onCopyCustomStyledSrt(srtStylingConfig);
    if (ok) {
      setCopiedSrt(true);
      window.setTimeout(() => setCopiedSrt(false), 2000);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-hidden={!isOpen}
      aria-label={isMy ? 'စာတန်းထိုး နှင့် MP4 ထုတ်ယူရန်' : 'Export Subtitles & Hardsub MP4'}
      className={`fixed inset-0 z-50 items-center justify-center bg-slate-950/80 backdrop-blur-sm p-3 sm:p-4 ${
        isOpen ? 'flex' : 'hidden pointer-events-none'
      }`}
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl max-h-[90vh] bg-slate-900 border border-slate-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 sm:px-5 py-3.5 bg-slate-950/90 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-emerald-500/15 border border-emerald-500/35 flex items-center justify-center text-emerald-400 shrink-0">
              <Download className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-bold text-white font-myanmar truncate">
                {isMy ? 'Export · စာတန်းထိုး နှင့် MP4 ထုတ်ယူရန်' : 'Export Studio'}
              </h2>
              <p className="text-[11px] text-slate-400 font-mono-tabular truncate">
                <span
                  className={
                    previewSourceMode === 'recap'
                      ? 'text-emerald-300 font-semibold font-myanmar'
                      : 'text-indigo-300 font-semibold font-myanmar'
                  }
                >
                  {previewSourceMode === 'recap'
                    ? isMy
                      ? 'Exporting: Rendered Recap MP4'
                      : 'Exporting: Rendered Recap MP4'
                    : isMy
                    ? 'Exporting: Original Video'
                    : 'Exporting: Original Video'}
                </span>
                {' · '}
                {baseFileName || 'subtitles'} · {segments.length}{' '}
                {isMy ? 'ကြောင်း' : 'lines'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label={isMy ? 'ပိတ်မည်' : 'Close'}
            className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-white border border-slate-800 transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 2-Tab Switcher */}
        <div className="px-4 sm:px-5 pt-3 pb-2 bg-slate-950/50 border-b border-slate-800/80 shrink-0">
          <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-950 border border-slate-800 rounded-xl">
            <button
              type="button"
              onClick={() => setActiveTab('subtitles')}
              className={`inline-flex items-center justify-center gap-2 py-2 px-3 rounded-lg text-xs font-semibold transition-colors cursor-pointer font-myanmar ${
                activeTab === 'subtitles'
                  ? 'bg-emerald-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <FileText className="w-3.5 h-3.5 shrink-0" />
              <span>{isMy ? 'စာတန်းထိုး ဖိုင်များ (.SRT / .ASS)' : 'Quick Subtitle Export'}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('hardsub_mp4')}
              className={`inline-flex items-center justify-center gap-2 py-2 px-3 rounded-lg text-xs font-semibold transition-colors cursor-pointer font-myanmar ${
                activeTab === 'hardsub_mp4'
                  ? 'bg-emerald-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Clapperboard className="w-3.5 h-3.5 shrink-0" />
              <span>{isMy ? 'Hardsub MP4 ဗီဒီယို Render' : 'Render Hardsub MP4'}</span>
            </button>
          </div>
        </div>

        {/* Scrollable Body — both tabs remain mounted so HardsubRenderPanel never loses progress */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
          <div className={activeTab === 'subtitles' ? 'space-y-4' : 'hidden'}>
              {!canExport && (
                <div className="rounded-xl border border-amber-500/35 bg-amber-950/25 px-3.5 py-2.5 text-xs text-amber-200 font-myanmar">
                  {isMy
                    ? 'Export ထုတ်ရန် စာတန်းထိုး မရှိသေးပါ — ဦးစွာ Create Tab မှ ဗီဒီယို သို့မဟုတ် .SRT ဖိုင်တင်ပါ။'
                    : 'No subtitle lines yet — generate subtitles or import an .srt file in the Create tab first.'}
                </div>
              )}

              {/* Primary 1-Click Standard .SRT Card (Auto-Matches Active Style) */}
              <div className="rounded-xl border border-emerald-500/35 bg-slate-950/80 p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-bold text-slate-100 font-myanmar">
                      {isMy ? 'Standard .SRT (လက်ရှိရွေးထားသော စတိုင်အတိုင်း)' : 'Standard .SRT (Active Style)'}
                    </h3>
                    <p className="text-[11px] text-slate-400 font-myanmar mt-0.5">
                      {isMy
                        ? `လက်ရှိ Active Track: ${activeTrackLabel}`
                        : `Active Track: ${activeTrackLabel}`}
                      {srtStylingConfig.applyToStandardExports ? ' · Styled Tags ON' : ''}
                    </p>
                  </div>

                  <button
                    type="button"
                    disabled={!canExport}
                    onClick={onDownloadPrimarySrt}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition-colors disabled:opacity-45 cursor-pointer font-myanmar shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>{isMy ? '.SRT ဒေါင်းမည်' : 'Download .SRT'}</span>
                  </button>
                </div>

                {/* Specific Track Quick Pills */}
                <div className="pt-2.5 border-t border-slate-800/80">
                  <span className="block text-[10px] font-medium text-slate-400 mb-1.5 font-myanmar">
                    {isMy ? 'သို့မဟုတ် သီးသန့် Track ရွေး၍ ဒေါင်းရန် —' : 'Or export a specific track directly:'}
                  </span>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                    <button
                      type="button"
                      disabled={!canExport}
                      onClick={onDownloadPerfectMyanmarSrt}
                      className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-emerald-300 border border-slate-800 text-[11px] font-medium transition-colors disabled:opacity-45 cursor-pointer font-myanmar"
                    >
                      <FileDown className="w-3 h-3 shrink-0" />
                      <span className="truncate">Perfect MY</span>
                    </button>

                    <button
                      type="button"
                      disabled={!canExport}
                      onClick={onDownloadSlangMyanmarSrt}
                      className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-amber-300 border border-slate-800 text-[11px] font-medium transition-colors disabled:opacity-45 cursor-pointer font-myanmar"
                    >
                      <Flame className="w-3 h-3 shrink-0" />
                      <span className="truncate">Slang MY</span>
                    </button>

                    <button
                      type="button"
                      disabled={!canExport}
                      onClick={onDownloadBilingualSrt}
                      className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-indigo-300 border border-slate-800 text-[11px] font-medium transition-colors disabled:opacity-45 cursor-pointer font-myanmar"
                    >
                      <FileDown className="w-3 h-3 shrink-0" />
                      <span className="truncate">{bilingualTag}</span>
                    </button>

                    <button
                      type="button"
                      disabled={!canExport}
                      onClick={onDownloadEnglishSrt}
                      className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-sky-300 border border-slate-800 text-[11px] font-medium transition-colors disabled:opacity-45 cursor-pointer font-myanmar"
                    >
                      <FileDown className="w-3 h-3 shrink-0" />
                      <span className="truncate">
                        {isEnglishSource ? 'Chinese' : 'English'}
                      </span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Pro & Styled Formats Grid: Styled .SRT | Pro .ASS | Copy SRT */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                {/* Styled .srt */}
                <button
                  type="button"
                  disabled={!canExport}
                  onClick={() => onDownloadCustomStyledSrt(srtStylingConfig)}
                  className="text-left p-3.5 rounded-xl border border-indigo-500/35 bg-slate-950/80 hover:bg-indigo-950/30 transition-colors disabled:opacity-45 cursor-pointer space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-bold text-indigo-200 font-myanmar">
                      <Sparkles className="w-3.5 h-3.5 text-indigo-400" />
                      <span>Styled .SRT</span>
                    </span>
                    <FileDown className="w-3.5 h-3.5 text-indigo-400" />
                  </div>
                  <p className="text-[11px] text-slate-400 font-myanmar leading-snug">
                    {isMy
                      ? 'Bold / Italic / Color Highlight Tag များပါဝင်သော .srt ဖိုင်'
                      : 'Includes Bold, Italic & Color highlight tags'}
                  </p>
                </button>

                {/* Pro .ass */}
                <button
                  type="button"
                  disabled={!canExport}
                  onClick={() => onDownloadCustomStyledAss(srtStylingConfig, videoDimensions)}
                  className="text-left p-3.5 rounded-xl border border-amber-500/35 bg-slate-950/80 hover:bg-amber-950/30 transition-colors disabled:opacity-45 cursor-pointer space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-bold text-amber-200 font-myanmar">
                      <FileCode2 className="w-3.5 h-3.5 text-amber-400" />
                      <span>Pro .ASS</span>
                    </span>
                    <FileDown className="w-3.5 h-3.5 text-amber-400" />
                  </div>
                  <p className="text-[11px] text-slate-400 font-myanmar leading-snug">
                    {isMy
                      ? 'WYSIWYG Dual-Track (Audio + VisualCaption) အပြည့်အစုံ'
                      : 'WYSIWYG Dual-Track with VisualCaption coordinates'}
                  </p>
                </button>

                {/* Copy SRT */}
                <button
                  type="button"
                  disabled={!canExport}
                  onClick={() => void handleCopySrt()}
                  className="text-left p-3.5 rounded-xl border border-slate-800 bg-slate-950/80 hover:bg-slate-900 transition-colors disabled:opacity-45 cursor-pointer space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-100 font-myanmar">
                      {copiedSrt ? (
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="w-3.5 h-3.5 text-slate-400" />
                      )}
                      <span>
                        {copiedSrt
                          ? isMy
                            ? 'ကူးယူပြီး!'
                            : 'Copied!'
                          : isMy
                          ? 'Copy SRT'
                          : 'Copy SRT'}
                      </span>
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400 font-myanmar leading-snug">
                    {isMy
                      ? 'Clipboard ထဲသို့ စာတန်းထိုးအားလုံး တိုက်ရိုက်ကူးယူရန်'
                      : 'Copy full SRT subtitle text directly to clipboard'}
                  </p>
                </button>
              </div>

              {/* Quick link to Text & Highlights styling */}
              {onGeneratePromoKit && onRegeneratePromoKit && (
                <PromoKitPanel
                  uiLanguage={uiLanguage}
                  promoKit={promoKit}
                  isGenerating={isGeneratingPromoKit}
                  canGenerate={canGeneratePromoKit}
                  onGenerate={onGeneratePromoKit}
                  onRegenerate={onRegeneratePromoKit}
                  mediaFile={mediaFile}
                  projectTitle={projectTitle}
                  projectScopeKey={projectScopeKey}
                  getPreviewCurrentTime={getPreviewCurrentTime}
                  onSeekPreview={onSeekPreview}
                  sourceMetadata={sourceMetadata}
                  masterPromoLock={masterPromoLock}
                  partNumber={partNumber}
                  totalParts={totalParts}
                  onUpdateMasterPromoLock={onUpdateMasterPromoLock}
                  onUpdateSourceMetadata={onUpdateSourceMetadata}
                />
              )}

              {onOpenStyleHighlights && (
                <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-slate-950/70 border border-slate-800 text-[11px]">
                  <span className="text-slate-400 font-myanmar">
                    {isMy
                      ? `Highlight စည်းမျဉ်း ${srtStylingConfig.rules.filter((r) => r.enabled).length} ခု ဖွင့်ထားသည်`
                      : `${srtStylingConfig.rules.filter((r) => r.enabled).length} highlight rule(s) active`}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenStyleHighlights();
                    }}
                    className="inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200 font-semibold cursor-pointer font-myanmar"
                  >
                    <Wand2 className="w-3 h-3" />
                    <span>{isMy ? 'Highlight စတိုင် ပြင်ရန်' : 'Edit Highlights'}</span>
                  </button>
                </div>
              )}
          </div>

          <div className={activeTab === 'hardsub_mp4' ? 'block' : 'hidden'}>
            <HardsubRenderPanel
              uiLanguage={uiLanguage}
              mediaFile={mediaFile}
              isAudioOnlyMedia={isAudioOnlyMedia}
              segments={segments}
              subtitleSegments={subtitleSegments}
              recapSegments={recapSegments}
              previewSourceMode={previewSourceMode}
              selectedSegment={selectedSegment}
              overlayMode={overlayMode}
              slangMode={slangMode}
              overlayStyle={overlayStyle}
              onUpdateOverlayStyle={onUpdateOverlayStyle}
              isEnglishSource={isEnglishSource}
              baseFileName={baseFileName}
              srtStylingConfig={srtStylingConfig}
              isProcessing={isProcessing}
              onPauseVideo={onPauseVideo}
              onRequestSelectVideo={onRequestSelectVideo}
              onAppendLog={onAppendLog}
              onRenderStateChange={onRenderStateChange}
            />
          </div>
        </div>
      </div>
    </div>
  );
};
