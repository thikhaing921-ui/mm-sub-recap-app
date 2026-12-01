import { SrtStylingConfig, SubtitleSegment } from '../types/subtitle';
import { applySrtStylingToText } from './srtStyling';

/**
 * Formats seconds (e.g. 65.432) into standard SRT timestamp format: 00:01:05,432
 */
export function formatSrtTimestamp(seconds: number): string {
  const safeSeconds = Math.max(0, seconds);
  const totalMs = Math.round(safeSeconds * 1000);

  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hours = Math.floor(totalMin / 60);

  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad3 = (n: number) => String(n).padStart(3, '0');

  return `${pad2(hours)}:${pad2(min)}:${pad2(sec)},${pad3(ms)}`;
}

/**
 * Formats a segment's start and end time into an SRT range string:
 * "00:00:01,200 --> 00:00:04,500"
 */
export function formatTimestampRange(startTime: number, endTime: number): string {
  return `${formatSrtTimestamp(startTime)} --> ${formatSrtTimestamp(endTime)}`;
}

const DEMO_ORIGINAL_SNIPPETS = [
  "wait up! why didn't you tell me you were leaving tonight?",
  "i didn't want to get you involved in this mess, little brother.",
  "if the captain finds out the signal came from sector seven, we're both done for.",
  "trust me this one last time. i'll be back before sunrise.",
  "take this encrypted drive and don't hand it to anyone else.",
];

const DEMO_BURMESE_SNIPPETS = [
  'ဒီည ထွက်သွားမယ်ဆိုတာ',
  'ဒီည ဒိုးတော့မယ်ဆိုတာ',
  'ညီလေးကို ဆွဲမထည့်ချင်လို့ပါ',
  'ညီလေးကို ကြားထဲက ချောက်မကျစေချင်လို့ပါ',
  'အချက်ပြမှုက နယ်မြေ (၇) က',
  'နေမထွက်ခင် အရောက်ပြန်လာခဲ့မယ်',
  'မိုးမလင်းခင် အထာကျကျ ပြန်ရောက်လာစေရမယ်',
  'ဒီလျှို့ဝှက်ဒရိုက်ဗ်ကို',
];

/**
 * Checks whether an individual subtitle segment matches any of the legacy hardcoded demo lines.
 */
export function isDemoSegment(seg: SubtitleSegment | null | undefined): boolean {
  if (!seg) return false;
  const orig = (seg.originalText || '').trim().toLowerCase();
  const burm = (seg.burmeseText || '').trim();

  if (orig && DEMO_ORIGINAL_SNIPPETS.some((snippet) => orig.includes(snippet))) {
    return true;
  }
  if (burm && DEMO_BURMESE_SNIPPETS.some((snippet) => burm.includes(snippet))) {
    return true;
  }
  return false;
}

/**
 * Strictly strips any legacy hardcoded demo/sample segments from a segment list
 * and re-indexes the remaining genuine user segments sequentially.
 */
export function filterOutDemoSegments(segments: SubtitleSegment[]): SubtitleSegment[] {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const filtered = segments.filter((seg) => !isDemoSegment(seg));
  if (filtered.length === segments.length) return segments;
  return filtered.map((seg, index) => ({
    ...seg,
    id: index + 1,
  }));
}

/**
 * Detects whether a segment list contains any legacy demo/sample data.
 */
export function isSampleSubtitles(segments: SubtitleSegment[]): boolean {
  if (!Array.isArray(segments) || segments.length === 0) return false;
  return segments.some((seg) => isDemoSegment(seg));
}

/**
 * Detects whether a string contains Myanmar (Burmese) Unicode characters.
 */
export function hasMyanmarScript(text: string): boolean {
  if (!text) return false;
  return /[\u1000-\u109F\uAA60-\uAA7F\uA9E0-\uA9FF]/.test(text);
}

/**
 * Detects whether a string contains Chinese (CJK) characters.
 */
export function hasChineseScript(text: string): boolean {
  if (!text) return false;
  return /[\u2E80-\u9FFF\uF900-\uFAFF]/.test(text);
}

/**
 * Detects whether a string contains Chinese (CJK), Japanese, Korean, Thai, or Cyrillic characters.
 */
export function hasCjkOrNonEnglishScript(text: string): boolean {
  if (!text) return false;
  return /[\u2E80-\u9FFF\uAC00-\uD7AF\u3040-\u30FF\uF900-\uFAFF\u0E00-\u0E7F\u0400-\u04FF]/.test(
    text
  );
}

/**
 * Checks whether a string is clean English/Latin text (contains Latin letters and no Myanmar or CJK script).
 */
export function isCleanEnglishText(text: string): boolean {
  if (!text || !text.trim()) return false;
  return /[A-Za-z]/.test(text) && !hasMyanmarScript(text) && !hasCjkOrNonEnglishScript(text);
}

export type SourceLanguageType = 'zh' | 'en';

