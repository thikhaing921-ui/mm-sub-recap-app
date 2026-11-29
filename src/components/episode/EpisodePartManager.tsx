import React, { useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  Eye,
  FileText,
  Film,
  FolderOpen,
  KeyRound,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  Subtitles,
  X,
} from 'lucide-react';
import type {
  EpisodeContinuityMemory,
  EpisodeOutputMode,
  EpisodePartItem,
  EpisodePartStatus,
  EpisodeSessionState,
} from '../../types/episode';
import type { UILanguage } from '../../types/subtitle';
import { formatEpisodeTimecode } from '../../utils/episodeOverlapEngine';

export interface EpisodePartManagerProps {
  uiLanguage: UILanguage;
  session: EpisodeSessionState;
  hasLocalFileAttached: boolean;
  activePreviewPartNumber: number | null;
  onStartAutoNext: () => void;
  onPause: () => void;
  onRunSinglePart: (partNumber: number) => void;
  onPreviewPart: (partNumber: number) => void;
  onDownloadPartMp4: (partNumber: number) => void;
  onDownloadPartSrt: (partNumber: number) => void;
  onDownloadAllMergedSrt: () => void;
  onChangePartDuration: (partDurationSec: number) => void;
  onChangeOutputMode: (mode: EpisodeOutputMode) => void;
  onToggleAutoNext: (enabled: boolean) => void;
  onUpdateContinuity: (patch: Partial<EpisodeContinuityMemory>) => void;
  onReattachLocalFile: (file: File) => void;
  onOpenApiKeysModal?: (tab?: 'keys' | 'usage') => void;
  onSwitchToFullVideo?: () => void;
  onExitEpisodeMode: () => void;
}

const PART_DURATION_OPTIONS = [
  { sec: 300, labelEn: '5m', labelMy: '၅ မိနစ်' },
  { sec: 600, labelEn: '10m', labelMy: '၁၀ မိနစ်' },
  { sec: 900, labelEn: '15m', labelMy: '၁၅ မိနစ်' },
] as const;

const OUTPUT_MODE_OPTIONS: Array<{
  mode: EpisodeOutputMode;
  labelMy: string;
  labelEn: string;
  hintMy: string;
  hintEn: string;
}> = [
  {
    mode: 'subtitle_only',
    labelMy: 'Subtitle သီးသန့်',
    labelEn: 'Subtitle Only',
    hintMy: 'SRT စာတန်းထိုးသီးသန့် (မြန်ဆန် · Quota အနည်းဆုံး)',
    hintEn: 'Fast part-by-part SRT subtitles (lowest quota)',
  },
  {
    mode: 'subtitle_and_recap',
    labelMy: 'Subtitle + Recap',
    labelEn: 'Sub + Recap',
    hintMy: 'စာတန်းထိုး SRT နှင့် Recap MP4 နှစ်မျိုးလုံး ထုတ်မည်',
    hintEn: 'Generate both SRT subtitles and Recap MP4 per part',
  },
  {
    mode: 'recap_only',
    labelMy: 'Recap သီးသန့်',
    labelEn: 'Recap Only',
    hintMy: 'Movie Recap MP4 သီးသန့် (Subtitle ဘာသာပြန် Quota ချွေတာ)',
    hintEn: 'Movie Recap MP4 only (skips full subtitle translation)',
  },
];

function getPartStatusMeta(
  status: EpisodePartStatus,
  isMy: boolean
): { label: string; colorClass: string; isSpinning?: boolean } {
  switch (status) {
    case 'done':
      return {
        label: isMy ? 'ပြီးစီး' : 'Done',
        colorClass: 'text-emerald-400',
      };
    case 'slicing':
      return {
        label: isMy ? 'ဖြတ်ထုတ်နေ' : 'Slicing',
        colorClass: 'text-sky-400',
        isSpinning: true,
      };
    case 'subtitling':
      return {
        label: isMy ? 'Subtitle & OCR' : 'Subtitling',
        colorClass: 'text-indigo-400',
        isSpinning: true,
      };
    case 'scripting':
      return {
        label: isMy ? 'Recap Script' : 'Scripting',
        colorClass: 'text-amber-400',
        isSpinning: true,
      };
    case 'rendering':
      return {
        label: isMy ? 'MP4 Render' : 'Rendering',
        colorClass: 'text-amber-300',
        isSpinning: true,
      };
    case 'quota_paused':
      return {
        label: isMy ? 'Quota ရပ်ထား' : 'Quota Paused',
        colorClass: 'text-amber-400',
      };
    case 'error':
      return {
        label: isMy ? 'Error' : 'Error',
        colorClass: 'text-rose-400',
      };
    default:
      return {
        label: isMy ? 'စောင့်ဆိုင်း' : 'Queued',
        colorClass: 'text-slate-500',
      };
  }
}

