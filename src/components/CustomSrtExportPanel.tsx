import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bold,
  BookOpen,
  Check,
  Code2,
  Copy,
  Download,
  Eraser,
  Eye,
  FileCode2,
  FileDown,
  Film,
  FlaskConical,
  Italic,
  Palette,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Underline,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import {
  GlossaryEntry,
  SrtOutputTagSyntax,
  SrtStyleFormat,
  SrtStyleMatchMode,
  SrtStylePresetId,
  SrtStyleRule,
  SrtStyleScope,
  SrtStylingConfig,
  SubtitleSegment,
  UILanguage,
} from '../types/subtitle';
import {
  COLOR_HEX_TO_TEXT_CLASS,
  DEFAULT_SRT_STYLING_CONFIG,
  SRT_STYLE_COLOR_SWATCHES,
  SRT_STYLE_PRESETS,
  analyzeSrtStylingMatches,
  applySrtStylingToText,
  buildRulesFromGlossary,
  convertStyledLineToAssOverrides,
  createConfigFromPreset,
  exportStylingRulesJson,
  parseImportedStylingRulesJson,
  parseStyledLineToSpans,
} from '../utils/srtStyling';

interface CustomSrtExportPanelProps {
  uiLanguage: UILanguage;
  segments: SubtitleSegment[];
  glossaryEntries: GlossaryEntry[];
  config: SrtStylingConfig;
  onChangeConfig: (next: SrtStylingConfig) => void;
  onExportCustomStyledSrt: (config: SrtStylingConfig) => void;
  onExportCustomStyledAss?: (config: SrtStylingConfig) => void;
  onCopyCustomStyledSrt?: (config: SrtStylingConfig) => Promise<boolean> | boolean;
  onApplyStylingToEditorLines?: (config: SrtStylingConfig) => void;
  onStripTagsFromEditorLines?: () => void;
  styleOnly?: boolean;
}

type PreviewTabMode = 'visual' | 'srt' | 'ass';

const FORMAT_OPTIONS: Array<{
  id: SrtStyleFormat;
  label: string;
  shortLabel: string;
  icon: React.ReactNode;
}> = [
  { id: 'italic', label: 'Italic', shortLabel: 'I', icon: <Italic className="w-3 h-3" /> },
  { id: 'bold', label: 'Bold', shortLabel: 'B', icon: <Bold className="w-3 h-3" /> },
  { id: 'underline', label: 'Underline', shortLabel: 'U', icon: <Underline className="w-3 h-3" /> },
  {
    id: 'bold_italic',
    label: 'Bold+Italic',
    shortLabel: 'BI',
    icon: (
      <span className="inline-flex items-center font-bold italic text-[10px] leading-none">BI</span>
    ),
  },
  { id: 'color', label: 'Color', shortLabel: 'Clr', icon: <Palette className="w-3 h-3" /> },
];

const DEFAULT_SANDBOX_TEXT =
  'ဆရာ၊ (စိတ်ထဲက) ကျွန်တော် **အဆင်သင့်** ဖြစ်နေပါပြီ။';

function renderVisualSpans(styledText: string, syntax: SrtOutputTagSyntax): React.ReactNode {
  const lines = styledText.split('\n');
  return lines.map((line, lineIdx) => {
    const spans = parseStyledLineToSpans(line, syntax);
    return (
      <React.Fragment key={lineIdx}>
        {lineIdx > 0 && <br />}
        {spans.length === 0
          ? line
          : spans.map((sp, spIdx) => {
              const colorClass = sp.colorHex
                ? COLOR_HEX_TO_TEXT_CLASS[sp.colorHex.toLowerCase()] || 'text-amber-300'
                : '';
              return (
                <span
                  key={spIdx}
                  className={`${sp.bold ? 'font-bold' : ''} ${sp.italic ? 'italic' : ''} ${
                    sp.underline ? 'underline underline-offset-2' : ''
                  } ${colorClass}`}
                >
                  {sp.text}
                </span>
              );
            })}
      </React.Fragment>
    );
  });
}