/**
 * Detects whether a single segment's original text is Chinese/non-English ('zh') or English ('en').
 */
export function detectSingleTextSourceLanguage(
  originalText: string,
  fallback: SourceLanguageType = 'zh'
): SourceLanguageType {
  const trimmed = (originalText || '').trim();
  if (!trimmed) return fallback;
  if (hasCjkOrNonEnglishScript(trimmed)) return 'zh';
  if (isCleanEnglishText(trimmed)) return 'en';
  return fallback;
}

/**
 * Detects the primary source language across the entire episode/transcript:
 * - 'zh': Chinese / Donghua / non-English source => Output 2 languages: Myanmar + English (NO Chinese)
 * - 'en': English-speaking movie / series => Output 2 languages: Myanmar + Chinese (NO English)
 */
export function detectTranscriptSourceLanguage(
  segments: SubtitleSegment[]
): SourceLanguageType {
  if (!Array.isArray(segments) || segments.length === 0) return 'zh';
  let cjkCount = 0;
  let englishCount = 0;

  for (const seg of segments) {
    const orig = (seg.originalText || '').trim();
    if (!orig) continue;
    if (hasCjkOrNonEnglishScript(orig)) {
      cjkCount++;
    } else if (isCleanEnglishText(orig)) {
      englishCount++;
    }
  }

  // If at least 15% of dialogue lines contain CJK characters, treat the episode as Chinese/CJK source
  if (cjkCount > 0 && cjkCount >= englishCount * 0.15) {
    return 'zh';
  }
  if (englishCount > cjkCount) {
    return 'en';
  }
  return 'zh';
}

/**
 * Resolves a SubtitleSegment into the 2 target output languages (excluding the original language):
 * - Myanmar (`myanmar`, `perfectMyanmar`, `slangMyanmar`) is ALWAYS included.
 * - When source is Chinese ('zh'): Chinese is excluded, and the 2nd language (`secondary`) is English (`english`).
 * - When source is English ('en'): English is excluded, and the 2nd language (`secondary`) is Chinese (`chinese`).
 */
export function resolveSegmentLanguages(
  seg: SubtitleSegment,
  preferSlang?: boolean,
  episodeSourceLang?: SourceLanguageType
): {
  sourceLang: SourceLanguageType;
  original: string;
  english: string;
  chinese: string;
  secondary: string;
  myanmar: string;
  perfectMyanmar: string;
  slangMyanmar: string;
} {
  const original = (seg.originalText || '').trim();
  const sourceLang = episodeSourceLang ?? detectSingleTextSourceLanguage(original, 'zh');

  const explicitEnglish = (seg.englishText || '').trim();
  const explicitChinese = (seg.chineseText || '').trim();
  const rawBurmese = (seg.burmeseText || '').trim();
  const explicitPerfect = (seg.perfectBurmeseText || '').trim();
  const explicitSlang = (seg.slangBurmeseText || '').trim();

  let extractedEnglishFromBurmese = '';
  let extractedChineseFromBurmese = '';
  let extractedMyanmar = '';

  if (rawBurmese) {
    const lines = rawBurmese
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    const engLines: string[] = [];
    const zhLines: string[] = [];
    const myLines: string[] = [];

    for (const line of lines) {
      if (hasMyanmarScript(line)) {
        myLines.push(line);
      } else if (hasChineseScript(line)) {
        zhLines.push(line);
      } else if (isCleanEnglishText(line)) {
        engLines.push(line);
      } else if (!hasCjkOrNonEnglishScript(line)) {
        myLines.push(line);
      }
    }

    if (myLines.length > 0) {
      extractedMyanmar = myLines.join('\n');
      if (engLines.length > 0) extractedEnglishFromBurmese = engLines.join(' ');
      if (zhLines.length > 0) extractedChineseFromBurmese = zhLines.join(' ');
    } else if (engLines.length > 0 && myLines.length === 0) {
      extractedEnglishFromBurmese = engLines.join('\n');
      extractedMyanmar = '';
    } else if (zhLines.length > 0 && myLines.length === 0) {
      extractedChineseFromBurmese = zhLines.join('\n');
      extractedMyanmar = '';
    } else {
      extractedMyanmar = rawBurmese;
    }
  }

  // Strictly exclude the original language:
  // 1) If source is Chinese ('zh'), only populate `english` (NEVER copy English originalText when source is 'en').
  let english = '';
  if (sourceLang === 'zh') {
    if (
      explicitEnglish &&
      !hasCjkOrNonEnglishScript(explicitEnglish) &&
      !hasMyanmarScript(explicitEnglish)
    ) {
      english = explicitEnglish;
    } else if (extractedEnglishFromBurmese) {
      english = extractedEnglishFromBurmese;
    }
  }

  // 2) If source is English ('en'), only populate `chinese` (NEVER copy Chinese originalText when source is 'zh').
  let chinese = '';
  if (sourceLang === 'en') {
    if (explicitChinese && hasChineseScript(explicitChinese) && !hasMyanmarScript(explicitChinese)) {
      chinese = explicitChinese;
    } else if (
      explicitEnglish &&
      hasChineseScript(explicitEnglish) &&
      !hasMyanmarScript(explicitEnglish)
    ) {
      // In case Chinese translation was stored in englishText field
      chinese = explicitEnglish;
    } else if (extractedChineseFromBurmese) {
      chinese = extractedChineseFromBurmese;
    }
  }

  const secondary = sourceLang === 'en' ? chinese : english;

  const perfectMyanmar = explicitPerfect || extractedMyanmar;
  const slangMyanmar = explicitSlang;

  let myanmar = extractedMyanmar || perfectMyanmar || slangMyanmar;
  if (preferSlang === true && slangMyanmar) {
    myanmar = slangMyanmar;
  } else if (preferSlang === false && perfectMyanmar) {
    myanmar = perfectMyanmar;
  }

  return {
    sourceLang,
    original,
    english,
    chinese,
    secondary,
    myanmar,
    perfectMyanmar,
    slangMyanmar,
  };
}

