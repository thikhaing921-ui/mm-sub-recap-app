import {
  GlossaryEntry,
  SrtOutputTagSyntax,
  SrtStyleFormat,
  SrtStylePresetId,
  SrtStyleRule,
  SrtStylingConfig,
  SubtitleSegment,
} from '../types/subtitle';
import {
  detectTranscriptSourceLanguage,
  filterOutDemoSegments,
  resolveSegmentLanguages,
} from './srt';
import {
  VISUAL_CAPTION_FONT_SCALE,
  findOverlappingVisualSegments,
  isVisualOcrSegment,
  resolveVisualCaptionPosition,
} from './visualCaptionLayout';

export const SRT_STYLING_STORAGE_KEY = 'subtitle_custom_srt_styling_v1';

export interface SrtStylePresetMeta {
  id: Exclude<SrtStylePresetId, 'custom'>;
  labelMy: string;
  labelEn: string;
  descMy: string;
  descEn: string;
  italicizeSecondaryLanguage: boolean;
  rules: SrtStyleRule[];
}

export const SRT_STYLE_PRESETS: SrtStylePresetMeta[] = [
  {
    id: 'cinema_drama',
    labelMy: 'ရုပ်ရှင် / ဒရာမာ',
    labelEn: 'Cinema / Drama',
    descMy: 'စိတ်ကူး/အသံ (...) Italic · ဂုဏ်ပုဒ် Bold · ယဉ်ကျေးနာမ်စား Italic',
    descEn: 'Italic thoughts/SFX, Bold titles/roles, Italic polite pronouns',
    italicizeSecondaryLanguage: true,
    rules: [
      {
        id: 'rule-thoughts-sfx',
        name: 'စိတ်ကူး / နောက်ခံအသံ (...), [...], ♪',
        enabled: true,
        matchMode: 'brackets',
        patterns: '(...), [...], 「...」, ♪...♪',
        format: 'italic',
        scope: 'whole_line',
      },
      {
        id: 'rule-titles-roles',
        name: 'ဂုဏ်ပုဒ် / ခေါင်းဆောင် (ဆရာ / ဗိုလ်ကြီး / Master)',
        enabled: true,
        matchMode: 'keywords',
        patterns:
          'ဆရာ, ဆရာမ, သခင်, သခင်လေး, ဗိုလ်ကြီး, ဥက္ကဋ္ဌ, စီနီယာ, အစ်ကိုကြီး, Master, Captain, Chief, Boss, Doctor',
        format: 'bold',
        scope: 'matched_phrase',
      },
      {
        id: 'rule-polite-pronouns',
        name: 'ယဉ်ကျေးနာမ်စား (ကျွန်တော် / ခင်ဗျား / အရှင်)',
        enabled: true,
        matchMode: 'keywords',
        patterns: 'ကျွန်တော်, ကျွန်မ, ခင်ဗျား, အရှင်, သခင်မ',
        format: 'italic',
        scope: 'matched_phrase',
      },
      {
        id: 'rule-speaker-prefix',
        name: 'ဇာတ်ကြောင်းပြော / ကြေညာ (Narrator:, Phone:)',
        enabled: true,
        matchMode: 'speaker_prefix',
        patterns: 'Narrator, System, Announcement, Radio, Phone, ဇာတ်ကြောင်းပြောသူ, ကြေညာချက်',
        format: 'italic',
        scope: 'whole_line',
      },
    ],
  },
  {
    id: 'donghua_wuxia',
    labelMy: 'Donghua / သိုင်း',
    labelEn: 'Donghua / Wuxia',
    descMy: 'ဂိုဏ်းချုပ်/ဆရာ ရွှေဝါရောင် · သိုင်းကွက် 「...」 အပြာနု Bold+Italic',
    descEn: 'Gold Bold sect masters & elders, Cyan skills/techniques, Italic thoughts',
    italicizeSecondaryLanguage: true,
    rules: [
      {
        id: 'rule-donghua-skills',
        name: 'သိုင်းကွက် / စွမ်းအင် 「...」 / [...] / (...)',
        enabled: true,
        matchMode: 'brackets',
        patterns: '(...), [...], 「...」, ♪...♪',
        format: 'color',
        colorHex: '#38bdf8',
        scope: 'matched_phrase',
      },
      {
        id: 'rule-donghua-elders',
        name: 'ဂိုဏ်းချုပ် / အကြီးအကဲ / ဆရာ (Gold Bold)',
        enabled: true,
        matchMode: 'keywords',
        patterns:
          'ဂိုဏ်းချုပ်, အကြီးအကဲ, ဆရာ, ဘိုးတော်, သခင်ကြီး, သခင်လေး, စီနီယာ, အရှင်, Sect Master, Elder, Senior, Master',
        format: 'color',
        colorHex: '#fbbf24',
        scope: 'matched_phrase',
      },
      {
        id: 'rule-donghua-battle-pronouns',
        name: 'တိုက်ပွဲ နာမ်စား (ငါ / မင်း / ဒီကောင်)',
        enabled: true,
        matchMode: 'keywords',
        patterns: 'ငါ, မင်း, ခင်ဗျား, ကျွန်တော်',
        format: 'bold',
        scope: 'matched_phrase',
      },
      {
        id: 'rule-donghua-narrator',
        name: 'System / Narrator ကြေညာချက်',
        enabled: true,
        matchMode: 'speaker_prefix',
        patterns: 'Narrator, System, ဇာတ်ကြောင်းပြောသူ, စနစ်',
        format: 'italic',
        scope: 'whole_line',
      },
    ],
  },
  {
    id: 'tiktok_shorts',
    labelMy: 'TikTok / Slang',
    labelEn: 'TikTok / Reels',
    descMy: 'လူငယ် Slang & အဓိကစကားလုံး ရွှေဝါ/ပန်းနီ Bold ဖြင့် ထင်းနေစေမည်',
    descEn: 'Punchy Gold/Rose highlights on youth slang & dramatic keywords for short-form video',
    italicizeSecondaryLanguage: false,
    rules: [
      {
        id: 'rule-tiktok-slang',
        name: 'လူငယ် Slang အထူးပြု (သားကြီး / ဘော်ဒါ / ဂေါ်တယ်)',
        enabled: true,
        matchMode: 'keywords',
        patterns:
          'သားကြီး, ဘော်ဒါ, ဂေါ်တယ်, လန်းတယ်, အထာကျ, မိုက်တယ်, စကေးကြမ်း, အပိုင်ပဲ, ဂျင်းမထည့်နဲ့, Bro, Crazy, Insane',
        format: 'color',
        colorHex: '#fbbf24',
        scope: 'matched_phrase',
      },
      {
        id: 'rule-tiktok-alert',
        name: 'သတိပေး / အံ့သြစကားလုံး (သတိထား / မဖြစ်နိုင်ဘူး)',
        enabled: true,
        matchMode: 'keywords',
        patterns: 'သတိထား, မဖြစ်နိုင်ဘူး, ရပ်လိုက်, ဘာဖြစ်လို့လဲ, Wait, Stop, Watch out, Impossible',
        format: 'color',
        colorHex: '#f87171',
        scope: 'matched_phrase',
      },
      {
        id: 'rule-tiktok-brackets',
        name: 'အသံ / မှတ်ချက် (...), [...]',
        enabled: true,
        matchMode: 'brackets',
        patterns: '(...), [...], 「...」, ♪...♪',
        format: 'italic',
        scope: 'matched_phrase',
      },
    ],
  },
  {
    id: 'clean_bilingual',
    labelMy: 'နှစ်ဘာသာ သန့်သန့်',
    labelEn: 'Clean Bilingual',
    descMy: 'မြန်မာစာ သန့်သန့် + EN/ZH စာကြောင်း Italic · ရှုပ်ထွေးမှုမရှိ',
    descEn: 'Minimal cinema look: Italic thoughts/SFX and Italic secondary language only',
    italicizeSecondaryLanguage: true,
    rules: [
      {
        id: 'rule-clean-thoughts',
        name: 'စိတ်ကူး / နောက်ခံအသံ (...), [...], ♪',
        enabled: true,
        matchMode: 'brackets',
        patterns: '(...), [...], 「...」, ♪...♪',
        format: 'italic',
        scope: 'whole_line',
      },
      {
        id: 'rule-clean-narrator',
        name: 'Narrator / Speaker Prefix',
        enabled: true,
        matchMode: 'speaker_prefix',
        patterns: 'Narrator, System, Phone, Radio, ဇာတ်ကြောင်းပြောသူ',
        format: 'italic',
        scope: 'whole_line',
      },
    ],
  },
];