export const CustomSrtExportPanel: React.FC<CustomSrtExportPanelProps> = ({
  uiLanguage,
  segments,
  glossaryEntries,
  config,
  onChangeConfig,
  onExportCustomStyledSrt,
  onExportCustomStyledAss,
  onCopyCustomStyledSrt,
  onApplyStylingToEditorLines,
  onStripTagsFromEditorLines,
  styleOnly = false,
}) => {
  const isMy = uiLanguage === 'my';
  const [isStudioOpen, setIsStudioOpen] = useState(false);
  const [previewTab, setPreviewTab] = useState<PreviewTabMode>('visual');
  const [sandboxInput, setSandboxInput] = useState<string>(DEFAULT_SANDBOX_TEXT);
  const [copiedFeedback, setCopiedFeedback] = useState(false);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const importFileInputRef = useRef<HTMLInputElement | null>(null);

  const showTempBanner = (msg: string) => {
    setStatusBanner(msg);
    window.setTimeout(() => {
      setStatusBanner((prev) => (prev === msg ? null : prev));
    }, 3200);
  };

  useEffect(() => {
    if (!isStudioOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsStudioOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isStudioOpen]);

  const activeRuleCount = useMemo(
    () => config.rules.filter((r) => r.enabled).length,
    [config.rules]
  );

  const analysis = useMemo(
    () => analyzeSrtStylingMatches(segments, config, 14),
    [segments, config]
  );

  const sandboxResult = useMemo(() => {
    const effective: SrtStylingConfig = { ...config, enabled: true };
    const srtRes = applySrtStylingToText(sandboxInput, effective);
    const htmlRes = applySrtStylingToText(sandboxInput, effective, {
      forceSyntax: 'srt_html',
    });
    const assOut = htmlRes.text
      .split('\n')
      .map((l) => convertStyledLineToAssOverrides(l, 'srt_html'))
      .join('\\N');
    return {
      srtText: srtRes.text,
      htmlText: htmlRes.text,
      assText: assOut,
      matchedCount: srtRes.matchedRuleIds.length,
    };
  }, [sandboxInput, config]);

  const updateConfig = (patch: Partial<SrtStylingConfig>, markCustom = false) => {
    onChangeConfig({
      ...config,
      ...patch,
      ...(markCustom ? { presetId: 'custom' as SrtStylePresetId } : {}),
    });
  };

  const handleSelectPreset = (presetId: Exclude<SrtStylePresetId, 'custom'>) => {
    const next = createConfigFromPreset(presetId, config);
    onChangeConfig(next);
    const meta = SRT_STYLE_PRESETS.find((p) => p.id === presetId);
    if (meta) {
      showTempBanner(
        isMy
          ? `Preset "${meta.labelMy}" ပြောင်းလဲပြီးပါပြီ`
          : `Switched to "${meta.labelEn}" preset`
      );
    }
  };

  const updateRule = (id: string, patch: Partial<SrtStyleRule>) => {
    updateConfig(
      {
        rules: config.rules.map((r) => (r.id === id ? { ...r, ...patch } : r)),
      },
      true
    );
  };

  const handleAddRule = () => {
    const newRule: SrtStyleRule = {
      id: `rule-custom-${Date.now()}`,
      name: isMy ? 'စည်းမျဉ်းအသစ် (နာမ်စား / ဇာတ်ကောင်)' : 'Custom Pronoun / Role Rule',
      enabled: true,
      matchMode: 'keywords',
      patterns: 'ကျွန်တော်, သခင်လေး',
      format: 'bold',
      colorHex: '#fbbf24',
      scope: 'matched_phrase',
    };
    updateConfig({ rules: [newRule, ...config.rules] }, true);
  };

  const handleDeleteRule = (id: string) => {
    updateConfig({ rules: config.rules.filter((r) => r.id !== id) }, true);
  };

  const handleSyncFromGlossary = () => {
    const generated = buildRulesFromGlossary(glossaryEntries);
    if (generated.length === 0) {
      showTempBanner(
        isMy ? 'Glossary ထဲတွင် ဝေါဟာရ မရှိသေးပါ' : 'No glossary entries found to import'
      );
      return;
    }
    const existingWithoutOldGlossary = config.rules.filter(
      (r) => !r.id.startsWith('rule-glossary-')
    );
    updateConfig({ rules: [...generated, ...existingWithoutOldGlossary] }, true);
    showTempBanner(
      isMy
        ? `Glossary မှ စည်းမျဉ်း ${generated.length} ခု ထည့်သွင်းပြီးပါပြီ`
        : `Imported ${generated.length} rule(s) from Series Glossary`
    );
  };

  const handleResetDefaults = () => {
    onChangeConfig(DEFAULT_SRT_STYLING_CONFIG);
    showTempBanner(
      isMy ? 'မူလ Cinema/Drama စည်းမျဉ်းများသို့ ပြန်လည်သတ်မှတ်ပြီးပါပြီ' : 'Reset to Cinema/Drama defaults'
    );
  };

  const handleImportJsonFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseImportedStylingRulesJson(text);
      if (!parsed) {
        showTempBanner(
          isMy ? 'JSON ဖိုင်ပုံစံ မမှန်ကန်ပါ' : 'Invalid styling rules JSON file'
        );
        return;
      }
      onChangeConfig(parsed);
      showTempBanner(
        isMy
          ? `JSON မှ စည်းမျဉ်း ${parsed.rules.length} ခု တင်သွင်းပြီးပါပြီ`
          : `Imported ${parsed.rules.length} rule(s) from JSON`
      );
    } catch {
      showTempBanner(isMy ? 'JSON ဖတ်ရာတွင် အမှားဖြစ်ပါသည်' : 'Failed to read JSON file');
    }
  };

  const handleCopyClick = async () => {
    if (!onCopyCustomStyledSrt) return;
    const ok = await onCopyCustomStyledSrt(config);
    if (ok) {
      setCopiedFeedback(true);
      showTempBanner(isMy ? 'Styled SRT ကို Clipboard ထဲ ကူးယူပြီးပါပြီ' : 'Copied Styled SRT to clipboard');
      window.setTimeout(() => setCopiedFeedback(false), 2000);
    }
  };

  const activePresetMeta = SRT_STYLE_PRESETS.find((p) => p.id === config.presetId);
  const canExport = segments.length > 0;

  return (
    <>
      {/* 1. COMPACT STYLING CARD (Style Tab or Legacy Full Mode) */}
      <div className={`${styleOnly ? 'bg-slate-950/90 border border-slate-800/90 rounded-lg p-3' : 'pt-2.5 border-t border-slate-800/90'} space-y-3`}>
        {/* Card Header + Live Match Counter */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <div className="p-1.5 rounded-lg bg-fuchsia-500/15 border border-fuchsia-500/30 shrink-0">
              <Sparkles className="w-3.5 h-3.5 text-fuchsia-300" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-xs font-bold text-slate-100 font-myanmar truncate">
                  {isMy ? 'စာသား Highlight နှင့် စတိုင်' : 'Text & Highlight Rules'}
                </span>
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-fuchsia-500/20 text-fuchsia-200 border border-fuchsia-500/30 font-mono-tabular">
                  {activeRuleCount} {isMy ? 'ခု' : 'rules'}
                </span>
              </div>
              <p className="text-[10px] text-slate-400 font-myanmar truncate">
                {analysis.totalLines > 0
                  ? isMy
                    ? `${analysis.matchedLines} / ${analysis.totalLines} ကြောင်း စတိုင်သက်ရောက်နေသည်`
                    : `${analysis.matchedLines} / ${analysis.totalLines} lines styled live`
                  : isMy
                  ? 'Bold · Italic · Color · Video & MP4'
                  : 'Bold · Italic · Color · Video & MP4'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setIsStudioOpen(true)}
            className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-fuchsia-600/20 hover:bg-fuchsia-600/35 text-fuchsia-200 border border-fuchsia-500/40 text-[11px] font-semibold transition-colors cursor-pointer font-myanmar"
            title={isMy ? 'စည်းမျဉ်းများ အကျယ်ပြင်ဆင်ရန်' : 'Open Full Styling Rule Studio'}
          >
            <SlidersHorizontal className="w-3 h-3" />
            <span>{isMy ? 'Rule Studio' : 'Studio'}</span>
          </button>
        </div>

        {/* 1-Click Preset Selector Chips */}
        <div className="grid grid-cols-2 gap-1.5">
          {SRT_STYLE_PRESETS.map((preset) => {
            const isSelected = config.presetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => handleSelectPreset(preset.id)}
                className={`px-2.5 py-1.5 rounded-lg border text-left transition-all cursor-pointer font-myanmar ${
                  isSelected
                    ? 'bg-fuchsia-600/25 border-fuchsia-400/70 text-fuchsia-100 shadow-sm'
                    : 'bg-slate-900/90 border-slate-800 text-slate-300 hover:border-slate-700 hover:text-white'
                }`}
              >
                <div className="text-[11px] font-bold truncate">
                  {isMy ? preset.labelMy : preset.labelEn}
                </div>
                <div className="text-[10px] text-slate-400 truncate mt-0.5">
                  {preset.rules.length} {isMy ? 'စည်းမျဉ်း' : 'rules'}
                </div>
              </button>
            );
          })}
        </div>

        {/* Live Video Preview & Hardsub MP4 Sync Toggle */}
        <label
          className={`flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg border cursor-pointer transition-colors ${
            config.enabled && config.applyToVideoPreviewAndRender
              ? 'bg-emerald-950/35 border-emerald-500/40 text-emerald-200'
              : 'bg-slate-900/80 border-slate-800 text-slate-400'
          }`}
        >
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold font-myanmar leading-snug">
            <Film className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
            <span>
              {isMy
                ? 'Video Preview နှင့် MP4 ထဲပါ Live ထည့်မည်'
                : 'Live on Video Preview & MP4 Render'}
            </span>
          </span>
          <input
            type="checkbox"
            checked={Boolean(config.enabled && config.applyToVideoPreviewAndRender)}
            onChange={(e) =>
              updateConfig({
                enabled: e.target.checked ? true : config.enabled,
                applyToVideoPreviewAndRender: e.target.checked,
              })
            }
            className="w-3.5 h-3.5 rounded accent-emerald-500 cursor-pointer shrink-0"
          />
        </label>

        {styleOnly ? (
          <div className="space-y-2.5">
            {/* Compact Inline Rule Toggles */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-slate-400 font-myanmar">
                <span>{isMy ? 'လက်ရှိ စည်းမျဉ်းများ (Quick Toggle)' : 'Active Rules'}</span>
                <button
                  type="button"
                  onClick={handleAddRule}
                  className="inline-flex items-center gap-0.5 text-fuchsia-300 hover:text-fuchsia-200 font-semibold cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  <span>{isMy ? 'ထပ်ထည့်' : 'Add'}</span>
                </button>
              </div>
              <div className="space-y-1 max-h-52 overflow-y-auto pr-0.5">
                {config.rules.map((rule) => {
                  const hitCount = analysis.perRuleCounts[rule.id] || 0;
                  return (
                    <label
                      key={rule.id}
                      className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-[11px] cursor-pointer transition-colors ${
                        rule.enabled
                          ? 'bg-slate-900/90 border-slate-800 text-slate-200'
                          : 'bg-slate-950/60 border-slate-800/60 text-slate-500'
                      }`}
                    >
                      <span className="inline-flex items-center gap-2 min-w-0">
                        <input
                          type="checkbox"
                          checked={rule.enabled}
                          onChange={(e) => updateRule(rule.id, { enabled: e.target.checked })}
                          className="w-3.5 h-3.5 rounded accent-fuchsia-500 cursor-pointer shrink-0"
                        />
                        <span className="truncate font-myanmar">{rule.name}</span>
                      </span>
                      <span className="text-[10px] font-mono-tabular text-slate-400 shrink-0">
                        {rule.format} · {hitCount}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>

            {/* Open Full Rule Studio CTA */}
            <button
              type="button"
              onClick={() => setIsStudioOpen(true)}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-fuchsia-600/20 hover:bg-fuchsia-600/35 text-fuchsia-200 border border-fuchsia-500/40 transition-colors cursor-pointer font-myanmar"
            >
              <Wand2 className="w-3.5 h-3.5 text-fuchsia-300" />
              <span>{isMy ? 'Rule Studio အပြည့်ဖွင့်၍ ပြင်မည်' : 'Open Full Rule Studio'}</span>
            </button>

            {/* Quick Bake / Strip Editor Tags */}
            {(onApplyStylingToEditorLines || onStripTagsFromEditorLines) && (
              <div className="grid grid-cols-2 gap-1.5 pt-1 border-t border-slate-800/80">
                {onApplyStylingToEditorLines && (
                  <button
                    type="button"
                    disabled={!canExport}
                    onClick={() => onApplyStylingToEditorLines(config)}
                    className="inline-flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-medium rounded-lg bg-slate-900 hover:bg-slate-800 text-indigo-300 border border-slate-800 disabled:opacity-45 cursor-pointer font-myanmar"
                  >
                    <Wand2 className="w-3 h-3" />
                    <span>{isMy ? 'Editor ထဲထည့်' : 'Bake Tags'}</span>
                  </button>
                )}
                {onStripTagsFromEditorLines && (
                  <button
                    type="button"
                    disabled={!canExport}
                    onClick={onStripTagsFromEditorLines}
                    className="inline-flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-medium rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-slate-200 border border-slate-800 disabled:opacity-45 cursor-pointer font-myanmar"
                  >
                    <Eraser className="w-3 h-3" />
                    <span>{isMy ? 'Tag ဖြုတ်မည်' : 'Strip Tags'}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        ) : (
          <>
            {/* Direct 1-Click Export Actions: Styled .srt | Styled .ass | Copy */}
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => onExportCustomStyledSrt(config)}
                disabled={!canExport}
                className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-[11px] font-bold rounded-lg bg-gradient-to-r from-fuchsia-600 to-indigo-600 hover:from-fuchsia-500 hover:to-indigo-500 text-white transition-all disabled:opacity-45 cursor-pointer font-myanmar shadow-sm"
              >
                <FileDown className="w-3.5 h-3.5 shrink-0" />
                <span>Styled .srt</span>
              </button>

              {onExportCustomStyledAss ? (
                <button
                  type="button"
                  onClick={() => onExportCustomStyledAss(config)}
                  disabled={!canExport}
                  className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-[11px] font-bold rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 transition-colors disabled:opacity-45 cursor-pointer font-myanmar"
                  title={
                    isMy
                      ? 'VLC / PotPlayer / CapCut / Premiere အတွက် အရောင်နှင့် Bold/Italic အပြည့်အစုံပါသော .ass ဖိုင်'
                      : 'Download Advanced SubStation Alpha (.ass) with full color & style overrides'
                  }
                >
                  <FileCode2 className="w-3.5 h-3.5 shrink-0 text-amber-300" />
                  <span>Pro .ass</span>
                </button>
              ) : null}
            </div>

            {/* Secondary Action Row: Copy SRT + Open Full Rule Studio */}
            <div className="flex items-center gap-1.5">
              {onCopyCustomStyledSrt && (
                <button
                  type="button"
                  onClick={() => void handleCopyClick()}
                  disabled={!canExport}
                  className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1.5 text-[10px] font-semibold rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-800 transition-colors disabled:opacity-45 cursor-pointer font-myanmar"
                >
                  {copiedFeedback ? (
                    <>
                      <Check className="w-3 h-3 text-emerald-400" />
                      <span className="text-emerald-300">{isMy ? 'ကူးပြီး' : 'Copied'}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3 text-slate-400" />
                      <span>{isMy ? 'SRT ကူးမည်' : 'Copy SRT'}</span>
                    </>
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={() => setIsStudioOpen(true)}
                className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1.5 text-[10px] font-semibold rounded-lg bg-fuchsia-950/40 hover:bg-fuchsia-900/50 text-fuchsia-200 border border-fuchsia-500/30 transition-colors cursor-pointer font-myanmar"
              >
                <Wand2 className="w-3 h-3 text-fuchsia-300" />
                <span>{isMy ? 'Rule Studio ဖွင့်ရန်' : 'Open Rule Studio'}</span>
              </button>
            </div>
          </>
        )}
      </div>

      {/* 2. SPACIOUS FULL-WIDTH CENTERED MODAL RULE STUDIO */}
      {isStudioOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 backdrop-blur-sm p-2 sm:p-4"
          onClick={() => setIsStudioOpen(false)}
        >
          <div
            className="w-full max-w-6xl max-h-[92vh] bg-slate-900 border border-slate-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="px-4 sm:px-5 py-3.5 bg-slate-950/90 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="p-2 rounded-xl bg-fuchsia-500/15 border border-fuchsia-500/30 shrink-0">
                  <Sparkles className="w-4 h-4 text-fuchsia-300" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="text-sm sm:text-base font-bold text-white font-myanmar truncate">
                      {isMy
                        ? 'Custom SRT / ASS & Video Styling Studio'
                        : 'Custom SRT / ASS & Video Styling Studio'}
                    </h2>
                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded-md bg-fuchsia-500/20 text-fuchsia-200 border border-fuchsia-500/35">
                      {activePresetMeta
                        ? isMy
                          ? activePresetMeta.labelMy
                          : activePresetMeta.labelEn
                        : isMy
                        ? 'Custom စိတ်ကြိုက်'
                        : 'Custom'}
                    </span>
                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-myanmar">
                      {analysis.matchedLines} / {analysis.totalLines}{' '}
                      {isMy ? 'ကြောင်း Styled' : 'lines styled'}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400 font-myanmar mt-0.5 truncate">
                    {isMy
                      ? 'နာမ်စား၊ ဇာတ်ကောင်၊ စိတ်ကူး (...) နှင့် Markdown စတိုင်များကို Live Video Preview · Hardsub MP4 · .srt · .ass အားလုံးတွင် တပြိုင်နက် သက်ရောက်စေပါသည်။'
                      : 'Rules apply live to Video Preview, Hardsub MP4 Renders (WebCodecs & FFmpeg), Styled .srt, and Pro .ass exports.'}
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setIsStudioOpen(false)}
                className="p-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-white border border-slate-800 transition-colors cursor-pointer shrink-0"
                title={isMy ? 'ပိတ်မည် (Esc)' : 'Close (Esc)'}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Optional Temporary Feedback Banner */}
            {statusBanner && (
              <div className="px-4 py-2 bg-emerald-950/60 border-b border-emerald-500/30 text-emerald-200 text-xs font-medium font-myanmar flex items-center gap-2 shrink-0">
                <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span>{statusBanner}</span>
              </div>
            )}

            {/* Modal Body — 2 Columns */}
            <div className="flex-1 overflow-y-auto p-4 sm:p-5 grid grid-cols-1 lg:grid-cols-12 gap-4">
              {/* LEFT COLUMN (7 cols): Presets + Output Settings + Rule Builder */}
              <div className="lg:col-span-7 space-y-4">
                {/* 1-Click Presets Grid */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-slate-200 font-myanmar">
                      {isMy ? '၁။ 1-Click အဆင်သင့် Preset များ' : '1. Ready-Made Presets'}
                    </span>
                    <span className="text-[10px] text-slate-400 font-myanmar">
                      {isMy ? 'နှိပ်လိုက်ရုံဖြင့် စည်းမျဉ်းများ ချက်ချင်းပြောင်းမည်' : 'Click to switch instantly'}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {SRT_STYLE_PRESETS.map((preset) => {
                      const isSelected = config.presetId === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => handleSelectPreset(preset.id)}
                          className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer font-myanmar ${
                            isSelected
                              ? 'bg-fuchsia-600/20 border-fuchsia-400/70 text-white shadow-sm'
                              : 'bg-slate-950/70 border-slate-800 text-slate-300 hover:border-slate-700'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-bold">
                              {isMy ? preset.labelMy : preset.labelEn}
                            </span>
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-900 text-slate-300 border border-slate-800">
                              {preset.rules.length} {isMy ? 'ခု' : 'rules'}
                            </span>
                          </div>
                          <p className="text-[10px] text-slate-400 mt-1 leading-relaxed">
                            {isMy ? preset.descMy : preset.descEn}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Output Options & Sync Switches */}
                <div className="p-3.5 rounded-xl bg-slate-950/75 border border-slate-800 space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="text-[11px] font-semibold text-slate-300 font-myanmar">
                        {isMy ? 'ထုတ်ယူမည့် စာတန်းလမ်းကြောင်း (Track)' : 'Export Subtitle Track'}
                      </label>
                      <select
                        value={config.exportLanguage}
                        onChange={(e) =>
                          updateConfig({
                            exportLanguage: e.target.value as SrtStylingConfig['exportLanguage'],
                          })
                        }
                        className="w-full px-2.5 py-1.5 text-xs rounded-lg bg-slate-900 border border-slate-700 text-slate-100 focus:outline-none focus:border-fuchsia-500 font-myanmar"
                      >
                        <option value="perfect_myanmar">
                          {isMy ? 'မြန်မာ (စကားပြေ / Perfect)' : 'Perfect Myanmar'}
                        </option>
                        <option value="slang_myanmar">
                          {isMy ? 'မြန်မာ (လူငယ် Slang)' : 'Myanmar Slang'}
                        </option>
                        <option value="bilingual">
                          {isMy ? 'နှစ်ဘာသာ (Bilingual MY + EN/ZH)' : 'Bilingual (MY + EN/ZH)'}
                        </option>
                        <option value="english">
                          {isMy ? 'အင်္ဂလိပ် / တရုတ် (Secondary)' : 'Secondary Language (EN / ZH)'}
                        </option>
                      </select>
                    </div>

                    <div className="space-y-1">
                      <label className="text-[11px] font-semibold text-slate-300 font-myanmar">
                        {isMy ? '.srt Tag ပုံစံ (Output Syntax)' : '.srt Tag Format'}
                      </label>
                      <div className="grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          onClick={() => updateConfig({ tagSyntax: 'srt_html' })}
                          className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                            config.tagSyntax === 'srt_html'
                              ? 'bg-fuchsia-600/30 border-fuchsia-400/70 text-fuchsia-100'
                              : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          SRT HTML &lt;i&gt;/&lt;b&gt;
                        </button>
                        <button
                          type="button"
                          onClick={() => updateConfig({ tagSyntax: 'markdown' })}
                          className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                            config.tagSyntax === 'markdown'
                              ? 'bg-fuchsia-600/30 border-fuchsia-400/70 text-fuchsia-100'
                              : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          Markdown */**
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* 4 Clear Toggle Checkboxes */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-slate-800/80 text-[11px] font-myanmar">
                    <label className="flex items-center gap-2 text-emerald-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(config.enabled && config.applyToVideoPreviewAndRender)}
                        onChange={(e) =>
                          updateConfig({
                            enabled: e.target.checked ? true : config.enabled,
                            applyToVideoPreviewAndRender: e.target.checked,
                          })
                        }
                        className="w-3.5 h-3.5 rounded accent-emerald-500 cursor-pointer"
                      />
                      <span>
                        {isMy
                          ? 'Video Preview & MP4 Render တွင် Live ပြသမည်'
                          : 'Apply Live to Video Preview & MP4 Render'}
                      </span>
                    </label>

                    <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={config.convertInlineMarkdown}
                        onChange={(e) =>
                          updateConfig({ convertInlineMarkdown: e.target.checked })
                        }
                        className="w-3.5 h-3.5 rounded accent-fuchsia-500 cursor-pointer"
                      />
                      <span>
                        {isMy
                          ? 'Inline Markdown (**bold**, *italic*) အလိုအလျောက်ပြောင်း'
                          : 'Convert inline **bold** / *italic* / __u__'}
                      </span>
                    </label>

                    <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={config.italicizeSecondaryLanguage}
                        onChange={(e) =>
                          updateConfig({ italicizeSecondaryLanguage: e.target.checked })
                        }
                        className="w-3.5 h-3.5 rounded accent-fuchsia-500 cursor-pointer"
                      />
                      <span>
                        {isMy
                          ? 'Bilingual တွင် EN/ZH စာကြောင်းကို Italic လုပ်မည်'
                          : 'Auto-Italicize secondary language in Bilingual'}
                      </span>
                    </label>

                    <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={config.applyToStandardExports}
                        onChange={(e) =>
                          updateConfig({ applyToStandardExports: e.target.checked })
                        }
                        className="w-3.5 h-3.5 rounded accent-indigo-500 cursor-pointer"
                      />
                      <span>
                        {isMy
                          ? 'ပုံမှန် .srt ခလုတ်များတွင်ပါ ဤစတိုင် သက်ရောက်စေမည်'
                          : 'Also apply to standard .srt export buttons'}
                      </span>
                    </label>
                  </div>
                </div>

                {/* Rule List Toolbar */}
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-200 font-myanmar">
                      {isMy
                        ? `၂။ စတိုင်စည်းမျဉ်းများ (${activeRuleCount} / ${config.rules.length} ဖွင့်ထား)`
                        : `2. Styling Rules (${activeRuleCount} / ${config.rules.length} active)`}
                    </span>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={handleAddRule}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-fuchsia-600 hover:bg-fuchsia-500 text-white text-[11px] font-semibold transition-colors cursor-pointer font-myanmar"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>{isMy ? 'စည်းမျဉ်းအသစ်' : 'Add Rule'}</span>
                      </button>

                      {glossaryEntries.length > 0 && (
                        <button
                          type="button"
                          onClick={handleSyncFromGlossary}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/35 text-[11px] font-semibold transition-colors cursor-pointer font-myanmar"
                        >
                          <BookOpen className="w-3.5 h-3.5" />
                          <span>
                            {isMy
                              ? `Glossary မှယူ (${glossaryEntries.length})`
                              : `Sync Glossary (${glossaryEntries.length})`}
                          </span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => exportStylingRulesJson(config)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-[11px] font-medium transition-colors cursor-pointer"
                        title={isMy ? 'Rule Pack JSON သိမ်းမည်' : 'Export Rules JSON'}
                      >
                        <Download className="w-3 h-3" />
                        <span>JSON</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => importFileInputRef.current?.click()}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-[11px] font-medium transition-colors cursor-pointer"
                        title={isMy ? 'Rule Pack JSON တင်မည်' : 'Import Rules JSON'}
                      >
                        <Upload className="w-3 h-3" />
                        <span>Import</span>
                      </button>
                      <input
                        ref={importFileInputRef}
                        type="file"
                        accept=".json,application/json"
                        onChange={(e) => void handleImportJsonFile(e)}
                        className="hidden"
                      />

                      <button
                        type="button"
                        onClick={handleResetDefaults}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-white border border-slate-800 text-[11px] font-medium transition-colors cursor-pointer"
                        title={isMy ? 'မူလအတိုင်းပြန်ထားမည်' : 'Reset Defaults'}
                      >
                        <RotateCcw className="w-3 h-3" />
                      </button>
                    </div>
                  </div>

                  {/* Rule Cards */}
                  <div className="space-y-2 max-h-[380px] overflow-y-auto pr-1">
                    {config.rules.map((rule) => {
                      const hitCount = analysis.perRuleCounts[rule.id] || 0;
                      return (
                        <div
                          key={rule.id}
                          className={`p-3 rounded-xl border space-y-2.5 transition-colors ${
                            rule.enabled
                              ? 'bg-slate-950/90 border-slate-700/90'
                              : 'bg-slate-950/40 border-slate-800/60 opacity-60'
                          }`}
                        >
                          {/* Row 1: Enable + Editable Name + Hit Count Badge + Delete */}
                          <div className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={rule.enabled}
                              onChange={(e) => updateRule(rule.id, { enabled: e.target.checked })}
                              className="w-4 h-4 rounded accent-fuchsia-500 cursor-pointer shrink-0"
                            />
                            <input
                              type="text"
                              value={rule.name}
                              onChange={(e) => updateRule(rule.id, { name: e.target.value })}
                              placeholder={isMy ? 'စည်းမျဉ်းအမည်...' : 'Rule name...'}
                              className="flex-1 min-w-0 px-2 py-1 text-xs font-semibold rounded-lg bg-slate-900 border border-slate-800 text-slate-100 focus:outline-none focus:border-fuchsia-500 font-myanmar"
                            />
                            <span
                              className={`shrink-0 text-[10px] font-semibold px-2 py-0.5 rounded-md border font-myanmar ${
                                hitCount > 0
                                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                                  : 'bg-slate-900 text-slate-500 border-slate-800'
                              }`}
                            >
                              {hitCount} {isMy ? 'ကြောင်း' : 'hits'}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleDeleteRule(rule.id)}
                              className="p-1.5 rounded-lg text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer shrink-0"
                              title={isMy ? 'ဖျက်မည်' : 'Delete rule'}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>

                          {/* Row 2: Format Buttons + Color Swatches + Match Mode + Scope */}
                          <div className="flex flex-wrap items-center gap-2">
                            {/* Format Picker */}
                            <div className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-slate-900 border border-slate-800">
                              {FORMAT_OPTIONS.map((opt) => (
                                <button
                                  key={opt.id}
                                  type="button"
                                  onClick={() => updateRule(rule.id, { format: opt.id })}
                                  title={opt.label}
                                  className={`px-2 py-1 rounded-md text-[10px] font-semibold inline-flex items-center gap-1 transition-colors cursor-pointer ${
                                    rule.format === opt.id
                                      ? 'bg-fuchsia-600 text-white shadow-sm'
                                      : 'text-slate-400 hover:text-white'
                                  }`}
                                >
                                  {opt.icon}
                                  <span className="hidden sm:inline">{opt.shortLabel}</span>
                                </button>
                              ))}
                            </div>

                            {/* Color Swatches */}
                            {rule.format === 'color' && (
                              <div className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-slate-900 border border-slate-800">
                                {SRT_STYLE_COLOR_SWATCHES.map((swatch) => (
                                  <button
                                    key={swatch.hex}
                                    type="button"
                                    onClick={() => updateRule(rule.id, { colorHex: swatch.hex })}
                                    title={swatch.label}
                                    className={`w-4 h-4 rounded-full ${swatch.bgClass} transition-transform cursor-pointer ${
                                      (rule.colorHex || '#fbbf24').toLowerCase() === swatch.hex
                                        ? 'ring-2 ring-white scale-110'
                                        : 'opacity-70 hover:opacity-100'
                                    }`}
                                  />
                                ))}
                              </div>
                            )}

                            {/* Match Mode */}
                            <select
                              value={rule.matchMode}
                              onChange={(e) =>
                                updateRule(rule.id, {
                                  matchMode: e.target.value as SrtStyleMatchMode,
                                })
                              }
                              className="px-2 py-1 text-[11px] rounded-lg bg-slate-900 border border-slate-800 text-slate-200 focus:outline-none focus:border-fuchsia-500 font-myanmar"
                            >
                              <option value="keywords">
                                {isMy ? 'နာမ်စား / စကားလုံး' : 'Pronouns / Keywords'}
                              </option>
                              <option value="speaker_prefix">
                                {isMy ? 'Speaker: ရှေ့ဆက်' : 'Speaker Prefix (Name:)'}
                              </option>
                              <option value="brackets">
                                {isMy ? 'ကွင်းစ (...) / [...] / ♪' : 'Brackets (...) / [...] / ♪'}
                              </option>
                            </select>

                            {/* Scope */}
                            <select
                              value={rule.scope}
                              onChange={(e) =>
                                updateRule(rule.id, {
                                  scope: e.target.value as SrtStyleScope,
                                })
                              }
                              className="px-2 py-1 text-[11px] rounded-lg bg-slate-900 border border-slate-800 text-slate-200 focus:outline-none focus:border-fuchsia-500 font-myanmar"
                            >
                              <option value="matched_phrase">
                                {isMy ? 'စကားလုံးသာ Highlight' : 'Matched Phrase Only'}
                              </option>
                              <option value="whole_line">
                                {isMy ? 'တစ်ကြောင်းလုံး စတိုင်ထည့်' : 'Whole Line'}
                              </option>
                            </select>
                          </div>

                          {/* Row 3: Patterns Input */}
                          {rule.matchMode !== 'brackets' ? (
                            <input
                              type="text"
                              value={rule.patterns}
                              onChange={(e) => updateRule(rule.id, { patterns: e.target.value })}
                              placeholder={
                                rule.matchMode === 'speaker_prefix'
                                  ? 'Narrator, System, Phone, ဇာတ်ကြောင်းပြောသူ'
                                  : 'ကျွန်တော်, ဆရာ, သခင်လေး, Master, Captain'
                              }
                              className="w-full px-2.5 py-1.5 text-xs rounded-lg bg-slate-900 border border-slate-800 text-amber-200 placeholder:text-slate-600 focus:outline-none focus:border-fuchsia-500 font-myanmar"
                            />
                          ) : (
                            <div className="text-[11px] text-slate-400 bg-slate-900/70 border border-slate-800/80 rounded-lg px-2.5 py-1.5 font-myanmar">
                              {isMy
                                ? 'အလိုအလျောက် ဖမ်းယူမည် — (...), [...], （...）, 「...」, ♪...♪'
                                : 'Auto-detects (...), [...], （...）, 「...」, and ♪...♪'}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* RIGHT COLUMN (5 cols): Interactive Sandbox + Live Preview + Direct Editor Actions */}
              <div className="lg:col-span-5 space-y-4 flex flex-col">
                {/* Interactive Live Sandbox Tester */}
                <div className="p-3.5 rounded-xl bg-slate-950/90 border border-indigo-500/35 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <FlaskConical className="w-3.5 h-3.5 text-indigo-400" />
                      <span className="text-xs font-bold text-indigo-200 font-myanmar">
                        {isMy ? 'Live စမ်းသပ်ခန်း (Sandbox Tester)' : 'Live Sandbox Tester'}
                      </span>
                    </div>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-200 border border-indigo-500/30">
                      {sandboxResult.matchedCount} {isMy ? 'စည်းမျဉ်း ကိုက်ညီ' : 'rules matched'}
                    </span>
                  </div>

                  <input
                    type="text"
                    value={sandboxInput}
                    onChange={(e) => setSandboxInput(e.target.value)}
                    placeholder={
                      isMy
                        ? 'စမ်းသပ်လိုသော စာကြောင်း ရိုက်ထည့်ပါ...'
                        : 'Type any sample subtitle line to test...'
                    }
                    className="w-full px-2.5 py-1.5 text-xs rounded-lg bg-slate-900 border border-slate-700 text-slate-100 focus:outline-none focus:border-indigo-400 font-myanmar"
                  />

                  {/* Simulated Cinema Subtitle Bar */}
                  <div className="rounded-xl bg-gradient-to-b from-slate-900 to-black border border-slate-800 p-3 text-center">
                    <div className="text-[9px] uppercase tracking-wider text-slate-500 mb-1.5">
                      {isMy ? 'ဗီဒီယိုပေါ် မြင်ရမည့်ပုံစံ' : 'Visual Video Preview'}
                    </div>
                    <div className="inline-block px-3 py-1.5 rounded-lg bg-black/75 border border-white/10 text-sm text-white font-myanmar leading-relaxed">
                      {renderVisualSpans(sandboxResult.htmlText, 'srt_html')}
                    </div>
                  </div>

                  {/* Raw SRT / ASS Output Snippet */}
                  <div className="grid grid-cols-1 gap-1.5 text-[10px] font-mono">
                    <div className="p-2 rounded-lg bg-slate-900/90 border border-slate-800 break-all">
                      <span className="text-fuchsia-400 font-semibold mr-1.5">SRT:</span>
                      <span className="text-emerald-300 font-myanmar">{sandboxResult.srtText}</span>
                    </div>
                    <div className="p-2 rounded-lg bg-slate-900/90 border border-slate-800 break-all">
                      <span className="text-amber-400 font-semibold mr-1.5">ASS:</span>
                      <span className="text-sky-300 font-myanmar">{sandboxResult.assText}</span>
                    </div>
                  </div>
                </div>

                {/* Live Workspace Subtitle Inspector */}
                <div className="flex-1 flex flex-col p-3.5 rounded-xl bg-slate-950/90 border border-slate-800 space-y-2.5 min-h-[240px]">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-1.5">
                      <Eye className="w-3.5 h-3.5 text-emerald-400" />
                      <span className="text-xs font-bold text-slate-100 font-myanmar">
                        {isMy
                          ? `လက်ရှိစာတန်း နမူနာ (${analysis.matchedLines}/${analysis.totalLines})`
                          : `Workspace Preview (${analysis.matchedLines}/${analysis.totalLines})`}
                      </span>
                    </div>

                    {/* 3 Preview Mode Tabs */}
                    <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-900 border border-slate-800 text-[10px]">
                      <button
                        type="button"
                        onClick={() => setPreviewTab('visual')}
                        className={`px-2 py-1 rounded-md font-semibold transition-colors cursor-pointer ${
                          previewTab === 'visual'
                            ? 'bg-emerald-600 text-white'
                            : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        Visual
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreviewTab('srt')}
                        className={`px-2 py-1 rounded-md font-semibold inline-flex items-center gap-1 transition-colors cursor-pointer ${
                          previewTab === 'srt'
                            ? 'bg-fuchsia-600 text-white'
                            : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        <Code2 className="w-2.5 h-2.5" />
                        SRT
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreviewTab('ass')}
                        className={`px-2 py-1 rounded-md font-semibold transition-colors cursor-pointer ${
                          previewTab === 'ass'
                            ? 'bg-amber-600 text-white'
                            : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        ASS
                      </button>
                    </div>
                  </div>

                  {/* Preview List */}
                  <div className="flex-1 overflow-y-auto space-y-2 max-h-[250px] pr-1">
                    {analysis.samples.length === 0 ? (
                      <div className="text-center py-8 text-xs text-slate-500 font-myanmar">
                        {isMy
                          ? 'စာတန်းထိုးများ မရှိသေးပါ — အပေါ်ရှိ Sandbox တွင် စမ်းသပ်နိုင်ပါသည်။'
                          : 'No subtitles loaded yet — test any line in the Sandbox above.'}
                      </div>
                    ) : (
                      analysis.samples.map((item) => (
                        <div
                          key={String(item.id)}
                          className={`p-2.5 rounded-lg border space-y-1.5 ${
                            item.modified
                              ? 'bg-slate-900/90 border-fuchsia-500/30'
                              : 'bg-slate-900/40 border-slate-800/80'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 text-[10px]">
                            <span className="font-mono text-slate-500">#{item.id}</span>
                            {item.modified ? (
                              <span className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-myanmar">
                                {isMy ? 'စတိုင်သက်ရောက်' : 'Styled'}
                              </span>
                            ) : (
                              <span className="text-[9px] text-slate-500 font-myanmar">
                                {isMy ? 'မူရင်းအတိုင်း' : 'Unchanged'}
                              </span>
                            )}
                          </div>

                          {previewTab === 'visual' && (
                            <div className="px-2.5 py-1.5 rounded-md bg-black/80 border border-slate-800 text-xs text-slate-100 text-center font-myanmar leading-relaxed whitespace-pre-line">
                              {renderVisualSpans(item.afterSrt, config.tagSyntax)}
                            </div>
                          )}

                          {previewTab === 'srt' && (
                            <div className="text-[11px] font-mono text-emerald-300 break-words whitespace-pre-line font-myanmar">
                              {item.afterSrt}
                            </div>
                          )}

                          {previewTab === 'ass' && (
                            <div className="text-[11px] font-mono text-amber-200 break-all font-myanmar">
                              {item.afterAss}
                            </div>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>

                {/* Direct Editor Bake / Clean Utility Box */}
                {(onApplyStylingToEditorLines || onStripTagsFromEditorLines) && (
                  <div className="p-3 rounded-xl bg-slate-950/75 border border-slate-800 space-y-2">
                    <div className="text-[11px] font-bold text-slate-300 font-myanmar">
                      {isMy ? 'Editor စာကြောင်းများသို့ တိုက်ရိုက်ထည့်သွင်း / ရှင်းလင်းရန်' : 'Editor Line Tag Tools'}
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      {onApplyStylingToEditorLines && (
                        <button
                          type="button"
                          onClick={() => {
                            onApplyStylingToEditorLines(config);
                            showTempBanner(
                              isMy
                                ? 'စတိုင် Tag များကို Editor စာကြောင်းများထဲ ထည့်သွင်းပြီးပါပြီ'
                                : 'Applied styling tags to Editor lines'
                            );
                          }}
                          disabled={!canExport}
                          className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-indigo-600/25 hover:bg-indigo-600/40 text-indigo-200 border border-indigo-500/40 text-[11px] font-semibold transition-colors disabled:opacity-45 cursor-pointer font-myanmar"
                        >
                          <Wand2 className="w-3.5 h-3.5 shrink-0" />
                          <span>{isMy ? 'Editor ထဲ ထည့်မည်' : 'Bake to Editor'}</span>
                        </button>
                      )}

                      {onStripTagsFromEditorLines && (
                        <button
                          type="button"
                          onClick={() => {
                            onStripTagsFromEditorLines();
                            showTempBanner(
                              isMy
                                ? 'Editor စာကြောင်းများမှ Tag အားလုံး ရှင်းလင်းပြီးပါပြီ'
                                : 'Stripped all formatting tags from Editor lines'
                            );
                          }}
                          disabled={!canExport}
                          className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-700 text-[11px] font-semibold transition-colors disabled:opacity-45 cursor-pointer font-myanmar"
                        >
                          <Eraser className="w-3.5 h-3.5 shrink-0 text-slate-400" />
                          <span>{isMy ? 'Tag အားလုံး ဖြုတ်မည်' : 'Strip All Tags'}</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Modal Footer — Direct Export Action Bar */}
            <div className="px-4 sm:px-5 py-3 bg-slate-950/95 border-t border-slate-800 flex flex-wrap items-center justify-between gap-2.5 shrink-0">
              <div className="text-[11px] text-slate-400 font-myanmar">
                {config.enabled && config.applyToVideoPreviewAndRender
                  ? isMy
                    ? '✅ ဗီဒီယို Preview နှင့် MP4 Render တွင် စတိုင်များ Live သက်ရောက်နေပါသည်'
                    : '✅ Styling is LIVE on Video Preview & Hardsub MP4 Renders'
                  : isMy
                  ? 'ℹ️ ဖိုင်ထုတ်ယူရာတွင်သာ စတိုင်သက်ရောက်မည် (Video Preview ပိတ်ထား)'
                  : 'ℹ️ Styling applies on export only (Video Preview sync off)'}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {onCopyCustomStyledSrt && (
                  <button
                    type="button"
                    onClick={() => void handleCopyClick()}
                    disabled={!canExport}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-700 text-xs font-semibold transition-colors disabled:opacity-45 cursor-pointer font-myanmar"
                  >
                    {copiedFeedback ? (
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>{copiedFeedback ? (isMy ? 'ကူးပြီး' : 'Copied') : isMy ? 'SRT ကူးမည်' : 'Copy SRT'}</span>
                  </button>
                )}

                {onExportCustomStyledAss && (
                  <button
                    type="button"
                    onClick={() => onExportCustomStyledAss(config)}
                    disabled={!canExport}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 text-xs font-bold transition-colors disabled:opacity-45 cursor-pointer font-myanmar"
                  >
                    <FileCode2 className="w-3.5 h-3.5 text-amber-300" />
                    <span>{isMy ? 'Pro Styled .ass ဒေါင်းမည်' : 'Export Pro .ass'}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => onExportCustomStyledSrt(config)}
                  disabled={!canExport}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-gradient-to-r from-fuchsia-600 to-indigo-600 hover:from-fuchsia-500 hover:to-indigo-500 text-white text-xs font-bold transition-all disabled:opacity-45 cursor-pointer font-myanmar shadow-md shadow-fuchsia-950/50"
                >
                  <FileDown className="w-3.5 h-3.5" />
                  <span>{isMy ? 'Styled .srt ဒေါင်းမည်' : 'Export Styled .srt'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
