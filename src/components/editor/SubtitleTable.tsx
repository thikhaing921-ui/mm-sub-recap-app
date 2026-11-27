import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Clock,
  Download,
  Eye,
  EyeOff,
  Flame,
  GitMerge,
  Play,
  Plus,
  RefreshCw,
  Replace,
  RotateCcw,
  Scissors,
  Search,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import { SpeakerGender, SubtitleSegment, UILanguage } from '../../types/subtitle';
import {
  detectTranscriptSourceLanguage,
  formatSrtTimestamp,
  parseFlexibleTimestampToSeconds,
  resolveSegmentLanguages,
} from '../../utils/srt';
import { isVisualOcrSegment, resolveVisualCaptionPosition } from '../../utils/visualCaptionLayout';
import { UI_TEXT } from '../../utils/i18n';

export interface SubtitleTableProps {
  uiLanguage: UILanguage;
  segments: SubtitleSegment[];
  selectedSegmentId: number | null;
  activeTimedSegmentId: number | null;
  slangMode: boolean;
  episodeSourceLang: ReturnType<typeof detectTranscriptSourceLanguage>;
  isEnglishSource: boolean;
  secondaryShortLabelEn: string;
  maxCharsPerScreen: number;
  longSegmentsCount: number;
  isProcessing: boolean;
  onRowSelectAndSeek: (seg: SubtitleSegment) => void;
  onSelectSegmentId: (id: number) => void;
  onUpdateSegment: (id: number, changes: Partial<SubtitleSegment>) => void;
  onDeleteSegment: (id: number) => void;
  onAddSegment: () => void;
  onRetranslateLine: (id: number, forceSlang?: boolean) => void;
  onAutoSplitLongSegments?: (maxCharsPerSegment: number) => void;
  onSplitSingleSegment?: (id: number) => void;
  onMergeSegmentWithNext?: (id: number) => void;
  onFindAndReplaceAll?: (
    findQuery: string,
    replaceWith: string,
    scope: 'burmese' | 'all'
  ) => number;
  undoCount?: number;
  onUndo?: () => void;
  onShiftAllTimestamps?: (offsetSeconds: number) => void;
  onDownloadPrimarySrt?: () => void;
}

interface EditableTimestampCellProps {
  segId: number;
  startTime: number;
  endTime: number;
  isSelected: boolean;
  uiLanguage: UILanguage;
  onSelectSegmentId: (id: number) => void;
  onUpdateSegment: (id: number, changes: Partial<SubtitleSegment>) => void;
}