export const DEFAULT_SRT_STYLE_RULES: SrtStyleRule[] = SRT_STYLE_PRESETS[0].rules;

export const DEFAULT_SRT_STYLING_CONFIG: SrtStylingConfig = {
  enabled: true,
  presetId: 'cinema_drama',
  tagSyntax: 'srt_html',
  exportLanguage: 'perfect_myanmar',
  convertInlineMarkdown: true,
  italicizeSecondaryLanguage: true,
  applyToStandardExports: false,
  applyToVideoPreviewAndRender: true,
  rules: DEFAULT_SRT_STYLE_RULES,
};

export function createConfigFromPreset(
  presetId: Exclude<SrtStylePresetId, 'custom'>,
  current: SrtStylingConfig
): SrtStylingConfig {
  const preset = SRT_STYLE_PRESETS.find((p) => p.id === presetId) ?? SRT_STYLE_PRESETS[0];
  return {
    ...current,
    enabled: true,
    presetId: preset.id,
    italicizeSecondaryLanguage: preset.italicizeSecondaryLanguage,
    rules: preset.rules.map((r) => ({ ...r })),
  };
}

export function loadSrtStylingConfig(): SrtStylingConfig {
  if (typeof localStorage === 'undefined') return DEFAULT_SRT_STYLING_CONFIG;
  try {
    const raw = localStorage.getItem(SRT_STYLING_STORAGE_KEY);
    if (!raw) return DEFAULT_SRT_STYLING_CONFIG;
    const parsed = JSON.parse(raw) as Partial<SrtStylingConfig>;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_SRT_STYLING_CONFIG;
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      presetId: parsed.presetId || 'cinema_drama',
      tagSyntax: parsed.tagSyntax === 'markdown' ? 'markdown' : 'srt_html',
      exportLanguage:
        parsed.exportLanguage === 'slang_myanmar' ||
        parsed.exportLanguage === 'bilingual' ||
        parsed.exportLanguage === 'english'
          ? parsed.exportLanguage
          : 'perfect_myanmar',
      convertInlineMarkdown:
        typeof parsed.convertInlineMarkdown === 'boolean' ? parsed.convertInlineMarkdown : true,
      italicizeSecondaryLanguage:
        typeof parsed.italicizeSecondaryLanguage === 'boolean'
          ? parsed.italicizeSecondaryLanguage
          : true,
      applyToStandardExports:
        typeof parsed.applyToStandardExports === 'boolean' ? parsed.applyToStandardExports : false,
      applyToVideoPreviewAndRender:
        typeof parsed.applyToVideoPreviewAndRender === 'boolean'
          ? parsed.applyToVideoPreviewAndRender
          : true,
      rules:
        Array.isArray(parsed.rules) && parsed.rules.length > 0
          ? parsed.rules
          : DEFAULT_SRT_STYLE_RULES,
    };
  } catch {
    return DEFAULT_SRT_STYLING_CONFIG;
  }
}