/**
 * Returns true if the segment has source/translated content but is missing its non-original secondary translation:
 * - For Chinese source ('zh'): needs English translation
 * - For English source ('en'): needs Chinese (中文) translation
 */
export function segmentNeedsSecondaryTranslation(
  seg: SubtitleSegment,
  episodeSourceLang?: SourceLanguageType
): boolean {
  if (!seg) return false;
  const hasContent = Boolean((seg.originalText || '').trim() || (seg.burmeseText || '').trim());
  if (!hasContent) return false;
  const { secondary } = resolveSegmentLanguages(seg, undefined, episodeSourceLang);
  return !secondary;
}

/**
 * True when the segment has non-empty Myanmar script in any dedicated translation field.
 */
export function hasMyanmarExportText(seg: SubtitleSegment): boolean {
  const candidates = [seg.perfectBurmeseText, seg.burmeseText, seg.slangBurmeseText]
    .map((t) => (t || '').trim())
    .filter(Boolean);
  return candidates.some((t) => hasMyanmarScript(t));
}

export function resolveExportMyanmarText(
  seg: SubtitleSegment,
  mode:
    | 'burmese'
    | 'perfect_myanmar'
    | 'slang_myanmar'
    | 'english'
    | 'bilingual',
  preferSlang?: boolean,
  episodeSourceLang?: SourceLanguageType
): string {
  const { myanmar, perfectMyanmar, slangMyanmar } = resolveSegmentLanguages(
    seg,
    preferSlang,
    episodeSourceLang
  );
  if (mode === 'perfect_myanmar') {
    return (perfectMyanmar || myanmar || '').trim();
  }
  if (mode === 'slang_myanmar') {
    return (slangMyanmar || myanmar || '').trim();
  }
  if (mode === 'burmese') {
    return (myanmar || '').trim();
  }
  return (myanmar || perfectMyanmar || slangMyanmar || '').trim();
}

export function filterSegmentsForMyanmarExport(
  segments: SubtitleSegment[],
  mode:
    | 'burmese'
    | 'perfect_myanmar'
    | 'slang_myanmar'
    | 'english'
    | 'bilingual' = 'perfect_myanmar',
  preferSlang?: boolean,
  episodeSourceLang?: SourceLanguageType
): SubtitleSegment[] {
  if (mode === 'english') return segments;
  const lang = episodeSourceLang ?? detectTranscriptSourceLanguage(segments);
  return segments.filter((seg) => {
    if (mode === 'bilingual') {
      const { secondary } = resolveSegmentLanguages(seg, preferSlang, lang);
      const my = resolveExportMyanmarText(seg, 'burmese', preferSlang, lang);
      return Boolean(secondary?.trim() || my);
    }
    return Boolean(resolveExportMyanmarText(seg, mode, preferSlang, lang));
  });
}

/**
 * Returns true if the segment has source/translated content but does not have a dedicated Myanmar Slang translation yet.
 */
export function segmentNeedsSlangTranslation(seg: SubtitleSegment): boolean {
  if (!seg) return false;
  const hasContent = Boolean((seg.originalText || '').trim() || (seg.burmeseText || '').trim());
  if (!hasContent) return false;
  return !(seg.slangBurmeseText || '').trim();
}

const STRAY_HTML_FORMAT_TAG_RE = /<\/?(?:i|b|u|font)(?:\s+[^>]*)?>/gi;

/**
 * Strips stray inline HTML formatting tags (`<i>`, `<b>`, `<u>`, `<font ...>`)
 * from subtitle text while preserving intentional line breaks.
 */
export function stripStrayHtmlTags(text: string): string {
  if (!text) return text;
  return text
    .replace(STRAY_HTML_FORMAT_TAG_RE, '')
    .replace(/[^\S\r\n]{2,}/g, ' ')
    .replace(/[^\S\r\n]*\r?\n[^\S\r\n]*/g, '\n')
    .trim();
}

