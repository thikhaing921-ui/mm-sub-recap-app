import React from 'react';
import {
  CheckCircle2,
  Clapperboard,
  Film,
  RotateCcw,
  Sparkles,
  Subtitles,
} from 'lucide-react';
import {
  AppSettings,
  MasterAnalysisCache,
  UILanguage,
  getVideoFingerprint,
} from '../types/subtitle';
import { PreFlightQuotaBar } from './PreFlightQuotaBar';

export type StudioSubMode = 'subtitle' | 'recap';

export interface StudioHubPanelProps {
  uiLanguage: UILanguage;
  selectedFile: File | null;
  checkpointMediaName?: string | null;
  checkpointMediaSize?: number | null;
  masterAnalysisCache?: MasterAnalysisCache | null;
  onClearMasterCache: () => void;
  studioMode: StudioSubMode;
  onChangeStudioMode: (mode: StudioSubMode) => void;
  isSubtitleBusy: boolean;
  isRecapBusy: boolean;
  settings?: AppSettings;
  onOpenApiKeysModal?: () => void;
  episodeSlot?: React.ReactNode;
  subtitleSlot: React.ReactNode;
  recapSlot: React.ReactNode;
}

export const StudioHubPanel: React.FC<StudioHubPanelProps> = ({
  uiLanguage,
  selectedFile,
  checkpointMediaName,
  checkpointMediaSize,
  masterAnalysisCache,
  onClearMasterCache,
  studioMode,
  onChangeStudioMode,
  isSubtitleBusy,
  isRecapBusy,
  settings,
  onOpenApiKeysModal,
  episodeSlot,
  subtitleSlot,
  recapSlot,
}) => {
  const isMy = uiLanguage === 'my';

  // Match MasterAnalysisCache strictly by the current immutable original video fingerprint
  const activeMasterCache = React.useMemo(() => {
    if (!masterAnalysisCache) return null;
    if (selectedFile) {
      const fp = getVideoFingerprint(selectedFile);
      return masterAnalysisCache.videoFingerprint === fp
        ? masterAnalysisCache
        : null;
    }
    return masterAnalysisCache;
  }, [masterAnalysisCache, selectedFile]);

  const audioCachedCount = activeMasterCache?.audioSegments?.length ?? 0;
  const hasAudioCache = audioCachedCount > 0;

  const ocrCachedCount = activeMasterCache?.visualOcrSegments?.length ?? 0;
  const sceneCachedCount = activeMasterCache?.visualSceneLog?.length ?? 0;
  const visualOcrError = (activeMasterCache?.visualOcrError || '').trim();
  const isVisionScanning =
    isSubtitleBusy && Boolean(settings?.enableVisionOcr) && !activeMasterCache?.visualOcrScanned;
  const partialVisionSec =
    !activeMasterCache?.visualOcrScanned &&
    typeof activeMasterCache?.visualLastScannedSec === 'number' &&
    activeMasterCache.visualLastScannedSec > 0
      ? activeMasterCache.visualLastScannedSec
      : 0;
  const hasPartialVisionCache = partialVisionSec > 0;
  const hasCompleteVisionCache =
    Boolean(activeMasterCache?.visualOcrScanned) ||
    (!hasPartialVisionCache && (ocrCachedCount > 0 || sceneCachedCount > 0));
  const hasVisionCache = hasCompleteVisionCache || hasPartialVisionCache;

  const formatMmSs = (sec: number) => {
    const mins = Math.floor(sec / 60);
    const secs = Math.floor(sec % 60);
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  };

  const hasAnyMasterCache = hasAudioCache || hasVisionCache;

  const displayMediaName = selectedFile?.name || checkpointMediaName || null;
  const displayMediaSizeBytes =
    selectedFile?.size ?? checkpointMediaSize ?? null;
  const displaySizeMb =
    typeof displayMediaSizeBytes === 'number' && displayMediaSizeBytes > 0
      ? `${(displayMediaSizeBytes / (1024 * 1024)).toFixed(1)} MB`
      : null;

  return (
    <div className="space-y-2.5">
      {/* ================================================================= */}
      {/* 1. SHARED SOURCE MEDIA & MASTER CACHE HEADER CARD (COMPACT)       */}
      {/* ================================================================= */}
      <div className="rounded-xl border border-slate-800/90 bg-slate-950/95 px-3 py-2.5 space-y-2 shadow-sm">
        {/* Source Media Row */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <div
              className={`w-6 h-6 rounded-md flex items-center justify-center shrink-0 border ${
                displayMediaName
                  ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-300'
                  : 'bg-slate-900 border-slate-800 text-slate-500'
              }`}
            >
              <Film className="w-3.5 h-3.5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-400 font-myanmar">
                  {isMy ? 'မူရင်း ဗီဒီယို (Original Source)' : 'Original Source'}
                </span>
              </div>
              <p
                className={`text-xs font-semibold truncate font-myanmar ${
                  displayMediaName ? 'text-slate-100' : 'text-slate-400'
                }`}
                title={displayMediaName || undefined}
              >
                {displayMediaName
                  ? displayMediaName
                  : isMy
                  ? 'မူရင်းဗီဒီယို မရွေးရသေးပါ (အောက်တွင် ရွေးချယ်ပါ)'
                  : 'No source video loaded yet'}
              </p>
            </div>
          </div>

          {displaySizeMb && (
            <span className="font-mono-tabular text-[10px] font-semibold text-slate-300 bg-slate-900 border border-slate-800 px-1.5 py-0.5 rounded shrink-0">
              {displaySizeMb}
            </span>
          )}
        </div>

        {/* Live Master Analysis Cache Status Row */}
        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1.5 border-t border-slate-800/80">
          <div className="flex flex-wrap items-center gap-1.5">
            {/* Audio STT Status Pill */}
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-medium border transition-colors ${
                hasAudioCache
                  ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-300'
                  : 'bg-slate-900/80 border-slate-800 text-slate-500'
              }`}
            >
              {hasAudioCache ? (
                <CheckCircle2 className="w-2.5 h-2.5 text-emerald-400 shrink-0" />
              ) : (
                <span className="w-1.5 h-1.5 rounded-full bg-slate-600 shrink-0" />
              )}
              <span className="font-mono-tabular">
                {hasAudioCache
                  ? `✓ Audio STT (${audioCachedCount} lines)`
                  : isMy
                  ? 'Audio STT (မဖတ်ရသေး)'
                  : 'Audio STT'}
              </span>
            </span>

            {/* Vision OCR & Scenes Status Pill */}
            <span
              title={visualOcrError || undefined}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-medium border transition-colors ${
                hasCompleteVisionCache
                  ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-300'
                  : isVisionScanning
                  ? 'bg-cyan-950/60 border-cyan-500/50 text-cyan-200 animate-pulse'
                  : hasPartialVisionCache
                  ? 'bg-amber-950/50 border-amber-500/40 text-amber-300'
                  : visualOcrError
                  ? 'bg-rose-950/50 border-rose-500/45 text-rose-300'
                  : 'bg-slate-900/80 border-slate-800 text-slate-500'
              }`}
            >
              {hasCompleteVisionCache ? (
                <CheckCircle2 className="w-2.5 h-2.5 text-emerald-400 shrink-0" />
              ) : isVisionScanning ? (
                <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 shrink-0" />
              ) : hasPartialVisionCache ? (
                <span className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0" />
              ) : visualOcrError ? (
                <span className="w-1.5 h-1.5 rounded-full bg-rose-400 shrink-0" />
              ) : (
                <span className="w-1.5 h-1.5 rounded-full bg-slate-600 shrink-0" />
              )}
              <span className="font-mono-tabular">
                {hasCompleteVisionCache
                  ? `✓ Vision OCR & Scenes${
                      ocrCachedCount > 0 ? ` (${ocrCachedCount})` : ''
                    }`
                  : isVisionScanning
                  ? isMy
                    ? '👁️ Vision OCR ဖတ်နေသည်...'
                    : '👁️ Scanning Vision OCR...'
                  : hasPartialVisionCache
                  ? isMy
                    ? `⏸ Vision (${formatMmSs(partialVisionSec)} ဖတ်ပြီး · Resume)`
                    : `⏸ Vision (${formatMmSs(partialVisionSec)} saved · Resume)`
                  : visualOcrError
                  ? isMy
                    ? `⚠ Vision OCR မအောင်မြင် (${visualOcrError.slice(0, 36)}…)`
                    : `⚠ Vision OCR failed (${visualOcrError.slice(0, 36)}…)`
                  : isMy
                  ? 'Vision OCR & Scenes (မဖတ်ရသေး)'
                  : 'Vision OCR & Scenes'}
              </span>
            </span>
          </div>

          {/* Unobtrusive Clear Cache Button (only when cache exists) */}
          {hasAnyMasterCache && !isSubtitleBusy && !isRecapBusy && (
            <button
              type="button"
              onClick={onClearMasterCache}
              title={
                isMy
                  ? 'Master Cache ရှင်းပြီး အသံနှင့် ဗီဒီယိုပုံရိပ်ကို အသစ်ပြန်ဖတ်ရန်'
                  : 'Clear Master Analysis Cache to force fresh extraction'
              }
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-900 hover:bg-rose-950/70 text-slate-400 hover:text-rose-300 border border-slate-800 hover:border-rose-500/40 text-[10px] font-medium transition-colors cursor-pointer shrink-0 font-myanmar"
            >
              <RotateCcw className="w-2.5 h-2.5" />
              <span>{isMy ? 'Clear Cache' : 'Clear Cache'}</span>
            </button>
          )}
        </div>
      </div>

      {/* ================================================================= */}
      {/* 1B. PRE-FLIGHT KEY POOL & QUOTA CHECK BAR                         */}
      {/* ================================================================= */}
      {settings && onOpenApiKeysModal && (
        <PreFlightQuotaBar
          uiLanguage={uiLanguage}
          settings={settings}
          selectedFile={selectedFile}
          masterAnalysisCache={activeMasterCache}
          hasAudioCache={hasAudioCache}
          hasCompleteVisionCache={hasCompleteVisionCache}
          studioMode={studioMode}
          onOpenApiKeysModal={onOpenApiKeysModal}
        />
      )}

      {episodeSlot}

      {/* ================================================================= */}
      {/* 2. 2-BUTTON STUDIO MODE SWITCHER (SEGMENTED CONTROL)              */}
      {/* ================================================================= */}
      <div
        role="tablist"
        aria-label="Studio Mode Switcher"
        className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-950 border border-slate-800/90"
      >
        <button
          type="button"
          role="tab"
          aria-selected={studioMode === 'subtitle'}
          onClick={() => onChangeStudioMode('subtitle')}
          className={`relative flex items-center justify-center gap-1.5 py-2 px-2.5 rounded-lg text-xs font-bold transition-all cursor-pointer font-myanmar ${
            studioMode === 'subtitle'
              ? 'bg-indigo-600 text-white shadow-sm'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900/70'
          }`}
        >
          <Subtitles className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">
            {isMy ? 'Subtitle ထုတ်ရန်' : 'Subtitles'}
          </span>
          {isSubtitleBusy && (
            <span
              title={
                isMy
                  ? 'စာတန်းထိုး လုပ်ငန်းစဉ် အလုပ်လုပ်နေသည်'
                  : 'Subtitle generation active'
              }
              className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0"
            />
          )}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={studioMode === 'recap'}
          onClick={() => onChangeStudioMode('recap')}
          className={`relative flex items-center justify-center gap-1.5 py-2 px-2.5 rounded-lg text-xs font-bold transition-all cursor-pointer font-myanmar ${
            studioMode === 'recap'
              ? 'bg-amber-500 text-slate-950 shadow-sm'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900/70'
          }`}
        >
          <Clapperboard className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">
            {isMy ? 'Recap Script ထုတ်ရန်' : 'Movie Recap'}
          </span>
          {isRecapBusy && (
            <span
              title={
                isMy
                  ? 'Recap လုပ်ငန်းစဉ် အလုပ်လုပ်နေသည်'
                  : 'Recap generation or render active'
              }
              className={`w-2 h-2 rounded-full animate-pulse shrink-0 ${
                studioMode === 'recap' ? 'bg-slate-950' : 'bg-amber-400'
              }`}
            />
          )}
          {!isRecapBusy && hasAudioCache && hasVisionCache && studioMode !== 'recap' && (
            <Sparkles className="w-3 h-3 text-amber-400 shrink-0" />
          )}
        </button>
      </div>

      {/* ================================================================= */}
      {/* 3. ACTIVE MODE CONTENT (STATE-PRESERVING CSS TOGGLE)              */}
      {/* ================================================================= */}
      <div className={studioMode === 'subtitle' ? 'block' : 'hidden'}>
        {subtitleSlot}
      </div>
      <div className={studioMode === 'recap' ? 'block' : 'hidden'}>
        {recapSlot}
      </div>
    </div>
  );
};