const EditableTimestampCell: React.FC<EditableTimestampCellProps> = ({
  segId,
  startTime,
  endTime,
  isSelected,
  uiLanguage,
  onSelectSegmentId,
  onUpdateSegment,
}) => {
  const [startDraft, setStartDraft] = useState(() => formatSrtTimestamp(startTime));
  const [endDraft, setEndDraft] = useState(() => formatSrtTimestamp(endTime));

  useEffect(() => {
    setStartDraft(formatSrtTimestamp(startTime));
  }, [startTime]);

  useEffect(() => {
    setEndDraft(formatSrtTimestamp(endTime));
  }, [endTime]);

  const commitStart = () => {
    const parsed = parseFlexibleTimestampToSeconds(startDraft);
    if (parsed === null) {
      setStartDraft(formatSrtTimestamp(startTime));
      return;
    }
    const safeStart = Math.max(0, parsed);
    const safeEnd = safeStart >= endTime ? Number((safeStart + 0.5).toFixed(3)) : endTime;
    if (Math.abs(safeStart - startTime) > 0.001 || Math.abs(safeEnd - endTime) > 0.001) {
      onUpdateSegment(segId, { startTime: safeStart, endTime: safeEnd });
    } else {
      setStartDraft(formatSrtTimestamp(startTime));
    }
  };

  const commitEnd = () => {
    const parsed = parseFlexibleTimestampToSeconds(endDraft);
    if (parsed === null) {
      setEndDraft(formatSrtTimestamp(endTime));
      return;
    }
    const safeEnd = Math.max(Number((startTime + 0.1).toFixed(3)), parsed);
    if (Math.abs(safeEnd - endTime) > 0.001) {
      onUpdateSegment(segId, { endTime: safeEnd });
    } else {
      setEndDraft(formatSrtTimestamp(endTime));
    }
  };

  const nudgeLineTime = (deltaSec: number) => {
    const duration = Math.max(0.1, endTime - startTime);
    const nextStart = Math.max(0, Number((startTime + deltaSec).toFixed(3)));
    const nextEnd = Number((nextStart + duration).toFixed(3));
    onUpdateSegment(segId, { startTime: nextStart, endTime: nextEnd });
  };

  return (
    <div
      className="space-y-1"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-1">
          <span className="text-[9px] text-slate-500 w-6 uppercase">In</span>
          <input
            type="text"
            value={startDraft}
            onFocus={() => onSelectSegmentId(segId)}
            onChange={(e) => setStartDraft(e.target.value)}
            onBlur={commitStart}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.currentTarget.blur();
              } else if (e.key === 'Escape') {
                setStartDraft(formatSrtTimestamp(startTime));
                e.currentTarget.blur();
              }
            }}
            title={
              uiLanguage === 'my'
                ? 'စတင်ချိန် ပြင်ရန် (HH:MM:SS,mmm သို့မဟုတ် စက္ကန့်)'
                : 'Edit start timestamp (HH:MM:SS,mmm or seconds)'
            }
            aria-label={`Start timestamp for line ${segId}`}
            className="w-[104px] bg-slate-900/90 focus:bg-slate-950 border border-slate-800 focus:border-indigo-500 focus:outline-none rounded px-1.5 py-0.5 text-[11px] font-mono-tabular text-slate-200 transition-colors"
          />
        </div>

        <div className="flex items-center gap-1">
          <span className="text-[9px] text-slate-500 w-6 uppercase">Out</span>
          <input
            type="text"
            value={endDraft}
            onFocus={() => onSelectSegmentId(segId)}
            onChange={(e) => setEndDraft(e.target.value)}
            onBlur={commitEnd}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.currentTarget.blur();
              } else if (e.key === 'Escape') {
                setEndDraft(formatSrtTimestamp(endTime));
                e.currentTarget.blur();
              }
            }}
            title={
              uiLanguage === 'my'
                ? 'ပြီးဆုံးချိန် ပြင်ရန် (HH:MM:SS,mmm သို့မဟုတ် စက္ကန့်)'
                : 'Edit end timestamp (HH:MM:SS,mmm or seconds)'
            }
            aria-label={`End timestamp for line ${segId}`}
            className="w-[104px] bg-slate-900/90 focus:bg-slate-950 border border-slate-800 focus:border-indigo-500 focus:outline-none rounded px-1.5 py-0.5 text-[11px] font-mono-tabular text-slate-200 transition-colors"
          />
        </div>
      </div>

      <div className="flex items-center justify-between gap-1 pt-0.5">
        <span className="text-[10px] text-slate-500 font-mono-tabular">
          {Math.max(0, endTime - startTime).toFixed(2)}s
        </span>
        {isSelected && (
          <div className="inline-flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => nudgeLineTime(-0.2)}
              title={uiLanguage === 'my' ? 'ဒီစာကြောင်းကို -0.2s စောရန်' : 'Shift line -0.2s'}
              className="px-1 py-0.5 rounded bg-slate-900 hover:bg-slate-800 text-[9px] font-mono-tabular text-slate-300 border border-slate-800 cursor-pointer"
            >
              -0.2s
            </button>
            <button
              type="button"
              onClick={() => nudgeLineTime(0.2)}
              title={uiLanguage === 'my' ? 'ဒီစာကြောင်းကို +0.2s နောက်ဆုတ်ရန်' : 'Shift line +0.2s'}
              className="px-1 py-0.5 rounded bg-slate-900 hover:bg-slate-800 text-[9px] font-mono-tabular text-slate-300 border border-slate-800 cursor-pointer"
            >
              +0.2s
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

const GENDER_CYCLE: SpeakerGender[] = ['unknown', 'female', 'male', 'child'];

export const SubtitleTable: React.FC<SubtitleTableProps> = ({
  uiLanguage,
  segments,
  selectedSegmentId,
  activeTimedSegmentId,
  slangMode,
  episodeSourceLang,
  isEnglishSource,
  secondaryShortLabelEn,
  maxCharsPerScreen,
  longSegmentsCount,
  isProcessing,
  onRowSelectAndSeek,
  onSelectSegmentId,
  onUpdateSegment,
  onDeleteSegment,
  onAddSegment,
  onRetranslateLine,
  onAutoSplitLongSegments,
  onSplitSingleSegment,
  onMergeSegmentWithNext,
  onFindAndReplaceAll,
  undoCount = 0,
  onUndo,
  onShiftAllTimestamps,
  onDownloadPrimarySrt,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'untranslated' | 'long' | 'ocr'>('all');
  const [showOriginalText, setShowOriginalText] = useState<boolean>(true);

  // Find & Replace Bar State
  const [showReplaceBar, setShowReplaceBar] = useState<boolean>(false);
  const [findInput, setFindInput] = useState<string>('');
  const [replaceInput, setReplaceInput] = useState<string>('');
  const [replaceScope, setReplaceScope] = useState<'burmese' | 'all'>('burmese');
  const [lastReplacedCount, setLastReplacedCount] = useState<number | null>(null);

  // Global Shift Popover State
  const [showShiftPopover, setShowShiftPopover] = useState(false);
  const [offsetInput, setOffsetInput] = useState('0.5');
  const [shiftConfirmed, setShiftConfirmed] = useState(false);
  const shiftPopoverRef = useRef<HTMLDivElement | null>(null);

  const t = UI_TEXT[uiLanguage];
  const isMy = uiLanguage === 'my';

  // Global Ctrl+Z / Cmd+Z shortcut for Undo when not typing inside an input/textarea
  useEffect(() => {
    if (!onUndo) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
        const activeEl = document.activeElement;
        const tag = activeEl?.tagName?.toLowerCase();
        if (tag === 'input' || tag === 'textarea' || (activeEl as HTMLElement)?.isContentEditable) {
          return;
        }
        if (undoCount > 0) {
          e.preventDefault();
          onUndo();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onUndo, undoCount]);

  useEffect(() => {
    if (!showShiftPopover) return;
    const handleOutside = (e: MouseEvent) => {
      if (shiftPopoverRef.current && !shiftPopoverRef.current.contains(e.target as Node)) {
        setShowShiftPopover(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowShiftPopover(false);
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [showShiftPopover]);

  const triggerShift = (deltaSeconds: number) => {
    if (
      !onShiftAllTimestamps ||
      Number.isNaN(deltaSeconds) ||
      deltaSeconds === 0 ||
      segments.length === 0
    ) {
      return;
    }
    onShiftAllTimestamps(deltaSeconds);
    setShiftConfirmed(true);
    window.setTimeout(() => setShiftConfirmed(false), 1800);
  };

  const handleApplyShiftForm = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseFloat(offsetInput);
    if (!Number.isNaN(parsed) && parsed !== 0) {
      triggerShift(parsed);
    }
  };

  const ocrSegmentsCount = useMemo(
    () => segments.filter((s) => isVisualOcrSegment(s)).length,
    [segments]
  );

  const translatedCount = useMemo(
    () => segments.filter((s) => s.burmeseText.trim().length > 0).length,
    [segments]
  );

  const findMatchCount = useMemo(() => {
    if (!findInput) return 0;
    return segments.filter((seg) => {
      if (
        (seg.burmeseText && seg.burmeseText.includes(findInput)) ||
        (seg.perfectBurmeseText && seg.perfectBurmeseText.includes(findInput)) ||
        (seg.slangBurmeseText && seg.slangBurmeseText.includes(findInput))
      ) {
        return true;
      }
      if (replaceScope === 'all') {
        return (
          (seg.originalText && seg.originalText.includes(findInput)) ||
          (seg.englishText && seg.englishText.includes(findInput)) ||
          (seg.chineseText && seg.chineseText.includes(findInput))
        );
      }
      return false;
    }).length;
  }, [segments, findInput, replaceScope]);

  const handleExecuteReplaceAll = (e: React.FormEvent) => {
    e.preventDefault();
    if (!onFindAndReplaceAll || !findInput) return;
    const count = onFindAndReplaceAll(findInput, replaceInput, replaceScope);
    setLastReplacedCount(count);
    window.setTimeout(() => setLastReplacedCount(null), 2500);
  };

  const filteredSegments = useMemo(() => {
    return segments.filter((seg) => {
      if (filterMode === 'untranslated' && seg.burmeseText.trim() !== '') {
        return false;
      }
      if (filterMode === 'long') {
        const lines = seg.burmeseText.split('\n');
        const hasLongLine = lines.some((l) => l.trim().length > 40) || lines.length > 2;
        if (!hasLongLine) return false;
      }
      if (filterMode === 'ocr' && !isVisualOcrSegment(seg)) {
        return false;
      }
      if (!searchQuery.trim()) return true;
      const q = searchQuery.toLowerCase();
      return (
        String(seg.id).includes(q) ||
        seg.originalText.toLowerCase().includes(q) ||
        seg.burmeseText.toLowerCase().includes(q) ||
        (seg.englishText && seg.englishText.toLowerCase().includes(q)) ||
        (seg.chineseText && seg.chineseText.toLowerCase().includes(q))
      );
    });
  }, [segments, searchQuery, filterMode]);

  const cycleSpeakerGender = (seg: SubtitleSegment) => {
    const current: SpeakerGender = seg.speakerGender || 'unknown';
    const idx = GENDER_CYCLE.indexOf(current);
    const next = GENDER_CYCLE[(idx + 1) % GENDER_CYCLE.length];
    onUpdateSegment(seg.id, { speakerGender: next });
  };

  const toggleSegmentOcrMode = (seg: SubtitleSegment) => {
    const currentlyOcr = isVisualOcrSegment(seg);
    if (currentlyOcr) {
      onUpdateSegment(seg.id, {
        source: 'audio',
        isVisualOcr: false,
      });
    } else {
      onUpdateSegment(seg.id, {
        source: 'visual_ocr',
        isVisualOcr: true,
        position: seg.position ?? { xPct: 50, yPct: 22 },
      });
    }
  };

  const renderGenderBadge = (gender?: SpeakerGender) => {
    switch (gender) {
      case 'female':
        return {
          label: isMy ? '♀ မ' : '♀ F',
          title: isMy
            ? 'အမျိုးသမီးအသံ (ကျွန်မ/ရှင်) — နှိပ်၍ ပြောင်းနိုင်သည်'
            : 'Female speaker pronoun — click to cycle',
          className: 'bg-pink-950/80 text-pink-300 border-pink-500/40 hover:border-pink-400',
        };
      case 'male':
        return {
          label: isMy ? '♂ ကျား' : '♂ M',
          title: isMy
            ? 'အမျိုးသားအသံ (ကျွန်တော်/ခင်ဗျား) — နှိပ်၍ ပြောင်းနိုင်သည်'
            : 'Male speaker pronoun — click to cycle',
          className: 'bg-sky-950/80 text-sky-300 border-sky-500/40 hover:border-sky-400',
        };
      case 'child':
        return {
          label: isMy ? 'ကလေး' : 'Child',
          title: isMy
            ? 'ကလေးအသံ (သား/သမီး) — နှိပ်၍ ပြောင်းနိုင်သည်'
            : 'Child speaker pronoun — click to cycle',
          className: 'bg-amber-950/80 text-amber-300 border-amber-500/40 hover:border-amber-400',
        };
      default:
        return {
          label: isMy ? '⚥ Auto' : '⚥ Auto',
          title: isMy
            ? 'နာမ်စား (ကျား/မ/ကလေး) ရွေးချယ်ရန် နှိပ်ပါ'
            : 'Click to set speaker gender (Female / Male / Child)',
          className: 'bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-200 hover:border-slate-700',
        };
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col p-3 space-y-2">
      {/* Compact Filter, Search & Quick Action Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5 flex-1 min-w-[200px] max-w-md">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t.searchPlaceholder}
              className="w-full bg-slate-900 border border-slate-800 focus:border-indigo-500 focus:outline-none rounded-lg pl-8 pr-6 py-1 text-xs text-slate-100 placeholder-slate-500 font-myanmar transition-colors"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          {/* Toggle Find & Replace Bar */}
          {onFindAndReplaceAll && (
            <button
              type="button"
              onClick={() => setShowReplaceBar((prev) => !prev)}
              title={isMy ? 'စကားလုံး ရှာဖွေ၍ အစားထိုးရန် (Find & Replace)' : 'Find & Replace All'}
              className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-lg border transition-colors whitespace-nowrap cursor-pointer font-myanmar ${
                showReplaceBar
                  ? 'bg-indigo-600/25 border-indigo-500/60 text-indigo-200'
                  : 'bg-slate-900 hover:bg-slate-800 text-slate-300 border-slate-800'
              }`}
            >
              <Replace className="w-3 h-3 text-indigo-400" />
              <span>{isMy ? 'အစားထိုး' : 'Replace'}</span>
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Filter Pills: All | Untranslated | Long | OCR */}
          <div className="flex items-center gap-0.5 p-0.5 bg-slate-900 border border-slate-800 rounded-lg">
            <button
              type="button"
              onClick={() => setFilterMode('all')}
              className={`px-2 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap cursor-pointer font-myanmar ${
                filterMode === 'all'
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {t.filterAll} ({segments.length})
            </button>
            <button
              type="button"
              onClick={() => setFilterMode('untranslated')}
              className={`px-2 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap cursor-pointer font-myanmar ${
                filterMode === 'untranslated'
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {t.filterUntranslated} ({segments.length - translatedCount})
            </button>
            <button
              type="button"
              onClick={() => setFilterMode('long')}
              className={`px-2 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap cursor-pointer font-myanmar ${
                filterMode === 'long'
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {t.filterLong} ({longSegmentsCount})
            </button>
            <button
              type="button"
              onClick={() => setFilterMode('ocr')}
              title={
                isMy
                  ? 'On-Screen Visual OCR စာတန်းများသီးသန့် စစ်ဆေးရန်'
                  : 'Filter On-Screen Visual OCR captions only'
              }
              className={`px-2 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap cursor-pointer font-myanmar ${
                filterMode === 'ocr'
                  ? 'bg-cyan-950 text-cyan-200 border border-cyan-500/40'
                  : 'text-cyan-400/80 hover:text-cyan-200'
              }`}
            >
              OCR ({ocrSegmentsCount})
            </button>
          </div>

          {/* Toggle Original Source Transcript Visibility */}
          <button
            type="button"
            onClick={() => setShowOriginalText((prev) => !prev)}
            title={
              isMy
                ? 'မူရင်း STT/OCR စာသား (တရုတ်/အင်္ဂလိပ်) ပြရန် / ဖျောက်ရန်'
                : 'Show or hide original STT/OCR source transcript'
            }
            className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-lg border transition-colors whitespace-nowrap cursor-pointer font-myanmar ${
              showOriginalText
                ? 'bg-amber-500/15 border-amber-500/40 text-amber-200'
                : 'bg-slate-900 hover:bg-slate-800 text-slate-400 border-slate-800'
            }`}
          >
            {showOriginalText ? (
              <Eye className="w-3 h-3 text-amber-400" />
            ) : (
              <EyeOff className="w-3 h-3 text-slate-500" />
            )}
            <span>{isMy ? 'မူရင်းစာ' : 'Source'}</span>
          </button>

          {/* Undo Button (Ctrl+Z) */}
          {onUndo && (
            <button
              type="button"
              disabled={undoCount === 0 || isProcessing}
              onClick={onUndo}
              title={
                isMy
                  ? `နောက်ဆုံးပြင်ဆင်မှုကို နောက်ပြန်ဆုတ်ရန် (Ctrl+Z) · ${undoCount} ကြိမ်ကျန်`
                  : `Undo last edit (Ctrl+Z) · ${undoCount} step(s)`
              }
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-800 transition-colors whitespace-nowrap disabled:opacity-40 cursor-pointer font-myanmar"
            >
              <RotateCcw className="w-3 h-3 text-indigo-400" />
              <span>
                {isMy ? 'Undo' : 'Undo'}
                {undoCount > 0 ? ` (${undoCount})` : ''}
              </span>
            </button>
          )}

          {/* Global Timestamp Shift (±s) Popover */}
          {onShiftAllTimestamps && (
            <div ref={shiftPopoverRef} className="relative">
              <button
                type="button"
                disabled={segments.length === 0}
                onClick={() => setShowShiftPopover((prev) => !prev)}
                title={t.shiftTimestampsLabel}
                className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-lg border transition-colors whitespace-nowrap disabled:opacity-45 cursor-pointer font-myanmar ${
                  showShiftPopover
                    ? 'bg-indigo-600/25 border-indigo-500/60 text-indigo-200'
                    : 'bg-slate-900 hover:bg-slate-800 text-slate-200 border-slate-800'
                }`}
              >
                <Clock className="w-3 h-3 text-indigo-400" />
                <span>{isMy ? 'အချိန်ရွှေ့ ±s' : 'Shift ±s'}</span>
              </button>

              {showShiftPopover && (
                <form
                  onSubmit={handleApplyShiftForm}
                  className="absolute right-0 top-full mt-1.5 z-30 w-64 rounded-xl bg-slate-900 border border-slate-700 shadow-2xl p-3 space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-slate-100 font-myanmar flex items-center gap-1.5">
                      <Clock className="w-3.5 h-3.5 text-indigo-400" />
                      <span>{isMy ? 'စာတန်းအချိန် ရွှေ့ရန်' : 'Shift All Timestamps'}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowShiftPopover(false)}
                      className="text-slate-400 hover:text-white cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  <div className="grid grid-cols-4 gap-1">
                    {[-1.0, -0.5, 0.5, 1.0].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        disabled={segments.length === 0}
                        onClick={() => {
                          setOffsetInput(String(preset));
                          triggerShift(preset);
                        }}
                        className="px-1.5 py-1 text-[11px] font-mono-tabular rounded bg-slate-950 hover:bg-slate-800 text-slate-200 border border-slate-800 transition-colors cursor-pointer"
                      >
                        {preset > 0 ? `+${preset.toFixed(1)}s` : `${preset.toFixed(1)}s`}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      step="0.05"
                      value={offsetInput}
                      onChange={(e) => setOffsetInput(e.target.value)}
                      placeholder={t.shiftOffsetPlaceholder}
                      aria-label="Timestamp offset in seconds"
                      className="flex-1 min-w-0 bg-slate-950 border border-slate-800 focus:border-indigo-500 focus:outline-none rounded-lg px-2 py-1 text-xs text-slate-100 font-mono-tabular"
                    />
                    <span className="text-[11px] text-slate-400 font-mono-tabular">s</span>
                    <button
                      type="submit"
                      disabled={
                        segments.length === 0 || !offsetInput || parseFloat(offsetInput) === 0
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white transition-colors whitespace-nowrap disabled:opacity-50 cursor-pointer font-myanmar"
                    >
                      {shiftConfirmed ? (
                        <>
                          <Check className="w-3 h-3" />
                          <span>{isMy ? 'ပြီးပြီ' : 'Done'}</span>
                        </>
                      ) : (
                        <span>{t.shiftApplyBtn}</span>
                      )}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}

          {onAutoSplitLongSegments && longSegmentsCount > 0 && (
            <button
              type="button"
              disabled={isProcessing}
              onClick={() =>
                onAutoSplitLongSegments(maxCharsPerScreen > 0 ? maxCharsPerScreen : 48)
              }
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-lg bg-violet-600/25 hover:bg-violet-600/35 text-violet-200 border border-violet-500/40 transition-colors whitespace-nowrap cursor-pointer font-myanmar"
            >
              <Scissors className="w-3 h-3 text-violet-300" />
              <span>
                {isMy
                  ? `စာကြောင်းရှည် (${longSegmentsCount}) ပိုင်းဖြတ်ရန်`
                  : `Split Long (${longSegmentsCount})`}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={onAddSegment}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-800 transition-colors whitespace-nowrap cursor-pointer font-myanmar"
          >
            <Plus className="w-3 h-3 text-indigo-400" />
            <span>{t.addLineBtn}</span>
          </button>

          {onDownloadPrimarySrt && (
            <button
              type="button"
              disabled={segments.length === 0}
              onClick={onDownloadPrimarySrt}
              title={
                isMy
                  ? 'လက်ရှိ စာတန်းထိုးများကို .SRT ဖိုင်အဖြစ် တိုက်ရိုက်ဒေါင်းမည်'
                  : 'Download subtitles directly as UTF-8 .SRT file'
              }
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white transition-colors whitespace-nowrap disabled:opacity-40 cursor-pointer font-myanmar shadow-sm"
            >
              <Download className="w-3 h-3" />
              <span>{isMy ? '.SRT ဒေါင်း' : 'Download .SRT'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Collapsible Find & Replace All Bar */}
      {showReplaceBar && onFindAndReplaceAll && (
        <form
          onSubmit={handleExecuteReplaceAll}
          className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-xl bg-slate-900/95 border border-indigo-500/35 text-xs shrink-0"
        >
          <div className="flex items-center gap-1.5 text-indigo-300 font-semibold font-myanmar">
            <Replace className="w-3.5 h-3.5 shrink-0" />
            <span>{isMy ? 'ရှာဖွေ၍ အစားထိုးရန်:' : 'Find & Replace:'}</span>
          </div>

          <input
            type="text"
            value={findInput}
            onChange={(e) => setFindInput(e.target.value)}
            placeholder={isMy ? 'ရှာမည့် စကားလုံး...' : 'Find text...'}
            className="w-40 sm:w-48 bg-slate-950 border border-slate-800 focus:border-indigo-500 focus:outline-none rounded-lg px-2.5 py-1 text-xs text-slate-100 placeholder-slate-500 font-myanmar"
          />

          <span className="text-slate-500">→</span>

          <input
            type="text"
            value={replaceInput}
            onChange={(e) => setReplaceInput(e.target.value)}
            placeholder={isMy ? 'အစားထိုးမည့် စကားလုံး...' : 'Replace with...'}
            className="w-40 sm:w-48 bg-slate-950 border border-slate-800 focus:border-emerald-500 focus:outline-none rounded-lg px-2.5 py-1 text-xs text-slate-100 placeholder-slate-500 font-myanmar"
          />

          <select
            value={replaceScope}
            onChange={(e) => setReplaceScope(e.target.value as 'burmese' | 'all')}
            aria-label="Find and replace target columns"
            className="bg-slate-950 border border-slate-800 rounded-lg px-2 py-1 text-[11px] text-slate-200 font-myanmar focus:outline-none"
          >
            <option value="burmese">
              {isMy ? 'မြန်မာစာတန်း သီးသန့်' : 'Myanmar Column Only'}
            </option>
            <option value="all">
              {isMy ? 'ကော်လံအားလုံး (မူရင်း + မြန်မာ)' : 'All Columns (Source + MY)'}
            </option>
          </select>

          <button
            type="submit"
            disabled={!findInput || findMatchCount === 0 || isProcessing}
            className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-semibold transition-colors disabled:opacity-45 cursor-pointer font-myanmar"
          >
            <span>
              {isMy
                ? `အားလုံးအစားထိုးမည် (${findMatchCount})`
                : `Replace All (${findMatchCount})`}
            </span>
          </button>

          {lastReplacedCount !== null && (
            <span className="inline-flex items-center gap-1 text-[11px] text-emerald-400 font-myanmar">
              <Check className="w-3.5 h-3.5" />
              <span>
                {isMy
                  ? `${lastReplacedCount} ကြောင်း အစားထိုးပြီး!`
                  : `Replaced in ${lastReplacedCount} line(s)!`}
              </span>
            </span>
          )}

          <button
            type="button"
            onClick={() => setShowReplaceBar(false)}
            className="ml-auto text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </form>
      )}

      {/* Compact Scrollable Subtitle Table */}
      <div className="flex-1 min-h-0 overflow-x-auto overflow-y-auto max-h-[52vh] lg:max-h-none border border-slate-800/90 rounded-lg bg-slate-950/60">
        <table className="w-full text-left border-collapse">
          <thead className="sticky top-0 z-10 bg-slate-950 border-b border-slate-800 text-[11px] font-medium text-slate-400 font-myanmar">
            <tr>
              <th className="py-2 px-3 w-20">{t.colIndex}</th>
              <th className="py-2 px-3 w-36">{t.colTimestamp}</th>
              <th className="py-2 px-3 w-[35%]">
                {showOriginalText
                  ? isMy
                    ? `မူရင်းစာ (${episodeSourceLang.toUpperCase()}) နှင့် ${
                        isEnglishSource ? 'တရုတ် (中文)' : 'English'
                      }`
                    : `Original (${episodeSourceLang.toUpperCase()}) & ${
                        isEnglishSource ? 'Chinese' : 'English'
                      }`
                  : isEnglishSource
                  ? isMy
                    ? 'တရုတ်ဘာသာပြန် (中文)'
                    : 'Chinese (中文)'
                  : isMy
                  ? 'English ဘာသာပြန်'
                  : 'English Subtitle'}
              </th>
              <th className="py-2 px-3">
                {slangMode
                  ? isMy
                    ? 'မြန်မာ Slang စာတန်းထိုး'
                    : 'Myanmar Slang'
                  : isMy
                  ? 'Perfect Myanmar စာတန်းထိုး'
                  : 'Perfect Myanmar'}
              </th>
              <th className="py-2 px-3 w-36 text-right">{t.colActions}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70 text-xs">
            {filteredSegments.length === 0 ? (
              <tr>
                <td colSpan={5} className="py-8 text-center text-slate-500 font-myanmar">
                  {isMy
                    ? 'ရှာဖွေမှုနှင့် ကိုက်ညီသော စာကြောင်း မရှိပါ။'
                    : 'No subtitle lines match the current filter.'}
                </td>
              </tr>
            ) : (
              filteredSegments.map((seg) => {
                const lines = seg.burmeseText ? seg.burmeseText.split('\n') : [];
                const lineCount = lines.length;
                const maxCharsInLine = lines.reduce(
                  (acc, l) => Math.max(acc, l.trim().length),
                  0
                );
                const isSelected = seg.id === selectedSegmentId;
                const isCurrentlyPlaying = activeTimedSegmentId === seg.id;
                const resolvedSeg = resolveSegmentLanguages(
                  seg,
                  slangMode,
                  episodeSourceLang
                );
                const isOcr = isVisualOcrSegment(seg);
                const genderBadge = renderGenderBadge(seg.speakerGender);
                const hasNextSegment = seg.id < segments.length;

                return (
                  <tr
                    key={seg.id}
                    onClick={() => onRowSelectAndSeek(seg)}
                    className={`transition-colors align-top group cursor-pointer ${
                      isCurrentlyPlaying
                        ? 'bg-emerald-950/35 hover:bg-emerald-950/45'
                        : isSelected
                        ? 'bg-indigo-950/40 hover:bg-indigo-950/50'
                        : 'hover:bg-slate-900/60'
                    }`}
                  >
                    {/* # Index + OCR/Audio Track Toggle + Speaker Gender Pill */}
                    <td
                      className="py-2.5 px-3 font-mono-tabular text-xs font-semibold"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="flex flex-col items-start gap-1">
                        <button
                          type="button"
                          onClick={() => onRowSelectAndSeek(seg)}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border transition-colors cursor-pointer ${
                            isCurrentlyPlaying
                              ? 'bg-emerald-600 text-white border-emerald-500'
                              : isSelected
                              ? 'bg-indigo-600 text-white border-indigo-500'
                              : 'bg-slate-900 text-slate-300 border-slate-800 hover:border-indigo-500/50'
                          }`}
                        >
                          <Play className="w-2.5 h-2.5 fill-current" />
                          <span>#{seg.id}</span>
                        </button>

                        {/* Clickable Audio <-> Visual OCR Track Badge */}
                        <button
                          type="button"
                          onClick={() => toggleSegmentOcrMode(seg)}
                          title={
                            isOcr
                              ? isMy
                                ? `On-Screen Visual OCR (${
                                    resolveVisualCaptionPosition(seg).xPct
                                  }%, ${
                                    resolveVisualCaptionPosition(seg).yPct
                                  }%) — အောက်ခြေ Audio စာတန်းသို့ပြောင်းရန် နှိပ်ပါ`
                                : 'On-Screen Visual OCR caption — click to switch to bottom Audio track'
                              : isMy
                              ? 'အောက်ခြေ Audio စာတန်း — On-Screen Floating OCR သို့ပြောင်းရန် နှိပ်ပါ'
                              : 'Bottom Audio subtitle — click to switch to Floating Visual OCR track'
                          }
                          className={`inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-semibold tracking-wide uppercase border transition-colors cursor-pointer ${
                            isOcr
                              ? 'bg-cyan-950/80 text-cyan-300 border-cyan-500/40 hover:border-cyan-400'
                              : 'bg-slate-900/80 text-slate-500 border-slate-800 hover:text-slate-300'
                          }`}
                        >
                          {isOcr ? 'OCR' : 'Audio'}
                        </button>

                        {/* Clickable Speaker Gender Pronoun Selector */}
                        <button
                          type="button"
                          onClick={() => cycleSpeakerGender(seg)}
                          title={genderBadge.title}
                          className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-medium border transition-colors cursor-pointer font-myanmar ${genderBadge.className}`}
                        >
                          <UserCheck className="w-2.5 h-2.5 shrink-0" />
                          <span>{genderBadge.label}</span>
                        </button>
                      </div>
                    </td>

                    {/* Direct Editable Start / End Timestamp */}
                    <td className="py-2.5 px-3 font-mono-tabular text-[11px] text-slate-300 whitespace-nowrap">
                      <EditableTimestampCell
                        segId={seg.id}
                        startTime={seg.startTime}
                        endTime={seg.endTime}
                        isSelected={isSelected}
                        uiLanguage={uiLanguage}
                        onSelectSegmentId={onSelectSegmentId}
                        onUpdateSegment={onUpdateSegment}
                      />
                    </td>

                    {/* Original Source Transcript (STT/OCR) + Secondary Language */}
                    <td
                      className="py-2.5 px-3 space-y-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {showOriginalText && (
                        <div>
                          <div className="flex items-center justify-between text-[10px] text-amber-300/80 mb-0.5 font-myanmar">
                            <span>
                              {isMy
                                ? `မူရင်း (${isOcr ? 'OCR' : 'STT'}):`
                                : `Original (${isOcr ? 'OCR' : 'STT'}):`}
                            </span>
                            {seg.sceneSpeakerHint && (
                              <span className="text-[9px] text-slate-400 truncate max-w-[140px]">
                                {seg.sceneSpeakerHint}
                              </span>
                            )}
                          </div>
                          <input
                            type="text"
                            value={seg.originalText}
                            onFocus={() => onSelectSegmentId(seg.id)}
                            onChange={(e) =>
                              onUpdateSegment(seg.id, {
                                originalText: e.target.value,
                                error: undefined,
                              })
                            }
                            placeholder={
                              isMy
                                ? 'မူရင်း STT/OCR စာသား (ပြင်ပြီး ပြန်ပြင် နှိပ်နိုင်သည်)...'
                                : 'Original STT/OCR source text...'
                            }
                            aria-label={`Original source transcript for line ${seg.id}`}
                            className="w-full bg-amber-950/20 focus:bg-slate-950 border border-amber-500/25 focus:border-amber-400 focus:outline-none rounded-md px-2 py-1 text-xs text-amber-100 placeholder-slate-600 transition-colors"
                          />
                        </div>
                      )}

                      <textarea
                        rows={showOriginalText ? 1 : 2}
                        value={
                          isEnglishSource
                            ? seg.chineseText ?? resolvedSeg.chinese
                            : seg.englishText ?? resolvedSeg.english
                        }
                        onFocus={() => onSelectSegmentId(seg.id)}
                        onChange={(e) =>
                          onUpdateSegment(
                            seg.id,
                            isEnglishSource
                              ? { chineseText: e.target.value, error: undefined }
                              : { englishText: e.target.value, error: undefined }
                          )
                        }
                        placeholder={
                          isEnglishSource ? 'Chinese (中文)...' : 'English subtitle...'
                        }
                        aria-label={`${secondaryShortLabelEn} translation for line ${seg.id}`}
                        className="w-full bg-slate-900/90 focus:bg-slate-950 border border-slate-800 focus:border-sky-500 focus:outline-none rounded-md p-2 text-xs text-sky-100 placeholder-slate-600 leading-snug resize-y transition-colors"
                      />
                    </td>

                    {/* Primary Myanmar Subtitle */}
                    <td
                      className="py-2.5 px-3 space-y-1"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <textarea
                        rows={showOriginalText ? 2 : 2}
                        value={seg.burmeseText}
                        onFocus={() => onSelectSegmentId(seg.id)}
                        onChange={(e) => {
                          const val = e.target.value;
                          onUpdateSegment(seg.id, {
                            burmeseText: val,
                            ...(slangMode
                              ? { slangBurmeseText: val }
                              : { perfectBurmeseText: val }),
                            error: undefined,
                          });
                        }}
                        placeholder={t.placeholderBurmese}
                        aria-label={`Myanmar translation for line ${seg.id}`}
                        className="w-full font-myanmar bg-slate-900/90 focus:bg-slate-950 border border-slate-800 focus:border-indigo-500 focus:outline-none rounded-md p-2 text-xs text-emerald-100 placeholder-slate-600 resize-y transition-colors"
                      />
                      <div className="flex items-center justify-between text-[10px] text-slate-500 font-mono-tabular">
                        <span>
                          {lineCount > 0
                            ? `${lineCount}L · ${maxCharsInLine}c`
                            : 'Untranslated'}
                        </span>
                        {(lineCount > 2 ||
                          seg.burmeseText.replace(/\s+/g, ' ').trim().length > 48) && (
                          <span className="text-amber-400 font-myanmar">
                            {isMy ? 'Auto-Paged / ၂ ပိုင်းဖြတ်နိုင်' : 'Auto-Paged'}
                          </span>
                        )}
                      </div>
                      {seg.error && (
                        <div className="flex items-center gap-1 text-[11px] text-red-400">
                          <AlertCircle className="w-3 h-3 shrink-0" />
                          <span>{seg.error}</span>
                        </div>
                      )}
                    </td>

                    {/* Row Actions */}
                    <td
                      className="py-2.5 px-3 text-right whitespace-nowrap"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="flex flex-col items-end gap-1">
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={Boolean(seg.isRetranslating) || isProcessing}
                            onClick={() => onRetranslateLine(seg.id, false)}
                            title={t.retranslateBtn}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded bg-indigo-600/15 hover:bg-indigo-600/30 text-indigo-300 border border-indigo-500/30 transition-colors disabled:opacity-50 cursor-pointer font-myanmar"
                          >
                            <RefreshCw
                              className={`w-3 h-3 ${seg.isRetranslating ? 'animate-spin' : ''}`}
                            />
                            <span>{isMy ? 'ပြန်ပြင်' : 'Retry'}</span>
                          </button>

                          <button
                            type="button"
                            disabled={Boolean(seg.isRetranslating) || isProcessing}
                            onClick={() => onRetranslateLine(seg.id, true)}
                            title={t.retranslateSlangBtn}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 transition-colors disabled:opacity-50 cursor-pointer font-myanmar"
                          >
                            <Flame className="w-3 h-3 text-amber-400" />
                            <span>Slang</span>
                          </button>
                        </div>

                        <div className="flex items-center gap-1">
                          {onSplitSingleSegment &&
                            (seg.burmeseText.trim().length > 26 ||
                              seg.originalText.trim().length > 30) && (
                              <button
                                type="button"
                                disabled={isProcessing}
                                onClick={() => onSplitSingleSegment(seg.id)}
                                title={
                                  isMy
                                    ? 'ဒီစာကြောင်းကို အချိန်အချိုးကျ ၂ ကြောင်းခွဲရန်'
                                    : 'Split this line into 2 proportional segments'
                                }
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium rounded bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 transition-colors disabled:opacity-50 cursor-pointer font-myanmar"
                              >
                                <Scissors className="w-2.5 h-2.5 text-emerald-400" />
                                <span>{isMy ? 'ခွဲ' : 'Split'}</span>
                              </button>
                            )}

                          {onMergeSegmentWithNext && hasNextSegment && (
                            <button
                              type="button"
                              disabled={isProcessing}
                              onClick={() => onMergeSegmentWithNext(seg.id)}
                              title={
                                isMy
                                  ? `အောက်စာကြောင်း (#${seg.id + 1}) နှင့် တစ်ကြောင်းတည်းပေါင်းရန်`
                                  : `Merge with next line (#${seg.id + 1})`
                              }
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium rounded bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 border border-sky-500/30 transition-colors disabled:opacity-50 cursor-pointer font-myanmar"
                            >
                              <GitMerge className="w-2.5 h-2.5 text-sky-400" />
                              <span>{isMy ? 'ပေါင်း' : 'Merge'}</span>
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => onDeleteSegment(seg.id)}
                            aria-label={`Delete subtitle line ${seg.id}`}
                            title={isMy ? 'ဒီစာကြောင်းဖျက်ရန်' : 'Delete line'}
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[11px] text-slate-500 hover:text-red-400 transition-colors cursor-pointer font-myanmar"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