/**
 * Generates standard SRT file content from subtitle segments using the 2-language rule (original language excluded):
 * - Myanmar is always available ('burmese', 'perfect_myanmar', 'slang_myanmar')
 * - Secondary ('english') outputs English for Chinese dramas, or Chinese (中文) for English dramas
 * - Bilingual ('bilingual') outputs Secondary + Myanmar (MY+EN for Chinese dramas, MY+ZH for English dramas)
 */
export function buildSrtContent(
  segments: SubtitleSegment[],
  mode:
    | 'burmese'
    | 'perfect_myanmar'
    | 'slang_myanmar'
    | 'english'
    | 'bilingual' = 'burmese',
  preferSlang?: boolean,
  stylingConfig?: SrtStylingConfig
): string {
  const cleanSegments = filterOutDemoSegments(segments);
  const episodeSourceLang = detectTranscriptSourceLanguage(cleanSegments);
  const useStyling = Boolean(stylingConfig && stylingConfig.enabled);

  const blocks: string[] = [];
  let cueIndex = 0;
  for (const seg of cleanSegments) {
    const timeRange = formatTimestampRange(seg.startTime, seg.endTime);
    const { secondary } = resolveSegmentLanguages(seg, preferSlang, episodeSourceLang);
    const cleanExportMyanmar = stripStrayHtmlTags(
      resolveExportMyanmarText(
        seg,
        mode === 'bilingual' ? 'burmese' : mode,
        preferSlang,
        episodeSourceLang
      )
    );
    const cleanSecondary = stripStrayHtmlTags(secondary || '');

    let text = '';
    if (mode === 'perfect_myanmar' || mode === 'slang_myanmar' || mode === 'burmese') {
      if (!hasMyanmarExportText(seg) || !cleanExportMyanmar) continue;
      text = useStyling
        ? applySrtStylingToText(cleanExportMyanmar, stylingConfig!).text
        : cleanExportMyanmar;
    } else if (mode === 'english') {
      const raw = cleanSecondary || cleanExportMyanmar;
      if (!raw?.trim()) continue;
      text = useStyling ? applySrtStylingToText(raw, stylingConfig!).text : raw;
    } else {
      const myanmar = cleanExportMyanmar;
      const sec = cleanSecondary;
      const hasMy = hasMyanmarExportText(seg);
      if (!sec && !hasMy) continue;
      if (sec && hasMy && myanmar) {
        const styledSec = useStyling
          ? applySrtStylingToText(sec, stylingConfig!, { isSecondaryLanguage: true }).text
          : sec;
        const styledMy = useStyling
          ? applySrtStylingToText(myanmar, stylingConfig!).text
          : myanmar;
        text = `${styledSec}\n${styledMy}`;
      } else if (hasMy && myanmar) {
        text = useStyling ? applySrtStylingToText(myanmar, stylingConfig!).text : myanmar;
      } else if (sec) {
        text = useStyling
          ? applySrtStylingToText(sec, stylingConfig!, { isSecondaryLanguage: true }).text
          : sec;
      } else {
        continue;
      }
    }

    if (!text.trim()) continue;
    cueIndex += 1;
    blocks.push(`${cueIndex}\r\n${timeRange}\r\n${text}\r\n`);
  }
  return blocks.join('\r\n');
}

/**
 * Triggers a browser download of an SRT file with an explicit UTF-8 BOM (\uFEFF)
 * so Burmese Unicode characters render properly across VLC, MPC-HC, PotPlayer, and mobile players.
 */