export function saveSrtStylingConfig(config: SrtStylingConfig): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(SRT_STYLING_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // ignore storage quota errors
  }
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isPureAsciiWord(token: string): boolean {
  return /^[A-Za-z0-9_'-]+$/.test(token);
}

/**
 * Wraps a text snippet in either standard SRT HTML tags (`<i>`, `<b>`, `<u>`, `<font color="...">`)
 * or Markdown-like syntax (`*...*`, `**...**`, `***...***`, `__...__`).
 */
export function wrapWithStyle(
  text: string,
  format: SrtStyleFormat,
  syntax: SrtOutputTagSyntax,
  colorHex?: string
): string {
  if (!text) return text;

  if (syntax === 'markdown') {
    switch (format) {
      case 'italic':
        return `*${text}*`;
      case 'bold':
        return `**${text}**`;
      case 'bold_italic':
        return `***${text}***`;
      case 'underline':
        return `__${text}__`;
      case 'color': {
        const safeHex = /^#[0-9a-fA-F]{3,8}$/.test((colorHex || '').trim())
          ? colorHex!.trim()
          : '#fbbf24';
        return `<font color="${safeHex}">${text}</font>`;
      }
      default:
        return text;
    }
  }

  switch (format) {
    case 'italic':
      return `<i>${text}</i>`;
    case 'bold':
      return `<b>${text}</b>`;
    case 'bold_italic':
      return `<b><i>${text}</i></b>`;
    case 'underline':
      return `<u>${text}</u>`;
    case 'color': {
      const safeHex = /^#[0-9a-fA-F]{3,8}$/.test((colorHex || '').trim())
        ? colorHex!.trim()
        : '#fbbf24';
      return `<font color="${safeHex}">${text}</font>`;
    }
    default:
      return text;
  }
}

/**
 * Strips all SRT HTML tags (`<i>`, `<b>`, `<u>`, `<font ...>`) and inline markdown markers
 * so users can cleanly revert baked styling or measure pure plain text.
 */
export function stripSrtFormattingTags(text: string): string {
  if (!text) return '';
  let out = text.replace(/<\/?(?:b|i|u|font)(?:\s+[^>]*)?>/gi, '');
  out = out.replace(/\*\*\*([^*\n]+?)\*\*\*/g, '$1');
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, '$1');
  out = out.replace(/__([^_\n]+?)__/g, '$1');
  out = out.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '$1');
  return out;
}

/**
 * Applies a transformer ONLY to plain-text segments outside existing HTML/SRT tags (`<...>`),
 * preventing tag corruption when multiple styling rules run in sequence.
 */
function transformOutsideTags(input: string, fn: (plainSegment: string) => string): string {
  const parts = input.split(/(<[^>]+>)/g);
  return parts
    .map((part) => {
      if (!part) return part;
      if (part.startsWith('<') && part.endsWith('>')) return part;
      return fn(part);
    })
    .join('');
}

/**
 * Converts markdown-like inline formatting (`***bold italic***`, `**bold**`, `*italic*`, `__underline__`)
 * already written inside subtitle text into SRT HTML tags.
 */
export function convertInlineMarkdownSyntax(text: string, syntax: SrtOutputTagSyntax): string {
  if (!text || syntax === 'markdown') return text;
  return transformOutsideTags(text, (segment) => {
    let out = segment;
    out = out.replace(/\*\*\*([^*\n]+?)\*\*\*/g, '<b><i>$1</i></b>');
    out = out.replace(/\*\*([^*\n]+?)\*\*/g, '<b>$1</b>');
    out = out.replace(/__([^_\n]+?)__/g, '<u>$1</u>');
    out = out.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '<i>$1</i>');
    out = out.replace(/(?<!\w)_([^_\n]+?)_(?!\w)/g, '<i>$1</i>');
    return out;
  });
}