export const EpisodePartManager: React.FC<EpisodePartManagerProps> = ({
  uiLanguage,
  session,
  hasLocalFileAttached,
  activePreviewPartNumber,
  onStartAutoNext,
  onPause,
  onRunSinglePart,
  onPreviewPart,
  onDownloadPartMp4,
  onDownloadPartSrt,
  onDownloadAllMergedSrt,
  onChangePartDuration,
  onChangeOutputMode,
  onToggleAutoNext,
  onUpdateContinuity,
  onReattachLocalFile,
  onOpenApiKeysModal,
  onSwitchToFullVideo,
  onExitEpisodeMode,
}) => {
  const isMy = uiLanguage === 'my';
  const [showContinuityDrawer, setShowContinuityDrawer] = useState(false);
  const reattachInputRef = useRef<HTMLInputElement | null>(null);

  const isRunning = session.runState === 'running';
  const outputMode: EpisodeOutputMode = session.outputMode || 'subtitle_and_recap';
  const completedCount = session.parts.filter((p) => p.status === 'done').length;
  const partsWithSrtCount = session.parts.filter(
    (p) => (p.status === 'done' && p.subtitleCount > 0) || p.hasSavedSubtitles
  ).length;
  const totalParts = session.parts.length;
  const overallPct =
    totalParts > 0 ? Math.round((completedCount / totalParts) * 100) : 0;
  const isLocalSource = session.sourceType !== 'remote_url';
  const needsLocalReattach = isLocalSource && !hasLocalFileAttached;
  const canAdjustPartDuration = !isRunning && completedCount === 0;
  const activePart =
    session.activePartIndex >= 0 ? session.parts[session.activePartIndex] : undefined;
  const interruptedPart = session.parts.find(
    (p) => p.status === 'quota_paused' || p.status === 'error' || Boolean(p.checkpointSummary)
  );
  const shouldShowResumeLabel =
    completedCount > 0 ||
    session.runState === 'quota_paused' ||
    session.runState === 'paused' ||
    Boolean(interruptedPart);

  return (
    <section
      aria-label={isMy ? 'Smart 10-Minute Episode Studio' : 'Smart Episode Part Studio'}
      className="rounded-xl border border-slate-800 bg-slate-950 overflow-hidden"
    >
      {/* Top Studio Header Bar */}
      <div className="px-3 py-2.5 border-b border-slate-800 flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1.5 min-w-0">
            <Scissors className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <h3 className="text-xs font-bold text-slate-100 truncate font-myanmar">
              Smart 10-Minute Part Studio
            </h3>
          </div>
          <p
            className="text-[11px] text-slate-300 truncate font-medium"
            title={session.sourceFileName}
          >
            {session.sourceFileName}
          </p>
          <p className="text-[10px] text-slate-400 font-mono tabular-nums">
            {formatEpisodeTimecode(session.totalDurationSec)}
            {' · '}
            {completedCount}/{totalParts} {isMy ? 'ပိုင်း' : 'Parts'}
            {' · '}
            {session.overlapSec}s {isMy ? 'ဘေးကင်းဇုန်' : 'Overlap'}
            {isLocalSource && session.sourceFileSizeBytes > 0
              ? ` · ${(session.sourceFileSizeBytes / (1024 * 1024)).toFixed(0)} MB`
              : !isLocalSource
              ? ' · URL Section'
              : ''}
          </p>
        </div>

        <button
          type="button"
          onClick={onExitEpisodeMode}
          disabled={isRunning}
          title={isMy ? 'Part Mode မှ ထွက်ရန်' : 'Close Episode Part Mode'}
          className="p-1 rounded text-slate-500 hover:text-slate-200 hover:bg-slate-900 disabled:opacity-40 transition-colors cursor-pointer shrink-0"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Re-attach Local File Warning */}
      {needsLocalReattach && (
        <div className="px-3 py-2 border-b border-slate-800 bg-amber-950/30 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span className="text-[11px] text-amber-200 truncate font-myanmar">
              {isMy
                ? 'ကျန်အပိုင်းများ ဆက်လုပ်ရန် မူရင်းဖိုင် ပြန်ချိတ်ပါ'
                : 'Re-attach source video to resume remaining parts'}
            </span>
          </div>
          <input
            ref={reattachInputRef}
            type="file"
            accept="video/*,.mp4,.mov,.m4v,.mkv,.webm"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onReattachLocalFile(f);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => reattachInputRef.current?.click()}
            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 text-[11px] font-bold whitespace-nowrap shrink-0 cursor-pointer font-myanmar"
          >
            <FolderOpen className="w-3 h-3" />
            <span>{isMy ? 'ဖိုင်ပြန်ချိတ်' : 'Re-attach'}</span>
          </button>
        </div>
      )}

      {!isRunning &&
        (session.runState === 'paused' || session.runState === 'quota_paused') &&
        completedCount < totalParts && (
          <div className="px-3 py-2 border-b border-slate-800 bg-amber-950/40">
            <button
              type="button"
              onClick={onStartAutoNext}
              disabled={needsLocalReattach}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 text-xs font-bold cursor-pointer font-myanmar"
            >
              <RotateCcw className="w-3.5 h-3.5 shrink-0" />
              <span>ရပ်သွားသည့်နေရာမှ ဆက်လုပ်မည် (Resume)</span>
            </button>
          </div>
        )}

      {/* Quota / Error Recovery Action Bar with Checkpoint Resume */}
      {!isRunning &&
        interruptedPart &&
        (interruptedPart.status === 'quota_paused' || interruptedPart.status === 'error') && (
          <div
            className={`px-3 py-2 border-b border-slate-800 space-y-1.5 ${
              interruptedPart.status === 'quota_paused'
                ? 'bg-amber-950/35'
                : 'bg-rose-950/30'
            }`}
          >
            <div className="flex items-start gap-1.5">
              <AlertTriangle
                className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${
                  interruptedPart.status === 'quota_paused'
                    ? 'text-amber-400'
                    : 'text-rose-400'
                }`}
              />
              <p className="text-[11px] text-slate-200 leading-snug font-myanmar">
                {interruptedPart.errorMessage ||
                  (isMy
                    ? `Part ${interruptedPart.partNumber} တွင် ရပ်သွားပါသည်။ Checkpoint သိမ်းထားပြီးဖြစ်၍ ပြန်ဆက်နိုင်ပါသည်။`
                    : `Part ${interruptedPart.partNumber} paused. Saved checkpoint ready to resume.`)}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 pl-5">
              <button
                type="button"
                onClick={onStartAutoNext}
                disabled={needsLocalReattach}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 text-[11px] font-bold whitespace-nowrap cursor-pointer font-myanmar"
              >
                <RotateCcw className="w-3 h-3" />
                <span>
                  {isMy
                    ? `Part ${interruptedPart.partNumber} မှ ပြန်ဆက်မည် (Resume)`
                    : `Resume Part ${interruptedPart.partNumber}`}
                </span>
              </button>
              {onOpenApiKeysModal && (
                <button
                  type="button"
                  onClick={() => onOpenApiKeysModal('usage')}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-200 text-[11px] font-medium whitespace-nowrap cursor-pointer font-myanmar"
                >
                  <KeyRound className="w-3 h-3 text-indigo-400" />
                  <span>{isMy ? 'API Key စစ်/ထည့်' : 'Check / Add Keys'}</span>
                </button>
              )}
            </div>
          </div>
        )}

      {/* Primary Action Controls, Output Mode Selector & Overall Progress */}
      <div className="px-3 py-2.5 border-b border-slate-800 space-y-2">
        {/* Output Mode Selector: Subtitle Only | Subtitle + Recap | Recap Only */}
        <div className="space-y-1">
          <div className="flex items-center gap-1.5 text-[10px] text-slate-400 font-myanmar">
            <Subtitles className="w-3 h-3 text-indigo-400 shrink-0" />
            <span>{isMy ? 'ထုတ်ယူမည့်ပုံစံ:' : 'Output Mode:'}</span>
          </div>
          <div className="grid grid-cols-3 gap-1">
            {OUTPUT_MODE_OPTIONS.map((opt) => {
              const active = outputMode === opt.mode;
              return (
                <button
                  key={opt.mode}
                  type="button"
                  disabled={isRunning}
                  onClick={() => onChangeOutputMode(opt.mode)}
                  title={isMy ? opt.hintMy : opt.hintEn}
                  className={`px-1.5 py-1 rounded-md text-[10px] font-semibold transition-colors truncate font-myanmar ${
                    active
                      ? 'bg-indigo-600 text-white border border-indigo-500'
                      : 'bg-slate-900 text-slate-400 hover:text-slate-200 border border-slate-800 disabled:opacity-40'
                  } ${isRunning ? 'cursor-default' : 'cursor-pointer'}`}
                >
                  {isMy ? opt.labelMy : opt.labelEn}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {!isRunning ? (
              <button
                type="button"
                onClick={onStartAutoNext}
                disabled={needsLocalReattach || completedCount === totalParts}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer font-myanmar"
              >
                {shouldShowResumeLabel && completedCount < totalParts ? (
                  <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                ) : (
                  <Play className="w-3.5 h-3.5 fill-current shrink-0" />
                )}
                <span>
                  {completedCount === totalParts
                    ? isMy
                      ? 'အပိုင်းအားလုံး ပြီးစီး'
                      : 'All Parts Done'
                    : shouldShowResumeLabel
                    ? isMy
                      ? 'ပြန်ဆက်မည် (Resume)'
                      : 'Resume Auto-Next'
                    : isMy
                    ? 'Auto-Next စတင်မည်'
                    : 'Start Auto-Next'}
                </span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onPause}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold transition-colors whitespace-nowrap shrink-0 cursor-pointer font-myanmar"
              >
                <Pause className="w-3.5 h-3.5 shrink-0" />
                <span>{isMy ? 'ခေတ္တရပ်မည်' : 'Pause'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setShowContinuityDrawer((v) => !v)}
              className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-slate-800 bg-slate-900 hover:bg-slate-800 text-slate-300 text-[11px] font-medium whitespace-nowrap shrink-0 cursor-pointer font-myanmar"
            >
              <BookOpen className="w-3 h-3 text-indigo-400 shrink-0" />
              <span>{isMy ? 'ဇာတ်လမ်းမှတ်ဉာဏ်' : 'Continuity'}</span>
              {showContinuityDrawer ? (
                <ChevronUp className="w-3 h-3 text-slate-500" />
              ) : (
                <ChevronDown className="w-3 h-3 text-slate-500" />
              )}
            </button>

            {partsWithSrtCount > 0 && (
              <button
                type="button"
                onClick={onDownloadAllMergedSrt}
                title={
                  isMy
                    ? `ပြီးစီးထားသော အပိုင်း ${partsWithSrtCount} ပိုင်းကို တစ်ကားလုံးစာ Full SRT အဖြစ် ပေါင်းဒေါင်းမည်`
                    : `Merge & download full-movie SRT across ${partsWithSrtCount} part(s)`
                }
                className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-emerald-700/50 bg-emerald-950/40 hover:bg-emerald-900/50 text-emerald-300 text-[11px] font-semibold whitespace-nowrap shrink-0 cursor-pointer font-myanmar"
              >
                <Download className="w-3 h-3 shrink-0" />
                <span>
                  {isMy
                    ? `Full SRT (${partsWithSrtCount})`
                    : `Merge SRT (${partsWithSrtCount})`}
                </span>
              </button>
            )}
          </div>

          <span className="text-[11px] font-mono tabular-nums font-semibold text-slate-300 whitespace-nowrap shrink-0">
            {overallPct}%
          </span>
        </div>

        {/* Clean Overall Progress Hairline */}
        <div className="h-1.5 w-full rounded-full bg-slate-900 overflow-hidden">
          <div
            className="h-full bg-amber-500 transition-all duration-300"
            style={{ width: `${overallPct}%` }}
          />
        </div>

        {/* Compact Settings Strip: Part Length + Auto-Next Toggle + Full Video Switch */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <div className="flex items-center gap-1">
            <Clock className="w-3 h-3 text-slate-500 shrink-0" />
            {PART_DURATION_OPTIONS.map((opt) => {
              const active = session.partDurationSec === opt.sec;
              return (
                <button
                  key={opt.sec}
                  type="button"
                  disabled={!canAdjustPartDuration}
                  onClick={() => onChangePartDuration(opt.sec)}
                  className={`px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-slate-800 text-slate-100 font-semibold border border-slate-700'
                      : 'text-slate-500 hover:text-slate-300 disabled:opacity-40'
                  } ${canAdjustPartDuration ? 'cursor-pointer' : 'cursor-default'}`}
                >
                  {isMy ? opt.labelMy : opt.labelEn}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2.5">
            <label className="inline-flex items-center gap-1.5 text-[10px] text-slate-400 cursor-pointer select-none font-myanmar">
              <input
                type="checkbox"
                checked={session.autoNextEnabled}
                onChange={(e) => onToggleAutoNext(e.target.checked)}
                className="accent-amber-500 rounded cursor-pointer"
              />
              <span>Auto-Next</span>
            </label>

            {onSwitchToFullVideo &&
              !isRunning &&
              completedCount === 0 &&
              session.sourceFileSizeBytes <= 700 * 1024 * 1024 && (
                <button
                  type="button"
                  onClick={onSwitchToFullVideo}
                  className="text-[10px] text-slate-400 hover:text-slate-200 underline underline-offset-2 whitespace-nowrap shrink-0 cursor-pointer font-myanmar"
                >
                  {isMy ? 'တစ်ကားလုံးမုဒ်' : 'Full Video'}
                </button>
              )}
          </div>
        </div>

        {/* Live Active Step Message */}
        {activePart && activePart.stageMessage && (
          <p className="text-[11px] text-slate-300 truncate font-myanmar">
            {activePart.stageMessage}
          </p>
        )}
      </div>

      {/* Collapsible Story Continuity Memory Drawer */}
      {showContinuityDrawer && (
        <div className="px-3 py-2.5 border-b border-slate-800 bg-slate-900/50 space-y-2">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-semibold text-slate-200 font-myanmar">
              {isMy
                ? 'အပိုင်းဆက် ဇာတ်လမ်းအကျဉ်း & ဇာတ်ကောင်အမည်များ'
                : 'Part-to-Part Story Memory & Characters'}
            </span>
            <span className="font-mono tabular-nums text-[10px] text-slate-400">
              {session.continuityMemory.characterNames.length}{' '}
              {isMy ? 'ဦး' : 'characters'}
            </span>
          </div>

          {session.continuityMemory.characterNames.length > 0 && (
            <p className="text-[11px] text-indigo-300 leading-relaxed font-myanmar">
              <span className="text-slate-400">
                {isMy ? 'ဇာတ်ကောင်များ: ' : 'Characters: '}
              </span>
              {session.continuityMemory.characterNames.join(', ')}
            </p>
          )}

          <textarea
            rows={3}
            value={session.continuityMemory.rollingStorySummary}
            onChange={(e) =>
              onUpdateContinuity({ rollingStorySummary: e.target.value })
            }
            placeholder={
              isMy
                ? 'Part 1 ပြီးဆုံးသည်နှင့် AI က ဇာတ်လမ်းအကျဉ်းကို ဤနေရာတွင် အလိုအလျောက် မှတ်တမ်းတင်ပေးပြီး Part 2, 3, ... သို့ လက်ဆင့်ကမ်းပေးပါမည်။'
                : 'Rolling story summary automatically builds after Part 1 and feeds Part 2..N.'
            }
            className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-[11px] text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-indigo-500 font-myanmar resize-none"
          />
        </div>
      )}

      {/* Episode Part List */}
      <div className="max-h-72 overflow-y-auto divide-y divide-slate-800/80">
        {session.parts.map((part: EpisodePartItem, idx: number) => {
          const statusMeta = getPartStatusMeta(part.status, isMy);
          const isThisRunning = isRunning && session.activePartIndex === idx;
          const isPreviewing = activePreviewPartNumber === part.partNumber;
          const partCode = `P${String(part.partNumber).padStart(2, '0')}`;
          const canDownloadSrt =
            (part.status === 'done' && (part.subtitleCount > 0 || part.recapSegmentCount > 0)) ||
            Boolean(part.hasSavedSubtitles);
          const canDownloadMp4 =
            part.status === 'done' && (part.renderedSizeBytes ?? 0) > 0;
          const hasSavedCheckpoint = Boolean(part.checkpointSummary);

          return (
            <div
              key={part.partNumber}
              className={`px-3 py-2 transition-colors ${
                isPreviewing
                  ? 'bg-indigo-950/35'
                  : isThisRunning
                  ? 'bg-slate-900/80'
                  : 'hover:bg-slate-900/40'
              }`}
            >
              <div className="flex items-center justify-between gap-2 min-h-[24px]">
                {/* Left: Part Index + Timecode + Status */}
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-[11px] font-mono tabular-nums font-bold text-slate-200 shrink-0">
                    {partCode}
                  </span>
                  <span className="text-[10px] font-mono tabular-nums text-slate-400 shrink-0">
                    {formatEpisodeTimecode(part.sliceStartSec)}–
                    {formatEpisodeTimecode(part.actualCutSec ?? part.nominalEndSec)}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 text-[10px] font-semibold truncate font-myanmar ${statusMeta.colorClass}`}
                  >
                    {part.status === 'done' ? (
                      <CheckCircle2 className="w-3 h-3 shrink-0" />
                    ) : statusMeta.isSpinning ? (
                      <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                    ) : part.status === 'error' || part.status === 'quota_paused' ? (
                      <AlertTriangle className="w-3 h-3 shrink-0" />
                    ) : null}
                    <span>
                      {statusMeta.label}
                      {statusMeta.isSpinning ? ` ${part.stageProgressPct}%` : ''}
                    </span>
                  </span>
                </div>

                {/* Right: Compact Action Buttons */}
                <div className="flex items-center gap-1 shrink-0">
                  {part.status === 'done' ? (
                    <>
                      <button
                        type="button"
                        onClick={() => onPreviewPart(part.partNumber)}
                        title={
                          isMy
                            ? `Part ${part.partNumber} ကို Video Player ထဲတွင် ကြည့်ရန်`
                            : `Preview Part ${part.partNumber} in Main Player`
                        }
                        className={`inline-flex items-center gap-1 px-1.5 py-1 rounded text-[10px] font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          isPreviewing
                            ? 'bg-indigo-600 text-white'
                            : 'bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-800'
                        }`}
                      >
                        <Eye className="w-3 h-3" />
                        <span>{isMy ? 'ကြည့်' : 'Play'}</span>
                      </button>

                      {canDownloadMp4 && (
                        <button
                          type="button"
                          onClick={() => onDownloadPartMp4(part.partNumber)}
                          title={
                            isMy
                              ? `Part ${part.partNumber} Recap MP4 ဒေါင်းလုဒ်`
                              : `Download Part ${part.partNumber} Recap MP4`
                          }
                          className="inline-flex items-center gap-1 px-1.5 py-1 rounded bg-slate-900 hover:bg-emerald-950/60 text-emerald-300 border border-slate-800 hover:border-emerald-600/40 text-[10px] font-mono font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Download className="w-3 h-3" />
                          <span>MP4</span>
                        </button>
                      )}

                      {canDownloadSrt && (
                        <button
                          type="button"
                          onClick={() => onDownloadPartSrt(part.partNumber)}
                          title={
                            isMy
                              ? `Part ${part.partNumber} SRT စာတန်းထိုး ဒေါင်းလုဒ်`
                              : `Download Part ${part.partNumber} SRT`
                          }
                          className="inline-flex items-center gap-1 px-1.5 py-1 rounded bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-800 text-[10px] font-mono font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <FileText className="w-3 h-3" />
                          <span>SRT</span>
                        </button>
                      )}

                      <button
                        type="button"
                        disabled={isRunning || needsLocalReattach}
                        onClick={() => onRunSinglePart(part.partNumber)}
                        title={
                          isMy
                            ? `Part ${part.partNumber} ကို အစမှ ပြန်ထုတ်ရန်`
                            : `Re-run Part ${part.partNumber}`
                        }
                        className="p-1 rounded text-slate-500 hover:text-slate-200 hover:bg-slate-900 disabled:opacity-30 cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" />
                      </button>
                    </>
                  ) : (
                    <>
                      {canDownloadSrt && (
                        <button
                          type="button"
                          onClick={() => onDownloadPartSrt(part.partNumber)}
                          title={
                            isMy
                              ? `သိမ်းထားပြီးသား Part ${part.partNumber} SRT စာတန်းထိုး ဒေါင်းလုဒ်`
                              : `Download saved Part ${part.partNumber} SRT`
                          }
                          className="inline-flex items-center gap-1 px-1.5 py-1 rounded bg-slate-900 hover:bg-slate-800 text-emerald-300 border border-slate-800 text-[10px] font-mono font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <FileText className="w-3 h-3" />
                          <span>SRT</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isRunning || needsLocalReattach}
                        onClick={() => onRunSinglePart(part.partNumber)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 disabled:opacity-35 text-slate-200 border border-slate-800 text-[10px] font-semibold whitespace-nowrap shrink-0 cursor-pointer font-myanmar"
                      >
                        {part.status === 'error' ||
                        part.status === 'quota_paused' ||
                        hasSavedCheckpoint ? (
                          <>
                            <RotateCcw className="w-3 h-3 text-amber-400" />
                            <span>{isMy ? 'ပြန်ဆက်' : 'Resume'}</span>
                          </>
                        ) : (
                          <>
                            <Play className="w-3 h-3 text-slate-400" />
                            <span>{isMy ? 'ထုတ်မည်' : 'Run'}</span>
                          </>
                        )}
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* Completed Secondary Stats Line */}
              {part.status === 'done' && (
                <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-slate-500 font-mono tabular-nums">
                  <Film className="w-2.5 h-2.5 text-slate-600 shrink-0" />
                  <span>
                    {part.subtitleCount > 0 ? `${part.subtitleCount} subs` : ''}
                    {part.subtitleCount > 0 && part.recapSegmentCount > 0 ? ' · ' : ''}
                    {part.recapSegmentCount > 0 ? `${part.recapSegmentCount} beats` : ''}
                    {part.renderedDurationSec
                      ? ` · ${formatEpisodeTimecode(part.renderedDurationSec)} recap`
                      : ''}
                    {part.renderedSizeBytes
                      ? ` · ${(part.renderedSizeBytes / (1024 * 1024)).toFixed(1)} MB`
                      : ''}
                  </span>
                </div>
              )}

              {/* Saved Mid-Part Checkpoint Summary */}
              {part.status !== 'done' && part.checkpointSummary && (
                <p className="mt-0.5 text-[10px] text-emerald-400/90 font-mono tabular-nums">
                  {isMy ? 'သိမ်းပြီး: ' : 'Saved: '}
                  {part.checkpointSummary}
                </p>
              )}

              {/* Active Row Slim Progress Bar */}
              {isThisRunning && (
                <div className="mt-1.5 h-1 w-full rounded-full bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-indigo-500 transition-all duration-300"
                    style={{ width: `${Math.max(4, part.stageProgressPct)}%` }}
                  />
                </div>
              )}

              {/* Explicit Error / Quota Message */}
              {(part.status === 'error' || part.status === 'quota_paused') &&
                part.errorMessage && (
                  <p className="mt-1 text-[10px] text-rose-300/90 leading-snug font-myanmar">
                    {part.errorMessage}
                  </p>
                )}
            </div>
          );
        })}
      </div>
    </section>
  );
};
