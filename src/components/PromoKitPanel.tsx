import React, { useCallback, useState } from 'react';
import { Check, Copy, Loader2, Sparkles, Clock } from 'lucide-react';
import type { PromoKitResult, UILanguage } from '../types/subtitle';
import { CoverPhotoStudio } from './CoverPhotoStudio';

function formatPromoTimestamp(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const mm = Math.floor(total / 60);
  const ss = total % 60;
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

interface PromoKitPanelProps {
  uiLanguage: UILanguage;
  promoKit: PromoKitResult | null;
  isGenerating: boolean;
  canGenerate: boolean;
  onGenerate: () => void;
  onRegenerate: () => void;
  mediaFile?: File | null;
  projectTitle?: string;
  projectScopeKey?: string;
  getPreviewCurrentTime?: () => number;
  onSeekPreview?: (sec: number) => void;
}

function CopyRow(props: {
  label: string;
  text: string;
  isMy: boolean;
  multiline?: boolean;
}) {
  const { label, text, isMy, multiline } = props;
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async () => {
    if (!text.trim()) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  }, [text]);

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-semibold text-slate-400 font-myanmar uppercase tracking-wide">
          {label}
        </span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          disabled={!text.trim()}
          className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-medium bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 disabled:opacity-40 cursor-pointer"
        >
          {copied ? (
            <>
              <Check className="w-3 h-3 text-emerald-400" />
              <span className="font-myanmar">{isMy ? 'ကူးယူပြီး ✓' : 'Copied ✓'}</span>
            </>
          ) : (
            <>
              <Copy className="w-3 h-3" />
              <span>{isMy ? 'ကူးယူ' : 'Copy'}</span>
            </>
          )}
        </button>
      </div>
      <p
        className={`text-xs text-slate-100 font-myanmar leading-relaxed ${
          multiline ? 'whitespace-pre-wrap' : ''
        }`}
      >
        {text || '—'}
      </p>
    </div>
  );
}

export const PromoKitPanel: React.FC<PromoKitPanelProps> = ({
  uiLanguage,
  promoKit,
  isGenerating,
  canGenerate,
  onGenerate,
  onRegenerate,
  mediaFile = null,
  projectTitle = 'episode',
  projectScopeKey = '',
  getPreviewCurrentTime,
  onSeekPreview,
}) => {
  const isMy = uiLanguage === 'my';
  const fbWithTags =
    promoKit && promoKit.facebookSynopsis
      ? `${promoKit.facebookSynopsis}\n\n${promoKit.hashtags.join(' ')}`
      : '';

  return (
    <div className="rounded-xl border border-fuchsia-500/30 bg-slate-950/80 p-3.5 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-xs font-bold text-slate-100 font-myanmar flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-fuchsia-400" />
            {isMy ? 'Promo & Cover Studio' : 'Promo & Cover Studio'}
          </h3>
          <p className="text-[11px] text-slate-400 font-myanmar mt-0.5">
            {isMy
              ? 'Facebook / TikTok အညွှန်းနှင့် Cover အတွက် ခေါင်းစဉ် ထုတ်ရန်'
              : 'Generate hook titles, social copy, and climax timestamps for covers.'}
          </p>
        </div>
        <PromoKitActions
          isMy={isMy}
          hasKit={Boolean(promoKit)}
          isGenerating={isGenerating}
          canGenerate={canGenerate}
          onGenerate={onGenerate}
          onRegenerate={onRegenerate}
        />
      </div>

      {!canGenerate && (
        <p className="text-[11px] text-amber-200/90 font-myanmar rounded-lg border border-amber-500/25 bg-amber-950/20 px-2.5 py-2">
          {isMy
            ? 'မြန်မာဘာသာပြန် စာတန်း သို့မဟုတ် Movie Recap စကရစ်ပ်ဖ်ရှိမှ ထုတ်နိုင်ပါသည်။'
            : 'Requires localized subtitles or a Movie Recap script.'}
        </p>
      )}

      {promoKit && (
        <div className="space-y-2 pt-1 border-t border-slate-800/80">
          {promoKit.hookTitles.map((title, idx) => (
            <CopyRow
              key={`hook-${idx}`}
              label={isMy ? `Hook Title ${idx + 1}` : `Hook Title ${idx + 1}`}
              text={title}
              isMy={isMy}
            />
          ))}
          <CopyRow
            label={isMy ? 'Cover Headline' : 'Cover Headline'}
            text={promoKit.coverHeadline}
            isMy={isMy}
          />
          <CopyRow
            label={isMy ? 'Facebook Synopsis' : 'Facebook Synopsis'}
            text={fbWithTags}
            isMy={isMy}
            multiline
          />
          <CopyRow
            label={isMy ? 'TikTok Caption' : 'TikTok Caption'}
            text={promoKit.tiktokCaption}
            isMy={isMy}
            multiline
          />

          <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
            <p className="text-[10px] font-semibold text-slate-400 font-myanmar mb-2">
              {isMy ? 'Climax Cover Timestamps (Phase 6B)' : 'Climax Cover Timestamps (Phase 6B)'}
            </p>
            <div className="flex flex-wrap gap-2">
              {promoKit.bestCoverTimestampsSec.map((ts, i) => (
                <span
                  key={`ts-${i}-${ts}`}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-fuchsia-500/15 border border-fuchsia-500/35 text-fuchsia-200 text-xs font-mono font-mono-tabular"
                >
                  <Clock className="w-3 h-3" />
                  {formatPromoTimestamp(ts)}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}

      {mediaFile && (
        <CoverPhotoStudio
          key={projectScopeKey || projectTitle}
          uiLanguage={uiLanguage}
          projectTitle={projectTitle}
          projectScopeKey={projectScopeKey || projectTitle}
          mediaFile={mediaFile}
          promoKit={promoKit}
          getPreviewCurrentTime={getPreviewCurrentTime}
          onSeekPreview={onSeekPreview}
        />
      )}
    </div>
  );
};

function PromoKitActions(props: {
  isMy: boolean;
  hasKit: boolean;
  isGenerating: boolean;
  canGenerate: boolean;
  onGenerate: () => void;
  onRegenerate: () => void;
}) {
  const { isMy, hasKit, isGenerating, canGenerate, onGenerate, onRegenerate } = props;
  return (
    <div className="flex flex-wrap gap-1.5 shrink-0">
      {!hasKit ? (
        <button
          type="button"
          disabled={!canGenerate || isGenerating}
          onClick={onGenerate}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-fuchsia-600 hover:bg-fuchsia-500 text-white text-xs font-bold disabled:opacity-45 cursor-pointer font-myanmar"
        >
          {isGenerating ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Sparkles className="w-3.5 h-3.5" />
          )}
          <span>{isMy ? '✨ ခေါင်းစဉ်နှင့် အညွှန်းထုတ်မည်' : 'Generate promo kit'}</span>
        </button>
      ) : (
        <button
          type="button"
          disabled={!canGenerate || isGenerating}
          onClick={onRegenerate}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-fuchsia-200 border border-fuchsia-500/35 text-xs font-bold disabled:opacity-45 cursor-pointer font-myanmar"
        >
          {isGenerating ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Sparkles className="w-3.5 h-3.5" />
          )}
          <span>{isMy ? 'ပြန်ထုတ်မည်' : 'Regenerate'}</span>
        </button>
      )}
    </div>
  );
}