function parseRuleTokens(patterns: string): string[] {
  return (patterns || '')
    .split(/[,،、\n]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

const BRACKET_REGEX =
  /(\([^()\n]+\)|\[[^[\]\n]+\]|「[^「」\n]+」|『[^『』\n]+』|♪[^♪\n]+♪|♫[^♫\n]+♫)/g;

function buildKeywordRegex(tokens: string[], caseSensitive?: boolean): RegExp | null {
  if (tokens.length === 0) return null;
  const sorted = [...tokens].sort((a, b) => b.length - a.length);
  const parts = sorted.map((tok) => {
    const escaped = escapeRegExp(tok);
    return isPureAsciiWord(tok) ? `\\b${escaped}\\b` : escaped;
  });
  return new RegExp(`(${parts.join('|')})`, caseSensitive ? 'g' : 'gi');
}

function lineMatchesSpeakerPrefix(
  plainLine: string,
  tokens: string[],
  caseSensitive?: boolean
): boolean {
  const trimmed = plainLine.trim();
  if (!trimmed) return false;
  if (tokens.length === 0) {
    return /^[^\s:：]{1,24}\s*[:：]\s+\S/.test(trimmed);
  }
  const flags = caseSensitive ? '' : 'i';
  for (const tok of tokens) {
    const re = new RegExp(`^\\s*\\[?${escapeRegExp(tok)}\\]?\\s*[:：\\-]`, flags);
    if (re.test(trimmed)) return true;
  }
  return false;
}

export interface StyledTextResult {
  text: string;
  matchedRuleIds: string[];
  wasModified: boolean;
}

/**
 * Applies all enabled custom SRT styling rules to a single text block (potentially multi-line).
 * Ordering guarantees valid nesting:
 * 1) Optional inline markdown conversion (`**bold**`, `*italic*`, `__underline__`)
 * 2) Phrase-level rules (`scope === 'matched_phrase'`) inside plain-text chunks
 * 3) Line-level rules (`scope === 'whole_line'`) wrapping each matching line cleanly
 */
export function applySrtStylingToText(
  rawText: string,
  config: SrtStylingConfig,
  options?: { isSecondaryLanguage?: boolean; forceSyntax?: SrtOutputTagSyntax }
): StyledTextResult {
  if (!rawText || !rawText.trim() || !config.enabled) {
    return { text: rawText, matchedRuleIds: [], wasModified: false };
  }

  const syntax = options?.forceSyntax ?? config.tagSyntax;
  const matchedIds = new Set<string>();
  const activeRules = (config.rules || []).filter((r) => r.enabled);
  const phraseRules = activeRules.filter((r) => r.scope === 'matched_phrase');
  const lineRules = activeRules.filter((r) => r.scope === 'whole_line');

  const lines = rawText.split('\n');
  const styledLines = lines.map((line) => {
    if (!line.trim()) return line;
    const plainOriginal = stripSrtFormattingTags(line);
    let working = line;

    // Step 1: Inline markdown conversion (if enabled)
    if (config.convertInlineMarkdown) {
      const converted = convertInlineMarkdownSyntax(working, syntax);
      if (converted !== working) {
        working = converted;
        matchedIds.add('__inline_markdown__');
      }
    }

    // Step 2: Phrase-level rules (run safely outside existing HTML tags)
    for (const rule of phraseRules) {
      if (rule.matchMode === 'brackets') {
        let hit = false;
        working = transformOutsideTags(working, (seg) =>
          seg.replace(BRACKET_REGEX, (m) => {
            hit = true;
            return wrapWithStyle(m, rule.format, syntax, rule.colorHex);
          })
        );
        if (hit) matchedIds.add(rule.id);
      } else if (rule.matchMode === 'speaker_prefix') {
        const tokens = parseRuleTokens(rule.patterns);
        const prefixRe =
          tokens.length > 0
            ? new RegExp(
                `^(\\s*\\[?(?:${tokens.map(escapeRegExp).join('|')})\\]?\\s*[:：])`,
                rule.caseSensitive ? '' : 'i'
              )
            : /^(\s*[^\s:：]{1,24}\s*[:：])/;
        if (prefixRe.test(working)) {
          working = working.replace(prefixRe, (m) => {
            matchedIds.add(rule.id);
            return wrapWithStyle(m, rule.format, syntax, rule.colorHex);
          });
        }
      } else {
        const tokens = parseRuleTokens(rule.patterns);
        const re = buildKeywordRegex(tokens, rule.caseSensitive);
        if (!re) continue;
        let hit = false;
        working = transformOutsideTags(working, (seg) =>
          seg.replace(re, (m) => {
            hit = true;
            return wrapWithStyle(m, rule.format, syntax, rule.colorHex);
          })
        );
        if (hit) matchedIds.add(rule.id);
      }
    }

    // Step 3: Whole-line rules (checked against the plain line text so earlier tags don't interfere)
    const appliedLineFormats = new Set<string>();
    for (const rule of lineRules) {
      let matched = false;
      if (rule.matchMode === 'brackets') {
        matched = BRACKET_REGEX.test(plainOriginal);
        BRACKET_REGEX.lastIndex = 0;
      } else if (rule.matchMode === 'speaker_prefix') {
        const tokens = parseRuleTokens(rule.patterns);
        matched = lineMatchesSpeakerPrefix(plainOriginal, tokens, rule.caseSensitive);
      } else {
        const tokens = parseRuleTokens(rule.patterns);
        const re = buildKeywordRegex(tokens, rule.caseSensitive);
        if (re) {
          matched = re.test(plainOriginal);
        }
      }

      if (matched) {
        matchedIds.add(rule.id);
        const formatKey = `${rule.format}:${rule.colorHex || ''}`;
        if (!appliedLineFormats.has(formatKey)) {
          working = wrapWithStyle(working, rule.format, syntax, rule.colorHex);
          appliedLineFormats.add(formatKey);
        }
      }
    }

    // Step 4: Optional Bilingual secondary language italicization
    if (
      options?.isSecondaryLanguage &&
      config.italicizeSecondaryLanguage &&
      !appliedLineFormats.has('italic:') &&
      !working.startsWith('<i>') &&
      !(syntax === 'markdown' && working.startsWith('*'))
    ) {
      working = wrapWithStyle(working, 'italic', syntax);
      matchedIds.add('__secondary_italic__');
    }

    return working;
  });

  const finalText = styledLines.join('\n');
  return {
    text: finalText,
    matchedRuleIds: Array.from(matchedIds),
    wasModified: finalText !== rawText,
  };
}

/**
 * Flat styled span used across Live Video Preview (React), Browser Canvas Hardsub Render,
 * and the Custom Styling Rule Studio Preview.
 */
export interface StyledTextSpan {
  text: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  colorHex?: string;
}

/**
 * Parses an SRT-HTML (`<b>`, `<i>`, `<u>`, `<font color="#...">`) or Markdown (`**`, `*`, `__`)
 * styled line into flat renderable spans.
 */
export function parseStyledLineToSpans(
  styledLine: string,
  syntax: SrtOutputTagSyntax = 'srt_html'
): StyledTextSpan[] {
  if (!styledLine) return [];

  const normalized =
    syntax === 'markdown'
      ? styledLine
          .replace(/\*\*\*([^*\n]+?)\*\*\*/g, '<b><i>$1</i></b>')
          .replace(/\*\*([^*\n]+?)\*\*/g, '<b>$1</b>')
          .replace(/__([^_\n]+?)__/g, '<u>$1</u>')
          .replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '<i>$1</i>')
      : styledLine;

  const tokens = normalized.split(/(<\/?(?:b|i|u|font)(?:\s+color="[^"]*")?>)/gi);
  let boldDepth = 0;
  let italicDepth = 0;
  let underlineDepth = 0;
  const colorStack: string[] = [];
  const spans: StyledTextSpan[] = [];

  for (const tok of tokens) {
    if (!tok) continue;
    const lower = tok.toLowerCase();
    if (lower === '<b>') {
      boldDepth++;
      continue;
    }
    if (lower === '</b>') {
      boldDepth = Math.max(0, boldDepth - 1);
      continue;
    }
    if (lower === '<i>') {
      italicDepth++;
      continue;
    }
    if (lower === '</i>') {
      italicDepth = Math.max(0, italicDepth - 1);
      continue;
    }
    if (lower === '<u>') {
      underlineDepth++;
      continue;
    }
    if (lower === '</u>') {
      underlineDepth = Math.max(0, underlineDepth - 1);
      continue;
    }
    if (lower.startsWith('<font')) {
      const hexMatch = tok.match(/color="([^"]+)"/i);
      colorStack.push((hexMatch?.[1] || '#fbbf24').toLowerCase());
      continue;
    }
    if (lower === '</font>') {
      colorStack.pop();
      continue;
    }

    spans.push({
      text: tok,
      bold: boldDepth > 0,
      italic: italicDepth > 0,
      underline: underlineDepth > 0,
      colorHex: colorStack[colorStack.length - 1],
    });
  }

  return spans;
}

function hexToAssInlineColor(hex: string): string {
  const clean = (hex || '#fbbf24').replace('#', '').trim();
  const full =
    clean.length === 3
      ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
      : clean.padEnd(6, 'f').slice(0, 6);
  const r = full.slice(0, 2).toUpperCase();
  const g = full.slice(2, 4).toUpperCase();
  const b = full.slice(4, 6).toUpperCase();
  return `&H${b}${g}${r}&`;
}

/**
 * Converts SRT HTML tags (`<b>`, `<i>`, `<u>`, `<font color="#RRGGBB">`) into native
 * Advanced SubStation Alpha (`.ass`) inline override tags (`{\b1}`, `{\i1}`, `{\u1}`, `{\c&HBBGGRR&}`).
 */
export function convertStyledLineToAssOverrides(
  styledLine: string,
  syntax: SrtOutputTagSyntax = 'srt_html'
): string {
  const spans = parseStyledLineToSpans(styledLine, syntax);
  if (spans.length === 0) return '';

  let out = '';
  let prevBold = false;
  let prevItalic = false;
  let prevUnderline = false;
  let prevColor: string | undefined = undefined;

  for (const span of spans) {
    const safeText = span.text.replace(/[{}]/g, '').replace(/\r?\n/g, '\\N');
    if (!safeText) continue;

    let tag = '';
    if (span.bold !== prevBold) {
      tag += span.bold ? '\\b1' : '\\b0';
      prevBold = span.bold;
    }
    if (span.italic !== prevItalic) {
      tag += span.italic ? '\\i1' : '\\i0';
      prevItalic = span.italic;
    }
    if (span.underline !== prevUnderline) {
      tag += span.underline ? '\\u1' : '\\u0';
      prevUnderline = span.underline;
    }
    if (span.colorHex !== prevColor) {
      tag += span.colorHex ? `\\c${hexToAssInlineColor(span.colorHex)}` : '\\c';
      prevColor = span.colorHex;
    }

    out += tag ? `{${tag}}${safeText}` : safeText;
  }

  // Cleanly close any dangling active style overrides at end of line
  let resetTag = '';
  if (prevBold) resetTag += '\\b0';
  if (prevItalic) resetTag += '\\i0';
  if (prevUnderline) resetTag += '\\u0';
  if (prevColor) resetTag += '\\c';
  if (resetTag) out += `{${resetTag}}`;

  return out;
}

function formatAssTimestamp(seconds: number): string {
  const safe = Math.max(0, seconds);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const cs = Math.min(99, Math.round((safe - Math.floor(safe)) * 100));
  return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(
    cs
  ).padStart(2, '0')}`;
}

/**
 * Generates a complete, player-ready Advanced SubStation Alpha (`.ass`) subtitle file
 * preserving Myanmar typography (`Noto Sans Myanmar` / `Padauk`), Bilingual top/bottom styles,
 * and all Custom SRT Styling overrides (Bold, Italic, Underline, Colors).
 */
export function buildStyledAssContent(
  segments: SubtitleSegment[],
  config: SrtStylingConfig,
  preferSlang?: boolean,
  videoDimensions?: { width: number; height: number } | null
): string {
  const cleanSegments = filterOutDemoSegments(segments);
  const episodeSourceLang = detectTranscriptSourceLanguage(cleanSegments);
  const effectiveConfig: SrtStylingConfig = { ...config, enabled: true };
  const mode = config.exportLanguage;

  const playResX =
    videoDimensions && Number.isFinite(videoDimensions.width) && videoDimensions.width > 0
      ? Math.round(videoDimensions.width)
      : 1920;
  const playResY =
    videoDimensions && Number.isFinite(videoDimensions.height) && videoDimensions.height > 0
      ? Math.round(videoDimensions.height)
      : 1080;
  const minSide = Math.min(playResX, playResY);
  const scaleFactor = minSide / 1080;
  const primaryFontSize = Math.max(22, Math.round(58 * scaleFactor));
  const secondaryFontSize = Math.max(18, Math.round(44 * scaleFactor));
  const visualFontSize = Math.max(20, Math.round(primaryFontSize * VISUAL_CAPTION_FONT_SCALE));
  const marginLR = Math.max(24, Math.round(playResX * 0.032));
  const marginVPrimary = Math.max(24, Math.round(playResY * 0.042));
  const marginVSecondary = Math.max(marginVPrimary + primaryFontSize + 10, Math.round(playResY * 0.11));
  const visualOutlinePad = Math.max(6, Math.round(12 * scaleFactor));

  const header = [
    '[Script Info]',
    '; Generated by Myanmar AI Subtitle Studio — Custom Styled ASS Export',
    'ScriptType: v4.00+',
    `PlayResX: ${playResX}`,
    `PlayResY: ${playResY}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,Noto Sans Myanmar,${primaryFontSize},&H00FFFFFF,&H0000FFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,1.5,2,${marginLR},${marginLR},${marginVPrimary},1`,
    `Style: Secondary,Plus Jakarta Sans,${secondaryFontSize},&H00F1F5F9,&H0000FFFF,&H00000000,&H80000000,0,-1,0,0,100,100,0,0,1,2.5,1,2,${marginLR},${marginLR},${marginVSecondary},1`,
    `Style: VisualCaption,Noto Sans Myanmar,${visualFontSize},&H00C3F9FE,&H0000FFFF,&H291E120C,&H291E120C,0,0,0,0,100,100,0,0,3,${visualOutlinePad},0,5,${marginLR},${marginLR},30,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const allVisualSegments = cleanSegments.filter((seg) => isVisualOcrSegment(seg));
  const events: string[] = [];

  for (const seg of cleanSegments) {
    const start = formatAssTimestamp(seg.startTime);
    const end = formatAssTimestamp(Math.max(seg.startTime + 0.15, seg.endTime));
    const { secondary, myanmar, perfectMyanmar, slangMyanmar } = resolveSegmentLanguages(
      seg,
      preferSlang,
      episodeSourceLang
    );

    // Track 2: On-screen Visual OCR floating spatial caption on Layer 1
    if (isVisualOcrSegment(seg)) {
      const overlappingVisuals = findOverlappingVisualSegments(allVisualSegments, seg);
      const pos = resolveVisualCaptionPosition(seg, overlappingVisuals);
      const posX = Math.round((pos.xPct / 100) * playResX);
      const posY = Math.round((pos.yPct / 100) * playResY);

      let visualRaw = '';
      if (mode === 'bilingual' && secondary && myanmar) {
        visualRaw = `${secondary}\n${myanmar}`;
      } else if (mode === 'perfect_myanmar') {
        visualRaw = perfectMyanmar || myanmar || secondary || seg.originalText;
      } else if (mode === 'slang_myanmar') {
        visualRaw = slangMyanmar || myanmar || secondary || seg.originalText;
      } else if (mode === 'english') {
        visualRaw = secondary || myanmar || seg.originalText;
      } else {
        visualRaw = myanmar || secondary || seg.originalText;
      }

      if (!visualRaw.trim()) continue;
      const styledVisual = applySrtStylingToText(visualRaw, effectiveConfig, {
        isSecondaryLanguage: mode === 'english',
        forceSyntax: 'srt_html',
      }).text;
      const assVisual = styledVisual
        .split('\n')
        .map((l) => convertStyledLineToAssOverrides(l, 'srt_html'))
        .join('\\N');

      if (assVisual) {
        events.push(
          `Dialogue: 1,${start},${end},VisualCaption,,0,0,0,,{\\an5\\pos(${posX},${posY})}${assVisual}`
        );
      }
      continue;
    }

    // Track 1: Spoken audio dialogue on Layer 0 (bottom subtitle zone)
    if (mode === 'bilingual' && secondary && myanmar) {
      const styledSec = applySrtStylingToText(secondary, effectiveConfig, {
        isSecondaryLanguage: true,
        forceSyntax: 'srt_html',
      }).text;
      const styledMy = applySrtStylingToText(myanmar, effectiveConfig, {
        forceSyntax: 'srt_html',
      }).text;

      const assSec = styledSec
        .split('\n')
        .map((l) => convertStyledLineToAssOverrides(l, 'srt_html'))
        .join('\\N');
      const assMy = styledMy
        .split('\n')
        .map((l) => convertStyledLineToAssOverrides(l, 'srt_html'))
        .join('\\N');

      if (assSec) {
        events.push(`Dialogue: 0,${start},${end},Secondary,,0,0,0,,${assSec}`);
      }
      if (assMy) {
        events.push(`Dialogue: 0,${start},${end},Default,,0,0,0,,${assMy}`);
      }
      continue;
    }

    let raw = '';
    if (mode === 'perfect_myanmar') {
      raw = perfectMyanmar || myanmar || secondary;
    } else if (mode === 'slang_myanmar') {
      raw = slangMyanmar || myanmar || secondary;
    } else if (mode === 'english') {
      raw = secondary || myanmar;
    } else {
      raw = myanmar || secondary;
    }

    if (!raw.trim()) continue;
    const styled = applySrtStylingToText(raw, effectiveConfig, {
      isSecondaryLanguage: mode === 'english',
      forceSyntax: 'srt_html',
    }).text;
    const assText = styled
      .split('\n')
      .map((l) => convertStyledLineToAssOverrides(l, 'srt_html'))
      .join('\\N');
    if (assText) {
      events.push(`Dialogue: 0,${start},${end},Default,,0,0,0,,${assText}`);
    }
  }

  return [...header, ...events, ''].join('\r\n');
}

export function downloadAssFile(content: string, filename: string): void {
  const blob = new Blob(['\uFEFF' + content], {
    type: 'text/plain;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename.endsWith('.ass') ? filename : `${filename}.ass`;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

export interface StylingMatchAnalysis {
  totalLines: number;
  matchedLines: number;
  perRuleCounts: Record<string, number>;
  samples: Array<{
    id: number | string;
    before: string;
    afterSrt: string;
    afterAss: string;
    matchedRuleIds: string[];
    modified: boolean;
  }>;
}

/**
 * Analyzes all loaded segments against the active styling configuration to provide
 * exact per-rule hit counts and live Before -> After (Visual / SRT / ASS) samples.
 */
export function analyzeSrtStylingMatches(
  segments: SubtitleSegment[],
  config: SrtStylingConfig,
  maxSamples = 12
): StylingMatchAnalysis {
  const cleanSegments = filterOutDemoSegments(segments);
  const episodeSourceLang = detectTranscriptSourceLanguage(cleanSegments);
  const effectiveConfig: SrtStylingConfig = { ...config, enabled: true };
  const perRuleCounts: Record<string, number> = {};
  let matchedLines = 0;

  const matchedSamples: StylingMatchAnalysis['samples'] = [];
  const allSamples: StylingMatchAnalysis['samples'] = [];

  for (const seg of cleanSegments) {
    const resolved = resolveSegmentLanguages(
      seg,
      config.exportLanguage === 'slang_myanmar',
      episodeSourceLang
    );

    let before = '';
    let afterSrt = '';
    let afterAss = '';
    let modified = false;
    const ruleIds = new Set<string>();

    if (config.exportLanguage === 'bilingual' && resolved.secondary && resolved.myanmar) {
      before = `${resolved.secondary}\n${resolved.myanmar}`;
      const secSrt = applySrtStylingToText(resolved.secondary, effectiveConfig, {
        isSecondaryLanguage: true,
      });
      const mySrt = applySrtStylingToText(resolved.myanmar, effectiveConfig);
      afterSrt = `${secSrt.text}\n${mySrt.text}`;

      const secHtml = applySrtStylingToText(resolved.secondary, effectiveConfig, {
        isSecondaryLanguage: true,
        forceSyntax: 'srt_html',
      }).text;
      const myHtml = applySrtStylingToText(resolved.myanmar, effectiveConfig, {
        forceSyntax: 'srt_html',
      }).text;
      afterAss = `${convertStyledLineToAssOverrides(secHtml, 'srt_html')}\\N${convertStyledLineToAssOverrides(myHtml, 'srt_html')}`;

      modified = secSrt.wasModified || mySrt.wasModified;
      secSrt.matchedRuleIds.forEach((id) => ruleIds.add(id));
      mySrt.matchedRuleIds.forEach((id) => ruleIds.add(id));
    } else {
      const raw =
        config.exportLanguage === 'english'
          ? resolved.secondary || resolved.myanmar
          : config.exportLanguage === 'slang_myanmar'
          ? resolved.slangMyanmar || resolved.myanmar || resolved.secondary
          : resolved.perfectMyanmar || resolved.myanmar || resolved.secondary;

      before = raw;
      const srtRes = applySrtStylingToText(raw, effectiveConfig, {
        isSecondaryLanguage: config.exportLanguage === 'english',
      });
      const htmlRes = applySrtStylingToText(raw, effectiveConfig, {
        isSecondaryLanguage: config.exportLanguage === 'english',
        forceSyntax: 'srt_html',
      });
      afterSrt = srtRes.text;
      afterAss = htmlRes.text
        .split('\n')
        .map((l) => convertStyledLineToAssOverrides(l, 'srt_html'))
        .join('\\N');
      modified = srtRes.wasModified;
      srtRes.matchedRuleIds.forEach((id) => ruleIds.add(id));
    }

    ruleIds.forEach((id) => {
      perRuleCounts[id] = (perRuleCounts[id] || 0) + 1;
    });

    const sampleItem = {
      id: seg.id,
      before,
      afterSrt,
      afterAss,
      matchedRuleIds: Array.from(ruleIds),
      modified,
    };

    if (modified) {
      matchedLines++;
      if (matchedSamples.length < maxSamples) {
        matchedSamples.push(sampleItem);
      }
    }
    if (allSamples.length < maxSamples) {
      allSamples.push(sampleItem);
    }
  }

  return {
    totalLines: cleanSegments.length,
    matchedLines,
    perRuleCounts,
    samples: matchedSamples.length > 0 ? matchedSamples : allSamples,
  };
}

/**
 * Generates speaker-role & character styling rules directly from the user's active Series Glossary.
 */
export function buildRulesFromGlossary(entries: GlossaryEntry[]): SrtStyleRule[] {
  const valid = entries.filter((e) => e.myanmarTranslation.trim() || e.originalTerm.trim());
  if (valid.length === 0) return [];

  const elderOrAuthorityTerms: string[] = [];
  const mainCharacterTerms: string[] = [];

  for (const entry of valid) {
    const note = (entry.pronounNote || '').toLowerCase();
    const myTerm = entry.myanmarTranslation.trim();
    const origTerm = entry.originalTerm.trim();
    const terms = [myTerm, origTerm].filter(Boolean);

    if (
      note.includes('elder') ||
      note.includes('master') ||
      note.includes('sect') ||
      note.includes('ဆရာ') ||
      note.includes('ဂိုဏ်းချုပ်') ||
      note.includes('သခင်') ||
      note.includes('အကြီးအကဲ')
    ) {
      elderOrAuthorityTerms.push(...terms);
    } else {
      mainCharacterTerms.push(...terms);
    }
  }

  const generated: SrtStyleRule[] = [];
  const unique = (arr: string[]) => Array.from(new Set(arr)).slice(0, 24);

  if (elderOrAuthorityTerms.length > 0) {
    generated.push({
      id: `rule-glossary-elders-${Date.now()}`,
      name: 'Glossary: ဆရာ / အကြီးအကဲ (Gold Bold)',
      enabled: true,
      matchMode: 'keywords',
      patterns: unique(elderOrAuthorityTerms).join(', '),
      format: 'color',
      colorHex: '#fbbf24',
      scope: 'matched_phrase',
    });
  }

  if (mainCharacterTerms.length > 0) {
    generated.push({
      id: `rule-glossary-chars-${Date.now() + 1}`,
      name: 'Glossary: ဇာတ်ကောင်အမည်များ (Bold)',
      enabled: true,
      matchMode: 'keywords',
      patterns: unique(mainCharacterTerms).join(', '),
      format: 'bold',
      scope: 'matched_phrase',
    });
  }

  return generated;
}

export function exportStylingRulesJson(config: SrtStylingConfig): void {
  const payload = {
    type: 'myanmar_subtitle_studio_srt_styling_v1',
    exportedAt: new Date().toISOString(),
    config,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: 'application/json;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `subtitle-styling-rules-${config.presetId || 'custom'}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function parseImportedStylingRulesJson(rawJson: string): SrtStylingConfig | null {
  try {
    const parsed = JSON.parse(rawJson) as {
      config?: Partial<SrtStylingConfig>;
      rules?: SrtStyleRule[];
    };
    const cfg = parsed.config ?? (parsed as Partial<SrtStylingConfig>);
    if (!cfg || !Array.isArray(cfg.rules) || cfg.rules.length === 0) return null;
    const validRules = cfg.rules.filter(
      (r): r is SrtStyleRule =>
        Boolean(r && typeof r.id === 'string' && typeof r.name === 'string' && typeof r.format === 'string')
    );
    if (validRules.length === 0) return null;
    return {
      ...DEFAULT_SRT_STYLING_CONFIG,
      ...cfg,
      presetId: 'custom',
      rules: validRules,
    };
  } catch {
    return null;
  }
}

export const SRT_STYLE_COLOR_SWATCHES = [
  { hex: '#fbbf24', label: 'Amber', bgClass: 'bg-amber-400', textClass: 'text-amber-300' },
  { hex: '#38bdf8', label: 'Sky', bgClass: 'bg-sky-400', textClass: 'text-sky-300' },
  { hex: '#34d399', label: 'Emerald', bgClass: 'bg-emerald-400', textClass: 'text-emerald-300' },
  { hex: '#f472b6', label: 'Pink', bgClass: 'bg-pink-400', textClass: 'text-pink-300' },
  { hex: '#f87171', label: 'Rose', bgClass: 'bg-rose-400', textClass: 'text-rose-300' },
  { hex: '#ffffff', label: 'White', bgClass: 'bg-white', textClass: 'text-white' },
] as const;

export const COLOR_HEX_TO_TEXT_CLASS: Record<string, string> = {
  '#fbbf24': 'text-amber-300',
  '#38bdf8': 'text-sky-300',
  '#34d399': 'text-emerald-300',
  '#f472b6': 'text-pink-300',
  '#f87171': 'text-rose-300',
  '#ffffff': 'text-white',
};