export function downloadSrtFile(content: string, filename: string): void {
  const blob = new Blob(['\uFEFF' + content], {
    type: 'text/plain;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename.endsWith('.srt') ? filename : `${filename}.srt`;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

/**
 * Parses an SRT timestamp string "00:01:23,450" into seconds (83.45)
 */
export function parseSrtTimestamp(raw: string): number {
  const cleaned = raw.trim().replace('.', ',');
  const match = cleaned.match(/^(\d{1,2}):(\d{2}):(\d{2}),(\d{1,3})$/);
  if (!match) return 0;
  const hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const seconds = parseInt(match[3], 10);
  const ms = parseInt(match[4].padEnd(3, '0'), 10);
  return hours * 3600 + minutes * 60 + seconds + ms / 1000;
}

/**
 * Parses a raw .srt file string into SubtitleSegment[] so users can also import existing SRTs
 * directly into Stage 3 (Gemini Localization) or Stage 4 (Interactive Editor).
 */
export function parseSrtString(srtText: string): SubtitleSegment[] {
  const normalized = srtText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n\s*\n/);
  const result: SubtitleSegment[] = [];

  for (const block of blocks) {
    const lines = block.trim().split('\n');
    if (lines.length < 2) continue;

    // Find timestamp line
    let timeLineIdx = 0;
    if (lines[0].includes('-->')) {
      timeLineIdx = 0;
    } else if (lines[1] && lines[1].includes('-->')) {
      timeLineIdx = 1;
    } else {
      continue;
    }

    const timeParts = lines[timeLineIdx].split('-->');
    if (timeParts.length !== 2) continue;

    const startTime = parseSrtTimestamp(timeParts[0]);
    const endTime = parseSrtTimestamp(timeParts[1]);
    const rawContentLines = lines
      .slice(timeLineIdx + 1)
      .map((l) => l.trim())
      .filter(Boolean);
    const textLines = rawContentLines.join('\n').trim();

    if (textLines) {
      const myLines = rawContentLines.filter((l) => hasMyanmarScript(l));
      const nonMyLines = rawContentLines.filter((l) => !hasMyanmarScript(l));

      let originalText = textLines;
      let burmeseText = '';
      let englishText: string | undefined = undefined;

      if (myLines.length > 0 && nonMyLines.length > 0) {
        originalText = nonMyLines.join('\n');
        burmeseText = myLines.join('\n');
        if (isCleanEnglishText(originalText)) {
          englishText = originalText;
        }
      } else if (myLines.length > 0 && nonMyLines.length === 0) {
        originalText = textLines;
        burmeseText = textLines;
      } else if (isCleanEnglishText(textLines)) {
        englishText = textLines;
      }

      result.push({
        id: result.length + 1,
        startTime,
        endTime,
        originalText,
        burmeseText,
        englishText,
      });
    }
  }

  return filterOutDemoSegments(result);
}

/**
 * Splits a string into Myanmar-safe grapheme clusters using Intl.Segmenter when available.
 */
export function splitMyanmarGraphemes(text: string): string[] {
  const IntlWithSegmenter = Intl as unknown as {
    Segmenter?: new (
      locale: string,
      options: { granularity: 'grapheme' }
    ) => { segment: (input: string) => Iterable<{ segment: string }> };
  };
  if (typeof IntlWithSegmenter.Segmenter === 'function') {
    const segmenter = new IntlWithSegmenter.Segmenter('my', { granularity: 'grapheme' });
    return Array.from(segmenter.segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

/**
 * Splits a long text into balanced chunks where each chunk is around or under `maxChars`,
 * breaking at natural Burmese/English/Chinese clause boundaries (`။`, `၊`, `.`, `,`, `?`, `!`, spaces)
 * and falling back to Myanmar-safe grapheme boundaries so vowel/medial clusters are never broken.
 */
export function splitTextIntoBalancedChunks(text: string, maxChars: number): string[] {
  const normalized = (text || '').replace(/\s*\n+\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!normalized) return [];
  if (maxChars <= 0 || normalized.length <= maxChars) {
    return [normalized];
  }

  const targetCount = Math.max(2, Math.ceil(normalized.length / maxChars));
  return splitTextIntoExactCount(normalized, targetCount);
}

/**
 * Splits `text` into at most `targetCount` balanced parts at natural phrase/clause boundaries.
 */
export function splitTextIntoExactCount(text: string, targetCount: number): string[] {
  const normalized = (text || '').replace(/\s*\n+\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!normalized) return [];
  if (targetCount <= 1) return [normalized];

  // Tokenize by natural clause punctuation and spaces while keeping punctuation attached
  const rawTokens = normalized
    .split(/(?<=[။၊.,!?;:，。！？；：\s])/u)
    .map((t) => t)
    .filter((t) => t.length > 0);

  // If there were no punctuation/space breaks (or very few long tokens), break into grapheme groups
  const tokens: string[] = [];
  const idealPartLen = Math.max(8, Math.ceil(normalized.length / targetCount));
  for (const tok of rawTokens) {
    if (tok.length > idealPartLen * 1.35) {
      const graphemes = splitMyanmarGraphemes(tok);
      let buf = '';
      for (const g of graphemes) {
        buf += g;
        if (buf.length >= idealPartLen) {
          tokens.push(buf);
          buf = '';
        }
      }
      if (buf) tokens.push(buf);
    } else {
      tokens.push(tok);
    }
  }

  if (tokens.length <= 1) {
    return [normalized];
  }

  const parts: string[] = [];
  let remainingChars = normalized.length;
  let remainingParts = targetCount;
  let current = '';

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const targetForThisPart = Math.max(6, remainingChars / Math.max(1, remainingParts));

    if (
      current.trim().length > 0 &&
      remainingParts > 1 &&
      current.length + tok.length > targetForThisPart * 1.18
    ) {
      const finalized = current.trim();
      if (finalized) {
        parts.push(finalized);
        remainingChars -= current.length;
        remainingParts--;
        current = tok;
        continue;
      }
    }
    current += tok;
  }

  if (current.trim()) {
    parts.push(current.trim());
  }

  return parts.length > 0 ? parts : [normalized];
}

/**
 * Given a single SubtitleSegment and the current playback timestamp `currentTime`,
 * returns the active short sub-page so the video preview never shows a giant block of text at once.
 */
export function getPagedSegmentAtTimestamp(
  seg: SubtitleSegment,
  currentTime: number,
  maxCharsPerScreen: number,
  preferSlang?: boolean,
  episodeSourceLang?: SourceLanguageType
): {
  myanmar: string;
  secondary: string;
  pageIndex: number;
  totalPages: number;
} {
  const resolved = resolveSegmentLanguages(seg, preferSlang, episodeSourceLang);
  const myText = resolved.myanmar || '';
  const secText = resolved.secondary || '';

  if (!maxCharsPerScreen || maxCharsPerScreen <= 0) {
    return {
      myanmar: myText,
      secondary: secText,
      pageIndex: 0,
      totalPages: 1,
    };
  }

  const primaryRef = myText.trim() || secText.trim() || resolved.original.trim();
  if (primaryRef.length <= maxCharsPerScreen) {
    return {
      myanmar: myText,
      secondary: secText,
      pageIndex: 0,
      totalPages: 1,
    };
  }

  const myPages = myText.trim() ? splitTextIntoBalancedChunks(myText, maxCharsPerScreen) : [];
  const pageCount = Math.max(
    2,
    myPages.length > 1
      ? myPages.length
      : Math.ceil(primaryRef.length / Math.max(15, maxCharsPerScreen))
  );

  const finalMyPages =
    myPages.length === pageCount
      ? myPages
      : myText.trim()
      ? splitTextIntoExactCount(myText, pageCount)
      : [];
  const finalSecPages = secText.trim()
    ? splitTextIntoExactCount(secText, Math.max(1, finalMyPages.length || pageCount))
    : [];

  const actualTotal = Math.max(finalMyPages.length, finalSecPages.length, 1);
  if (actualTotal <= 1) {
    return {
      myanmar: myText,
      secondary: secText,
      pageIndex: 0,
      totalPages: 1,
    };
  }

  // Compute time boundaries proportional to character length of each page
  const weights: number[] = [];
  let totalWeight = 0;
  for (let i = 0; i < actualTotal; i++) {
    const w = Math.max(
      4,
      (finalMyPages[i] || finalSecPages[i] || '').length
    );
    weights.push(w);
    totalWeight += w;
  }

  const duration = Math.max(0.2, seg.endTime - seg.startTime);
  const relTime = Math.max(0, Math.min(duration, currentTime - seg.startTime));
  const progressRatio = relTime / duration;

  let accum = 0;
  let activeIdx = actualTotal - 1;
  for (let i = 0; i < actualTotal; i++) {
    accum += weights[i] / totalWeight;
    if (progressRatio <= accum + 1e-6) {
      activeIdx = i;
      break;
    }
  }

  return {
    myanmar: finalMyPages[activeIdx] ?? finalMyPages[finalMyPages.length - 1] ?? myText,
    secondary: finalSecPages[activeIdx] ?? finalSecPages[finalSecPages.length - 1] ?? secText,
    pageIndex: activeIdx,
    totalPages: actualTotal,
  };
}

/**
 * Expands any long SubtitleSegments whose text exceeds `maxCharsPerScreen` into multiple
 * sequential, time-proportional SubtitleSegments.
 * Used both for:
 * 1) Hardsub MP4 Video Rendering (so rendered videos never show giant multi-line walls of text)
 * 2) The "Auto-Split Long Lines" (စာကြောင်းရှည်များ အလိုအလျောက် ပိုင်းဖြတ်ရန်) action in the Editor & Pipeline.
 */
export function expandSegmentsForPagedDisplay(
  segments: SubtitleSegment[],
  maxCharsPerScreen: number,
  episodeSourceLang?: SourceLanguageType
): SubtitleSegment[] {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  if (!maxCharsPerScreen || maxCharsPerScreen <= 0) return segments;

  const srcLang = episodeSourceLang ?? detectTranscriptSourceLanguage(segments);
  const expanded: SubtitleSegment[] = [];

  for (const seg of segments) {
    // Preserve Floating Visual OCR captions intact at their original screen coordinates & 2-line wrap
    if (seg.source === 'visual_ocr' || Boolean(seg.isVisualOcr)) {
      expanded.push({
        ...seg,
        id: expanded.length + 1,
      });
      continue;
    }

    const resolved = resolveSegmentLanguages(seg, undefined, srcLang);
    const primaryLen = Math.max(
      (resolved.myanmar || '').trim().length,
      (resolved.perfectMyanmar || '').trim().length,
      (resolved.slangMyanmar || '').trim().length,
      Math.round((resolved.secondary || '').trim().length * 0.85),
      Math.round((seg.originalText || '').trim().length * 0.85)
    );

    if (primaryLen <= maxCharsPerScreen) {
      expanded.push({
        ...seg,
        id: expanded.length + 1,
      });
      continue;
    }

    const refText =
      resolved.myanmar.trim() ||
      resolved.perfectMyanmar.trim() ||
      resolved.secondary.trim() ||
      seg.originalText.trim();

    const refChunks = splitTextIntoBalancedChunks(refText, maxCharsPerScreen);
    const partCount = refChunks.length;
    if (partCount <= 1) {
      expanded.push({
        ...seg,
        id: expanded.length + 1,
      });
      continue;
    }

    const origParts = seg.originalText?.trim()
      ? splitTextIntoExactCount(seg.originalText, partCount)
      : [];
    const burmParts = seg.burmeseText?.trim()
      ? splitTextIntoExactCount(seg.burmeseText, partCount)
      : [];
    const perfParts = seg.perfectBurmeseText?.trim()
      ? splitTextIntoExactCount(seg.perfectBurmeseText, partCount)
      : [];
    const slangParts = seg.slangBurmeseText?.trim()
      ? splitTextIntoExactCount(seg.slangBurmeseText, partCount)
      : [];
    const engParts = seg.englishText?.trim()
      ? splitTextIntoExactCount(seg.englishText, partCount)
      : [];
    const zhParts = seg.chineseText?.trim()
      ? splitTextIntoExactCount(seg.chineseText, partCount)
      : [];

    const actualParts = Math.max(
      origParts.length,
      burmParts.length,
      perfParts.length,
      slangParts.length,
      1
    );

    if (actualParts <= 1) {
      expanded.push({
        ...seg,
        id: expanded.length + 1,
      });
      continue;
    }

    const weights: number[] = [];
    let totalWeight = 0;
    for (let i = 0; i < actualParts; i++) {
      const sample =
        burmParts[i] ||
        perfParts[i] ||
        origParts[i] ||
        engParts[i] ||
        zhParts[i] ||
        '';
      const w = Math.max(4, sample.length);
      weights.push(w);
      totalWeight += w;
    }

    const totalDur = Math.max(0.3, seg.endTime - seg.startTime);
    let cursorTime = seg.startTime;

    for (let i = 0; i < actualParts; i++) {
      const sliceDur = (weights[i] / totalWeight) * totalDur;
      const partStart = Number(cursorTime.toFixed(3));
      const partEnd =
        i === actualParts - 1
          ? Number(seg.endTime.toFixed(3))
          : Number((cursorTime + sliceDur).toFixed(3));
      cursorTime += sliceDur;

      expanded.push({
        ...seg,
        id: expanded.length + 1,
        startTime: partStart,
        endTime: Math.max(partStart + 0.1, partEnd),
        originalText: origParts[i] ?? origParts[origParts.length - 1] ?? seg.originalText,
        burmeseText: burmParts[i] ?? burmParts[burmParts.length - 1] ?? seg.burmeseText,
        perfectBurmeseText:
          perfParts.length > 0
            ? perfParts[i] ?? perfParts[perfParts.length - 1]
            : seg.perfectBurmeseText,
        slangBurmeseText:
          slangParts.length > 0
            ? slangParts[i] ?? slangParts[slangParts.length - 1]
            : seg.slangBurmeseText,
        englishText:
          engParts.length > 0
            ? engParts[i] ?? engParts[engParts.length - 1]
            : seg.englishText,
        chineseText:
          zhParts.length > 0
            ? zhParts[i] ?? zhParts[zhParts.length - 1]
            : seg.chineseText,
      });
    }
  }

  return expanded;
}

/**
 * Splits a single segment (by `targetId`) into 2 balanced segments with proportional timestamps.
 */
export function splitSingleSegmentInTwo(
  segments: SubtitleSegment[],
  targetId: number
): SubtitleSegment[] {
  const result: SubtitleSegment[] = [];

  for (const seg of segments) {
    if (seg.id !== targetId) {
      result.push({ ...seg, id: result.length + 1 });
      continue;
    }

    const origParts = splitTextIntoExactCount(seg.originalText || '', 2);
    const burmParts = splitTextIntoExactCount(seg.burmeseText || '', 2);
    const perfParts = seg.perfectBurmeseText
      ? splitTextIntoExactCount(seg.perfectBurmeseText, 2)
      : [];
    const slangParts = seg.slangBurmeseText
      ? splitTextIntoExactCount(seg.slangBurmeseText, 2)
      : [];
    const engParts = seg.englishText ? splitTextIntoExactCount(seg.englishText, 2) : [];
    const zhParts = seg.chineseText ? splitTextIntoExactCount(seg.chineseText, 2) : [];

    if (burmParts.length < 2 && origParts.length < 2) {
      result.push({ ...seg, id: result.length + 1 });
      continue;
    }

    const w1 = Math.max(4, (burmParts[0] || origParts[0] || '').length);
    const w2 = Math.max(4, (burmParts[1] || origParts[1] || '').length);
    const ratio1 = w1 / (w1 + w2);
    const duration = Math.max(0.4, seg.endTime - seg.startTime);
    const midTime = Number((seg.startTime + duration * ratio1).toFixed(3));

    result.push({
      ...seg,
      id: result.length + 1,
      startTime: seg.startTime,
      endTime: midTime,
      originalText: origParts[0] ?? seg.originalText,
      burmeseText: burmParts[0] ?? seg.burmeseText,
      perfectBurmeseText: perfParts[0] ?? seg.perfectBurmeseText,
      slangBurmeseText: slangParts[0] ?? seg.slangBurmeseText,
      englishText: engParts[0] ?? seg.englishText,
      chineseText: zhParts[0] ?? seg.chineseText,
    });

    result.push({
      ...seg,
      id: result.length + 1,
      startTime: midTime,
      endTime: seg.endTime,
      originalText: origParts[1] ?? origParts[0] ?? seg.originalText,
      burmeseText: burmParts[1] ?? burmParts[0] ?? seg.burmeseText,
      perfectBurmeseText: perfParts[1] ?? perfParts[0] ?? seg.perfectBurmeseText,
      slangBurmeseText: slangParts[1] ?? slangParts[0] ?? seg.slangBurmeseText,
      englishText: engParts[1] ?? engParts[0] ?? seg.englishText,
      chineseText: zhParts[1] ?? zhParts[0] ?? seg.chineseText,
    });
  }

  return result;
}

/**
 * Parses a user-edited timestamp string into seconds.
 * Accepts:
 * - "HH:MM:SS,mmm" or "HH:MM:SS.mmm" (e.g. "00:01:05,430" or "00:01:05.43")
 * - "MM:SS,mmm" or "MM:SS.mmm" (e.g. "01:05,400" or "1:05.4")
 * - Raw seconds (e.g. "65.43" or "12")
 */
export function parseFlexibleTimestampToSeconds(rawInput: string): number | null {
  const cleaned = (rawInput || '').trim();
  if (!cleaned) return null;

  // Match HH:MM:SS[,/.]mmm or MM:SS[,/.]mmm
  const colonParts = cleaned.split(':');
  if (colonParts.length === 3 || colonParts.length === 2) {
    const hasHours = colonParts.length === 3;
    const hours = hasHours ? Number(colonParts[0]) : 0;
    const minutes = Number(hasHours ? colonParts[1] : colonParts[0]);
    const secRaw = (hasHours ? colonParts[2] : colonParts[1]).replace(',', '.');
    const seconds = Number(secRaw);

    if (
      Number.isNaN(hours) ||
      Number.isNaN(minutes) ||
      Number.isNaN(seconds) ||
      hours < 0 ||
      minutes < 0 ||
      minutes >= 60 ||
      seconds < 0 ||
      seconds >= 60
    ) {
      return null;
    }
    return Number((hours * 3600 + minutes * 60 + seconds).toFixed(3));
  }

  // Raw numeric seconds
  const numeric = Number(cleaned.replace(',', '.'));
  if (!Number.isNaN(numeric) && Number.isFinite(numeric) && numeric >= 0) {
    return Number(numeric.toFixed(3));
  }

  return null;
}

/**
 * Merges the segment with `targetId` and the immediately following segment into one combined segment,
 * preserving sequential 1..N IDs.
 */
export function mergeSegmentWithNext(
  segments: SubtitleSegment[],
  targetId: number
): SubtitleSegment[] {
  const targetIdx = segments.findIndex((s) => s.id === targetId);
  if (targetIdx === -1 || targetIdx + 1 >= segments.length) {
    return segments;
  }

  const joinField = (a?: string, b?: string): string | undefined => {
    const cleanA = (a || '').trim();
    const cleanB = (b || '').trim();
    if (cleanA && cleanB) return `${cleanA} ${cleanB}`;
    return cleanA || cleanB || undefined;
  };

  const cur = segments[targetIdx];
  const next = segments[targetIdx + 1];

  const mergedSeg: SubtitleSegment = {
    ...cur,
    startTime: Math.min(cur.startTime, next.startTime),
    endTime: Math.max(cur.endTime, next.endTime),
    originalText: joinField(cur.originalText, next.originalText) || '',
    burmeseText: joinField(cur.burmeseText, next.burmeseText) || '',
    perfectBurmeseText: joinField(cur.perfectBurmeseText, next.perfectBurmeseText),
    slangBurmeseText: joinField(cur.slangBurmeseText, next.slangBurmeseText),
    englishText: joinField(cur.englishText, next.englishText),
    chineseText: joinField(cur.chineseText, next.chineseText),
    error: undefined,
  };

  const result: SubtitleSegment[] = [];
  for (let i = 0; i < segments.length; i++) {
    if (i === targetIdx) {
      result.push({ ...mergedSeg, id: result.length + 1 });
      i++; // skip next
    } else {
      result.push({ ...segments[i], id: result.length + 1 });
    }
  }

  return result;
}
