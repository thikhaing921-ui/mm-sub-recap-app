import { GlossaryEntry, SubtitleSegment } from '../types/subtitle';
import { hasChineseScript, stripStrayHtmlTags } from './srt';

export interface QualityPolishOptions {
  /** Max visible grapheme characters on a single Burmese line before balanced 2-line wrapping (default: 54). */
  maxBurmeseCharsPerLine?: number;
  /** Max visible characters on a single English line before balanced 2-line wrapping (default: 42). */
  maxSecondaryCharsPerLine?: number;
  /** Minimum monotonic gap between consecutive subtitle segments in seconds (default: 0.05s). */
  minGapSeconds?: number;
  /** Post-roll linger duration in milliseconds after speech ends (default: 450ms; used for minimum display hold hygiene). */
  subtitleLingerMs?: number;
  /** Whether to run timestamp overlap & duration hygiene across the segment list (default: true). */
  enforceTimestamps?: boolean;
}

export interface QualityPolishResult {
  segments: SubtitleSegment[];
  totalLines: number;
  glossaryFixes: number;
  burmeseWrapped: number;
  secondaryWrapped: number;
  overlapsFixed: number;
}

const DEFAULT_MAX_BURMESE_CHARS = 54;
const DEFAULT_MAX_SECONDARY_CHARS = 42;
const DEFAULT_MAX_CHINESE_CHARS = 24;
const DEFAULT_MIN_GAP_SEC = 0.05;
const DEFAULT_SUBTITLE_LINGER_MS = 450;

// Unambiguous multi-syllable Burmese clause connectors suitable for breaking right AFTER
const BURMESE_CLAUSE_CONNECTORS_AFTER = [
  'ဘာလို့လဲဆိုတော့',
  'အဲ့ဒါကြောင့်',
  'ဒါဆိုရင်',
  'ဒါပေမဲ့',
  'ပြီးတော့',
  'ဆိုရင်',
];

// Unambiguous multi-syllable Burmese clause starters suitable for breaking right BEFORE
const BURMESE_CLAUSE_CONNECTORS_BEFORE = [
  'ဘာလို့လဲဆိုတော့',
  'အဲ့ဒါကြောင့်',
  'ဒါဆိုရင်',
  'ဒါပေမဲ့',
  'ပြီးတော့',
];

const BURMESE_PUNCTUATION_AFTER = new Set(['။', '၊', '?', '!', '…', '—', ',', '.', ';', ':']);

// Myanmar combining marks / dependent vowels / virama / tone marks that must NEVER start a wrapped line
const MYANMAR_COMBINING_RE = /[\u102B-\u103E\u1056-\u1059\u105E-\u1060\u1062-\u1064\u1067-\u106D\u1071-\u1074\u1082-\u108D\u108F\u109A-\u109D]/;

const TAG_STRIP_RE = /<[^>]+>|\{[^}]+\}/g;

interface VisibleSpan {
  /** UTF-16 start index in the original string */
  start: number;
  /** UTF-16 end index in the original string */
  end: number;
  /** Visible grapheme text */
  text: string;
}

/**
 * Strips HTML (`<b>`, `<font ...>`) and ASS (`{\i1}`) formatting tags for visible length measurement.
 */
export function stripFormattingTagsForCount(text: string): string {
  return (text || '').replace(TAG_STRIP_RE, '');
}

// Any CJK / Japanese Kana / Korean Hangul / Thai / Cyrillic / Arabic / Devanagari character inside a Burmese subtitle line
const FOREIGN_NON_MYANMAR_SCRIPT_RE =
  /[\u4E00-\u9FFF\u3400-\u4DBF\u3040-\u30FF\uAC00-\uD7AF\u0400-\u04FF\u0E00-\u0E7F\u0600-\u06FF\u0900-\u097F]/;
// 3+ word untranslated English phrases (e.g. "what are you doing", "wait for me")
const THREE_PLUS_WORD_LATIN_PHRASE_RE = /\b[A-Za-z]{2,}(?:\s+[A-Za-z]{2,}){2,}\b/;
// Lowercase 2-word English dialogue phrases (e.g. "let go", "come here", "don't run") while ignoring Capitalized proper names like "New York" / "Iron Man"
const LOWERCASE_MULTI_WORD_LATIN_RE = /\b[a-z]{2,}\s+[a-z]{2,}\b/;
// Stray single lowercase English word (len >= 4) leaked inside a Burmese sentence (e.g. "actually", "because", "remember", "really")
const STRAY_LOWERCASE_ENGLISH_WORD_RE = /\b[a-z]{4,}\b/;
// Capitalized 1-2 word proper nouns / brands (e.g. "New York", "Iron Man", "Facebook", "YouTube", "iPhone")
const PROPER_NOUN_OR_BRAND_RE = /\b(?:[A-Z][A-Za-z0-9'.-]{1,18}|[a-z][A-Z][A-Za-z0-9]{1,16})(?:\s+[A-Z][A-Za-z0-9'.-]{1,18})?\b/g;
// Mixed-script hybrid typo glued directly to Myanmar letters (e.g. "ကittenဆရာ", "ကCat", "runမယ်")
const HYBRID_MIXED_SCRIPT_RE = /[\u1000-\u109F][A-Za-z]+|[A-Za-z]+[\u1000-\u109F]/;

function stripLoanwordsForHybridScan(text: string): string {
  return text.replace(/\b[A-Za-z]{2,12}\b/g, (word) =>
    ALLOWED_COMMON_LOANWORDS.has(word.toLowerCase()) ? ' ' : word
  );
}

/**
 * Detects Myanmar consonants glued directly to Latin letters without whitespace (hybrid OCR/translation typos).
 */
export function hasGluedMyanmarLatinHybrid(
  burmeseText: string,
  glossaryEntries: GlossaryEntry[] = []
): boolean {
  const raw = stripFormattingTagsForCount(burmeseText || '').trim();
  if (!raw) return false;
  let sanitized = raw;
  for (const entry of glossaryEntries) {
    const allowedTerms = [entry?.myanmarTranslation, entry?.originalTerm]
      .filter((t): t is string => Boolean(t && t.trim()))
      .flatMap((t) => t.split(/[,/|]/).map((s) => s.trim()))
      .filter((t) => t.length >= 2);
    for (const term of allowedTerms) {
      if (!FOREIGN_NON_MYANMAR_SCRIPT_RE.test(term) || term === entry?.myanmarTranslation?.trim()) {
        const re = isLatinLikeTerm(term)
          ? new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(term)}(?![A-Za-z0-9])`, 'gi')
          : new RegExp(escapeRegExp(term), 'g');
        sanitized = sanitized.replace(re, ' ');
      }
    }
  }
  return HYBRID_MIXED_SCRIPT_RE.test(stripLoanwordsForHybridScan(sanitized));
}

const ALLOWED_COMMON_LOANWORDS = new Set([
  'ok',
  'okay',
  'tv',
  'ai',
  'vip',
  'ceo',
  'cfo',
  'hr',
  'pr',
  'pdf',
  'sms',
  'atm',
  'dj',
  'mc',
  'led',
  'usb',
  'mp4',
  'srt',
  'app',
  'online',
  'boss',
  'baby',
  'bro',
  'sorry',
  'hi',
  'bye',
  'hello',
  'yes',
  'no',
  'omg',
  'gps',
  'cctv',
  'id',
  'iq',
  'ktv',
  'mv',
  'dm',
  'pm',
  'am',
  'wifi',
  'pc',
  'dna',
  'sns',
  'wow',
  'hey',
  'oops',
  'phone',
  'game',
  'chat',
  'group',
  'video',
  'team',
  'level',
  'skill',
  'rank',
  'system',
  'hp',
  'mp',
  'live',
  'post',
  'comment',
  'share',
  'like',
]);

/**
 * Detects whether a Burmese subtitle line contains stray foreign-script leaks:
 * - ANY CJK / Hanzi / Kana / Hangul / Thai / Cyrillic / Arabic / Devanagari character
 * - Unexpected untranslated multi-word English phrases or stray lowercase English words (>= 4 chars)
 * - Excessive Latin script (>35% of visible letter characters)
 * Safely ignores HTML/ASS tags, active Glossary terms, and common short everyday loanwords.
 */
export function hasForeignScriptLeak(
  burmeseText: string,
  glossaryEntries: GlossaryEntry[] = []
): boolean {
  const raw = stripFormattingTagsForCount(burmeseText || '').trim();
  if (!raw) return false;

  // Remove exact active Glossary terms so approved names/terms never trigger false positives
  let sanitized = raw;
  for (const entry of glossaryEntries) {
    const allowedTerms = [entry?.myanmarTranslation, entry?.originalTerm]
      .filter((t): t is string => Boolean(t && t.trim()))
      .flatMap((t) => t.split(/[,/|]/).map((s) => s.trim()))
      .filter((t) => t.length >= 2);
    for (const term of allowedTerms) {
      // Only exempt non-CJK/foreign terms or exact myanmarTranslation matches
      if (!FOREIGN_NON_MYANMAR_SCRIPT_RE.test(term) || term === entry?.myanmarTranslation?.trim()) {
        const re = isLatinLikeTerm(term)
          ? new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(term)}(?![A-Za-z0-9])`, 'gi')
          : new RegExp(escapeRegExp(term), 'g');
        sanitized = sanitized.replace(re, ' ');
      }
    }
  }

  // 1. Any remaining CJK / Japanese / Korean / Thai / Cyrillic / Arabic / Devanagari character is an immediate leak
  if (FOREIGN_NON_MYANMAR_SCRIPT_RE.test(sanitized)) {
    return true;
  }

  // Strip allowed everyday short loanwords before checking for leaked English dialogue
  const withoutAllowedLoanwords = sanitized.replace(/\b[A-Za-z]{2,12}\b/g, (word) =>
    ALLOWED_COMMON_LOANWORDS.has(word.toLowerCase()) ? ' ' : word
  );

  // 1B. Mixed-script hybrid typo glued directly to Myanmar script (e.g. "ကittenဆရာ", excluding allowed loanwords)
  if (hasGluedMyanmarLatinHybrid(sanitized, glossaryEntries)) {
    return true;
  }

  // 2. Any 3+ word English sentence/phrase is a genuine untranslated leak
  if (THREE_PLUS_WORD_LATIN_PHRASE_RE.test(withoutAllowedLoanwords)) {
    return true;
  }

  // 3. Lowercase 2+ word English dialogue phrases (e.g. "let go", "come here") are genuine leaks
  if (LOWERCASE_MULTI_WORD_LATIN_RE.test(withoutAllowedLoanwords)) {
    return true;
  }

  // Exempt legitimate 1-2 word capitalized proper nouns / brands (e.g. "New York", "Facebook", "Iron Man")
  // when surrounded by Burmese text so they never trigger unnecessary re-translation
  const myanmarCount = (withoutAllowedLoanwords.match(/[\u1000-\u109F]/g) || []).length;
  const withoutProperNouns =
    myanmarCount > 0
      ? withoutAllowedLoanwords.replace(PROPER_NOUN_OR_BRAND_RE, ' ')
      : withoutAllowedLoanwords;

  // 4. Stray single lowercase English word (e.g. "actually", "because", "wait") leaked inside a Burmese sentence
  if (myanmarCount > 0 && STRAY_LOWERCASE_ENGLISH_WORD_RE.test(withoutProperNouns)) {
    return true;
  }

  // 5. Excessive remaining Latin script (or purely English line with zero Myanmar characters)
  const remainingLatinCount = (withoutProperNouns.match(/[A-Za-z]/g) || []).length;
  const totalLetters = remainingLatinCount + myanmarCount;
  if (myanmarCount === 0 && remainingLatinCount >= 4) {
    return true;
  }
  if (totalLetters >= 8 && remainingLatinCount >= 5 && remainingLatinCount / totalLetters > 0.35) {
    return true;
  }

  return false;
}

/**
 * Splits a string into visible grapheme clusters while skipping HTML/ASS markup tags,
 * tracking exact UTF-16 character offsets in the original string so wrapping never slices
 * a tag or a Burmese stacked consonant/diacritic cluster.
 */
function extractVisibleGraphemes(input: string): VisibleSpan[] {
  const spans: VisibleSpan[] = [];
  const tagRegex = /<[^>]+>|\{[^}]+\}/g;
  const textChunks: Array<{ start: number; text: string }> = [];

  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(input)) !== null) {
    if (match.index > cursor) {
      textChunks.push({ start: cursor, text: input.slice(cursor, match.index) });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < input.length) {
    textChunks.push({ start: cursor, text: input.slice(cursor) });
  }

  const IntlWithSeg = Intl as unknown as {
    Segmenter?: new (
      locale: string,
      opts: { granularity: 'grapheme' }
    ) => {
      segment(str: string): Iterable<{ segment: string; index: number }>;
    };
  };

  const segmenter =
    typeof IntlWithSeg.Segmenter === 'function'
      ? new IntlWithSeg.Segmenter('my', { granularity: 'grapheme' })
      : null;

  for (const chunk of textChunks) {
    if (segmenter) {
      for (const seg of segmenter.segment(chunk.text)) {
        spans.push({
          start: chunk.start + seg.index,
          end: chunk.start + seg.index + seg.segment.length,
          text: seg.segment,
        });
      }
    } else {
      // Fallback grapheme grouping keeping Myanmar combining marks & virama (\u1039) attached
      let i = 0;
      while (i < chunk.text.length) {
        let end = i + 1;
        while (end < chunk.text.length) {
          const ch = chunk.text[end];
          const prev = chunk.text[end - 1];
          if (MYANMAR_COMBINING_RE.test(ch) || prev === '\u1039') {
            end++;
          } else {
            break;
          }
        }
        spans.push({
          start: chunk.start + i,
          end: chunk.start + end,
          text: chunk.text.slice(i, end),
        });
        i = end;
      }
    }
  }

  return spans;
}

function isSafeGraphemeSplitPoint(spans: VisibleSpan[], splitSpanIdx: number): boolean {
  if (splitSpanIdx <= 0 || splitSpanIdx >= spans.length) return false;
  const nextText = spans[splitSpanIdx].text;
  const prevText = spans[splitSpanIdx - 1].text;
  if (!nextText) return false;
  // Never start the second line with Burmese punctuation or a stray combining mark
  if (BURMESE_PUNCTUATION_AFTER.has(nextText) || MYANMAR_COMBINING_RE.test(nextText[0])) {
    return false;
  }
  // Never split directly after an opening quote/bracket
  if (prevText === '(' || prevText === '[' || prevText === '「' || prevText === '“' || prevText === '"') {
    return false;
  }
  return true;
}

/**
 * Checks whether a UTF-16 offset falls cleanly outside any open HTML/ASS tag.
 */
function isOutsideMarkupTags(text: string, utf16Index: number): boolean {
  let inAngle = false;
  let inBrace = false;
  for (let i = 0; i < utf16Index && i < text.length; i++) {
    const ch = text[i];
    if (ch === '<') inAngle = true;
    else if (ch === '>' && inAngle) inAngle = false;
    else if (ch === '{') inBrace = true;
    else if (ch === '}' && inBrace) inBrace = false;
  }
  return !inAngle && !inBrace;
}

/**
 * Checks whether splitting right at `utf16Pos` after a Burmese clause connector is syllable-safe:
 * the next character must NOT be a Myanmar combining mark, asat (\u103A), virama (\u1039),
 * or a trailing coda consonant belonging to the same syllable (consonant immediately followed by asat/virama).
 */
function isSafeConnectorBoundary(text: string, utf16Pos: number): boolean {
  if (utf16Pos <= 0 || utf16Pos >= text.length) return false;
  const nextCh = text[utf16Pos];
  if (!nextCh) return false;
  if (nextCh === '\u103A' || nextCh === '\u1039' || MYANMAR_COMBINING_RE.test(nextCh)) {
    return false;
  }
  // Block splitting before a trailing syllable-coda consonant (e.g. ယ်, င်, တ်, န်, ပ်, မ်, က်)
  const nextNextCh = text[utf16Pos + 1];
  if (/[\u1000-\u1021]/.test(nextCh) && (nextNextCh === '\u103A' || nextNextCh === '\u1039')) {
    return false;
  }
  return true;
}

/**
 * Extracts word-boundary UTF-16 offsets using `Intl.Segmenter('my', { granularity: 'word' })`
 * while skipping any HTML/ASS markup tags.
 */
function extractBurmeseWordBoundaryOffsets(input: string): number[] {
  const IntlWithWordSeg = Intl as unknown as {
    Segmenter?: new (
      locale: string,
      opts: { granularity: 'word' }
    ) => {
      segment(str: string): Iterable<{ segment: string; index: number; isWordLike?: boolean }>;
    };
  };
  if (typeof IntlWithWordSeg.Segmenter !== 'function') {
    return [];
  }

  const segmenter = new IntlWithWordSeg.Segmenter('my', { granularity: 'word' });
  const tagRegex = /<[^>]+>|\{[^}]+\}/g;
  const boundaries: number[] = [];

  let cursor = 0;
  let match: RegExpExecArray | null;
  const chunks: Array<{ start: number; text: string }> = [];
  while ((match = tagRegex.exec(input)) !== null) {
    if (match.index > cursor) {
      chunks.push({ start: cursor, text: input.slice(cursor, match.index) });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < input.length) {
    chunks.push({ start: cursor, text: input.slice(cursor) });
  }

  for (const chunk of chunks) {
    for (const part of segmenter.segment(chunk.text)) {
      const boundaryPos = chunk.start + part.index;
      if (boundaryPos > 0 && boundaryPos < input.length) {
        boundaries.push(boundaryPos);
      }
    }
  }
  return boundaries;
}

/**
 * Smart Burmese 2-line wrapper (word-aware, grapheme-safe & HTML/ASS tag-safe).
 *
 * If a single Burmese subtitle line exceeds `maxSingleLineChars` (default 54 visible graphemes)
 * and has no explicit `\n`, splits it balanced into 2 readable lines preferring:
 * 1. Explicit Burmese/English punctuation (`။`, `၊`, `?`, `!`, `,`, `.`) or spaces
 * 2. Unambiguous multi-syllable Burmese clause connectors (`ပြီးတော့`, `ဒါပေမဲ့`, `ဘာလို့လဲဆိုတော့`, `ဆိုရင်`, `အဲ့ဒါကြောင့်`, `ဒါဆိုရင်`)
 * 3. `Intl.Segmenter('my', { granularity: 'word' })` word boundaries nearest the midpoint (NEVER slicing mid-word)
 * 4. Safe Burmese grapheme-cluster fallback only if `Intl.Segmenter` word yields no candidate
 */
export function smartWrapBurmeseLine(
  text: string,
  maxSingleLineChars = DEFAULT_MAX_BURMESE_CHARS
): string {
  const normalized = (text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';

  // Respect existing multi-line breaks cleanly
  if (normalized.includes('\n')) {
    return normalized
      .split('\n')
      .map((l) => l.replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
  }

  const singleLine = normalized.replace(/[ \t]+/g, ' ');
  const spans = extractVisibleGraphemes(singleLine);
  const totalVisible = spans.length;
  if (totalVisible <= maxSingleLineChars) {
    return singleLine;
  }

  const targetMid = totalVisible / 2;
  const minSpanIdx = Math.max(6, Math.floor(totalVisible * 0.34));
  const maxSpanIdx = Math.min(totalVisible - 6, Math.ceil(totalVisible * 0.68));

  // Build visible-char-index lookup from UTF-16 offset so clause/word matches map cleanly to grapheme spans
  const findSpanIndexAtUtf16 = (utf16Pos: number): number => {
    for (let i = 0; i < spans.length; i++) {
      if (spans[i].start >= utf16Pos) return i;
    }
    return spans.length;
  };

  interface SplitCandidate {
    utf16Pos: number;
    spanIdx: number;
    priority: number; // 1 = punctuation, 2 = space, 3 = unambiguous multi-syllable connector, 4 = Intl.Segmenter word, 5 = grapheme fallback
    distance: number;
  }

  const candidates: SplitCandidate[] = [];

  const registerCandidate = (utf16Pos: number, spanIdx: number, priority: number) => {
    if (spanIdx < minSpanIdx || spanIdx > maxSpanIdx) return;
    if (!isSafeGraphemeSplitPoint(spans, spanIdx)) return;
    if (!isOutsideMarkupTags(singleLine, utf16Pos)) return;
    candidates.push({
      utf16Pos,
      spanIdx,
      priority,
      distance: Math.abs(spanIdx - targetMid),
    });
  };

  // Priority 1: Explicit Burmese/English punctuation (`။`, `၊`, `?`, `!`, `,`, `.`, ...)
  for (let i = minSpanIdx; i <= maxSpanIdx; i++) {
    const prevSpan = spans[i - 1];
    if (prevSpan && BURMESE_PUNCTUATION_AFTER.has(prevSpan.text)) {
      registerCandidate(prevSpan.end, i, 1);
    }
  }

  // Priority 2: Explicit space boundaries
  for (let i = minSpanIdx; i <= maxSpanIdx; i++) {
    if (spans[i - 1]?.text === ' ') {
      registerCandidate(spans[i - 1].end, i, 2);
    }
  }

  // Priority 3: Unambiguous multi-syllable clause connectors (strictly checking next char is not a combining mark/asat/virama/coda)
  for (const token of BURMESE_CLAUSE_CONNECTORS_AFTER) {
    let searchFrom = 0;
    while (searchFrom < singleLine.length) {
      const idx = singleLine.indexOf(token, searchFrom);
      if (idx === -1) break;
      const afterPos = idx + token.length;
      if (isSafeConnectorBoundary(singleLine, afterPos)) {
        const spanIdx = findSpanIndexAtUtf16(afterPos);
        registerCandidate(afterPos, spanIdx, 3);
      }
      searchFrom = afterPos;
    }
  }

  for (const token of BURMESE_CLAUSE_CONNECTORS_BEFORE) {
    let searchFrom = 1;
    while (searchFrom < singleLine.length) {
      const idx = singleLine.indexOf(token, searchFrom);
      if (idx === -1) break;
      if (isSafeConnectorBoundary(singleLine, idx)) {
        const spanIdx = findSpanIndexAtUtf16(idx);
        registerCandidate(idx, spanIdx, 3);
      }
      searchFrom = idx + token.length;
    }
  }

  // Priority 4: Intl.Segmenter('my', { granularity: 'word' }) word boundaries nearest midpoint
  const wordBoundaries = extractBurmeseWordBoundaryOffsets(singleLine);
  for (const boundaryUtf16 of wordBoundaries) {
    if (!isSafeConnectorBoundary(singleLine, boundaryUtf16)) continue;
    const spanIdx = findSpanIndexAtUtf16(boundaryUtf16);
    registerCandidate(boundaryUtf16, spanIdx, 4);
  }

  // Priority 5: Safe grapheme-cluster fallback ONLY if no punctuation, space, connector, or word boundary matched
  if (candidates.length === 0) {
    const midRounded = Math.round(targetMid);
    for (let delta = 0; delta <= Math.ceil(totalVisible * 0.18); delta++) {
      const rightIdx = midRounded + delta;
      if (
        rightIdx >= minSpanIdx &&
        rightIdx <= maxSpanIdx &&
        isSafeConnectorBoundary(singleLine, spans[rightIdx].start)
      ) {
        registerCandidate(spans[rightIdx].start, rightIdx, 5);
      }
      const leftIdx = midRounded - delta;
      if (
        delta > 0 &&
        leftIdx >= minSpanIdx &&
        leftIdx <= maxSpanIdx &&
        isSafeConnectorBoundary(singleLine, spans[leftIdx].start)
      ) {
        registerCandidate(spans[leftIdx].start, leftIdx, 5);
      }
    }
  }

  if (candidates.length === 0) {
    return singleLine;
  }

  // Pick highest priority (lowest number), breaking ties by balance closest to midpoint
  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.distance - b.distance;
  });

  const best = candidates[0];
  const left = singleLine.slice(0, best.utf16Pos).trim();
  const right = singleLine.slice(best.utf16Pos).trim();
  if (!left || !right) return singleLine;
  return `${left}\n${right}`;
}

/**
 * Balanced 2-line wrapper for secondary English (max ~42 chars) or Chinese (max ~24 CJK chars) lines.
 */
export function smartWrapSecondaryLine(
  text: string,
  maxEnglishChars = DEFAULT_MAX_SECONDARY_CHARS
): string {
  const normalized = (text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';
  if (normalized.includes('\n')) {
    return normalized
      .split('\n')
      .map((l) => l.replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
  }

  const singleLine = normalized.replace(/[ \t]+/g, ' ');
  const visible = stripFormattingTagsForCount(singleLine);

  // Chinese / CJK secondary wrapping
  if (hasChineseScript(visible)) {
    if (visible.length <= DEFAULT_MAX_CHINESE_CHARS) return singleLine;
    const spans = extractVisibleGraphemes(singleLine);
    const total = spans.length;
    if (total <= DEFAULT_MAX_CHINESE_CHARS) return singleLine;

    const mid = total / 2;
    const minIdx = Math.max(4, Math.floor(total * 0.35));
    const maxIdx = Math.min(total - 4, Math.ceil(total * 0.68));
    const cjkPunct = new Set(['，', '。', '？', '！', '、', '；', ',', '?', '!']);

    let bestPos: number | null = null;
    let bestScore = Infinity;
    for (let i = minIdx; i <= maxIdx; i++) {
      const prev = spans[i - 1];
      if (prev && cjkPunct.has(prev.text) && isOutsideMarkupTags(singleLine, prev.end)) {
        const dist = Math.abs(i - mid);
        if (dist < bestScore) {
          bestScore = dist;
          bestPos = prev.end;
        }
      }
    }
    if (bestPos === null) {
      const midIdx = Math.round(mid);
      if (spans[midIdx] && isOutsideMarkupTags(singleLine, spans[midIdx].start)) {
        bestPos = spans[midIdx].start;
      }
    }
    if (bestPos === null) return singleLine;
    const left = singleLine.slice(0, bestPos).trim();
    const right = singleLine.slice(bestPos).trim();
    return left && right ? `${left}\n${right}` : singleLine;
  }

  // English / Latin secondary wrapping at word boundaries
  if (visible.length <= maxEnglishChars) return singleLine;

  const targetMid = singleLine.length / 2;
  const minPos = Math.floor(singleLine.length * 0.32);
  const maxPos = Math.ceil(singleLine.length * 0.7);

  let bestPunctPos: number | null = null;
  let bestPunctDist = Infinity;
  let bestSpacePos: number | null = null;
  let bestSpaceDist = Infinity;

  for (let i = minPos; i <= maxPos; i++) {
    if (singleLine[i] === ' ' && isOutsideMarkupTags(singleLine, i)) {
      const dist = Math.abs(i - targetMid);
      const prevCh = singleLine[i - 1];
      if (
        (prevCh === ',' || prevCh === '.' || prevCh === '?' || prevCh === '!' || prevCh === ';' || prevCh === '—') &&
        dist < bestPunctDist
      ) {
        bestPunctDist = dist;
        bestPunctPos = i;
      } else if (dist < bestSpaceDist) {
        bestSpaceDist = dist;
        bestSpacePos = i;
      }
    }
  }

  const splitAt = bestPunctPos ?? bestSpacePos;
  if (splitAt === null) return singleLine;
  const left = singleLine.slice(0, splitAt).trim();
  const right = singleLine.slice(splitAt + 1).trim();
  return left && right ? `${left}\n${right}` : singleLine;
}

// ============================================================================
// Glossary Term Consistency Enforcement (Zero Extra API Calls)
// ============================================================================

interface CompiledGlossaryRule {
  aliases: string[];
  targetTerm: string;
  spacedVariantRegex: RegExp | null;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isLatinLikeTerm(term: string): boolean {
  return /^[A-Za-z0-9\s\-'.]+$/.test(term);
}

function compileGlossaryRules(glossaryEntries: GlossaryEntry[]): CompiledGlossaryRule[] {
  const rules: CompiledGlossaryRule[] = [];

  const pushRule = (rawAliases: string[], targetTerm: string) => {
    const cleanTarget = targetTerm.trim();
    if (!cleanTarget) return;
    const aliases = rawAliases
      .map((a) => a.trim())
      .filter((a) => a.length >= 2);
    if (aliases.length === 0) return;

    // Build a spacing-insensitive variant regex for the Myanmar targetTerm
    // so e.g. "ရှောင် ယန်" normalizes cleanly to "ရှောင်ယန်"
    const compactChars = Array.from(cleanTarget.replace(/\s+/g, ''));
    let spacedVariantRegex: RegExp | null = null;
    if (compactChars.length >= 3 && compactChars.length <= 24) {
      const pattern = compactChars.map((ch) => escapeRegExp(ch)).join('\\s*');
      try {
        spacedVariantRegex = new RegExp(pattern, 'g');
      } catch {
        spacedVariantRegex = null;
      }
    }

    rules.push({
      aliases,
      targetTerm: cleanTarget,
      spacedVariantRegex,
    });
  };

  for (const entry of glossaryEntries) {
    if (!entry?.originalTerm?.trim() || !entry?.myanmarTranslation?.trim()) continue;
    const primaryAliases = entry.originalTerm
      .split(/[,/|]/)
      .map((s) => s.trim())
      .filter(Boolean);
    pushRule(primaryAliases, entry.myanmarTranslation);

    // Also harvest explicit sub-mappings inside pronounNote like "(Dou Qi => ဒိုချီစွမ်းအင်)"
    if (entry.pronounNote && entry.pronounNote.includes('=>')) {
      const subMatches = entry.pronounNote.matchAll(
        /([A-Za-z\u4E00-\u9FFF][A-Za-z0-9\u4E00-\u9FFF\s'-]{1,30})\s*=>\s*([\u1000-\u109F][\u1000-\u109F\s]{1,36})/g
      );
      for (const m of subMatches) {
        pushRule([m[1].trim()], m[2].trim());
      }
    }
  }

  // Sort longer aliases first so multi-word titles ("Sect Master") match before shorter substrings ("Master")
  rules.sort((a, b) => {
    const maxA = Math.max(...a.aliases.map((x) => x.length));
    const maxB = Math.max(...b.aliases.map((x) => x.length));
    return maxB - maxA;
  });

  return rules;
}

function originalTextContainsAlias(originalText: string, alias: string): boolean {
  if (!originalText || !alias) return false;
  if (isLatinLikeTerm(alias)) {
    const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(alias)}(?![A-Za-z0-9])`, 'i');
    return re.test(originalText);
  }
  return originalText.includes(alias);
}

function enforceGlossaryOnBurmeseText(
  originalText: string,
  burmeseText: string,
  rules: CompiledGlossaryRule[]
): { text: string; fixes: number } {
  if (!burmeseText || !originalText || rules.length === 0) {
    return { text: burmeseText, fixes: 0 };
  }

  let updated = burmeseText;
  let fixes = 0;

  for (const rule of rules) {
    const matchedAliases = rule.aliases.filter((alias) =>
      originalTextContainsAlias(originalText, alias)
    );
    if (matchedAliases.length === 0) continue;

    // Already contains the exact required Myanmar target spelling
    if (updated.includes(rule.targetTerm)) continue;

    let fixedThisRule = false;

    // 1. Replace raw untranslated source alias if it slipped straight into the Burmese translation
    for (const alias of matchedAliases) {
      const replaceRe = isLatinLikeTerm(alias)
        ? new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(alias)}(?![A-Za-z0-9])`, 'gi')
        : new RegExp(escapeRegExp(alias), 'g');
      if (replaceRe.test(updated)) {
        updated = updated.replace(replaceRe, rule.targetTerm);
        fixedThisRule = true;
      }
    }

    // 2. Normalize spacing-split variant of the Myanmar target term (e.g., "ရှောင် ယန်" -> "ရှောင်ယန်")
    if (!fixedThisRule && rule.spacedVariantRegex) {
      rule.spacedVariantRegex.lastIndex = 0;
      if (rule.spacedVariantRegex.test(updated)) {
        rule.spacedVariantRegex.lastIndex = 0;
        updated = updated.replace(rule.spacedVariantRegex, rule.targetTerm);
        fixedThisRule = true;
      }
    }

    if (fixedThisRule) {
      fixes++;
    }
  }

  return { text: updated, fixes };
}

// ============================================================================
// Main Automatic Quality Post-Processor Entry Point
// ============================================================================

/**
 * Deterministic, zero-API-call subtitle quality post-processor that automatically enforces:
 * 1. Active Glossary term normalization when raw source terms or spaced variants slip through
 * 2. Smart grapheme-aware Burmese & Secondary 2-line wrapping (ignoring HTML/ASS styling tags)
 * 3. Strictly monotonic non-overlapping timestamps (`seg[i].start >= seg[i-1].end + 0.03s`)
 */
export function polishTranslatedSegments(
  segments: SubtitleSegment[],
  glossaryEntries: GlossaryEntry[] = [],
  options: QualityPolishOptions = {}
): QualityPolishResult {
  if (!Array.isArray(segments) || segments.length === 0) {
    return {
      segments: [],
      totalLines: 0,
      glossaryFixes: 0,
      burmeseWrapped: 0,
      secondaryWrapped: 0,
      overlapsFixed: 0,
    };
  }

  const maxBurmeseChars = options.maxBurmeseCharsPerLine ?? DEFAULT_MAX_BURMESE_CHARS;
  const maxSecondaryChars = options.maxSecondaryCharsPerLine ?? DEFAULT_MAX_SECONDARY_CHARS;
  const minGapSec = options.minGapSeconds ?? DEFAULT_MIN_GAP_SEC;
  const enforceTimestamps = options.enforceTimestamps ?? true;

  const compiledRules = compileGlossaryRules(glossaryEntries);

  let glossaryFixes = 0;
  let burmeseWrapped = 0;
  let secondaryWrapped = 0;
  let overlapsFixed = 0;

  const stripVisualBracketPrefix = (text: string): string =>
    text
      .replace(
        /^(?:\(\s*စာတန်း\s*\)|\[\s*စာတန်း\s*\]|【\s*စာတန်း\s*】|\[\s*on-?screen\s*\]|\(\s*on-?screen\s*\))\s*[:：\-–—]?\s*/gi,
        ''
      )
      .trim();

  const polished: SubtitleSegment[] = segments.map((seg) => {
    const nextSeg: SubtitleSegment = {
      ...seg,
      position: seg.position ? { ...seg.position } : undefined,
    };
    const isVisual = nextSeg.source === 'visual_ocr' || Boolean(nextSeg.isVisualOcr);

    // 1. Glossary Term Enforcement + Clean Prefix Removal + Stray HTML Cleanup + Smart Burmese Line Wrapping
    const polishBurmeseField = (raw: string | undefined, countWrap: boolean): string | undefined => {
      if (!raw || !raw.trim()) return raw;
      const deTagged = stripStrayHtmlTags(raw);
      if (!deTagged) return '';
      if (hasGluedMyanmarLatinHybrid(deTagged, glossaryEntries)) {
        return deTagged;
      }
      const cleanedRaw = isVisual ? stripVisualBracketPrefix(deTagged) : deTagged;
      const gRes = enforceGlossaryOnBurmeseText(seg.originalText, cleanedRaw, compiledRules);
      if (gRes.fixes > 0) glossaryFixes += gRes.fixes;
      const wrapped = smartWrapBurmeseLine(gRes.text, maxBurmeseChars);
      if (countWrap && wrapped !== gRes.text && wrapped.includes('\n') && !gRes.text.includes('\n')) {
        burmeseWrapped++;
      }
      return wrapped;
    };

    if (nextSeg.burmeseText && nextSeg.burmeseText.trim()) {
      nextSeg.burmeseText = polishBurmeseField(nextSeg.burmeseText, true) || '';
    }
    if (nextSeg.perfectBurmeseText && nextSeg.perfectBurmeseText.trim()) {
      nextSeg.perfectBurmeseText = polishBurmeseField(nextSeg.perfectBurmeseText, false);
    }
    if (nextSeg.slangBurmeseText && nextSeg.slangBurmeseText.trim()) {
      nextSeg.slangBurmeseText = polishBurmeseField(nextSeg.slangBurmeseText, false);
    }

    // 2. Smart Secondary Line Wrapping (English / Chinese)
    if (nextSeg.englishText && nextSeg.englishText.trim()) {
      const cleanedEn = isVisual ? stripVisualBracketPrefix(nextSeg.englishText) : nextSeg.englishText;
      const wrappedEn = smartWrapSecondaryLine(cleanedEn, maxSecondaryChars);
      if (wrappedEn !== cleanedEn && wrappedEn.includes('\n') && !cleanedEn.includes('\n')) {
        secondaryWrapped++;
      }
      nextSeg.englishText = wrappedEn;
    }
    if (nextSeg.chineseText && nextSeg.chineseText.trim()) {
      const cleanedZh = isVisual ? stripVisualBracketPrefix(nextSeg.chineseText) : nextSeg.chineseText;
      const wrappedZh = smartWrapSecondaryLine(cleanedZh, maxSecondaryChars);
      if (wrappedZh !== cleanedZh && wrappedZh.includes('\n') && !cleanedZh.includes('\n')) {
        secondaryWrapped++;
      }
      nextSeg.chineseText = wrappedZh;
    }

    return nextSeg;
  });

  // 3. Audio-Track Monotonic Timestamp Overlap & Minimum Linger Hygiene
  // Strictly applies non-overlap shifting ONLY to spoken `audio` segments.
  // Multiple simultaneous `visual_ocr` speech bubbles keep their exact overlapping timestamps
  // so Part 2B's spatial multi-caption stacking renders them together cleanly.
  if (enforceTimestamps) {
    const lingerMs = Math.max(
      100,
      Math.min(1200, Math.round(options.subtitleLingerMs ?? DEFAULT_SUBTITLE_LINGER_MS))
    );
    const lingerSec = lingerMs / 1000;
    const minHoldDurationSec = Math.max(0.75, Math.min(1.6, 0.55 + lingerSec));

    let prevAudio: SubtitleSegment | null = null;

    for (let i = 0; i < polished.length; i++) {
      const curr = polished[i];
      curr.startTime = Number(Math.max(0, Number(curr.startTime) || 0).toFixed(3));
      curr.endTime = Number(
        Math.max(curr.startTime + 0.15, Number(curr.endTime) || curr.startTime + 0.65).toFixed(3)
      );

      const isVisualTrack = curr.source === 'visual_ocr' || Boolean(curr.isVisualOcr);
      if (isVisualTrack) {
        // Preserve true simultaneous timestamps for on-screen visual speech bubbles
        continue;
      }

      if (prevAudio) {
        const minAllowedStart = Number((prevAudio.endTime + minGapSec).toFixed(3));
        if (curr.startTime < minAllowedStart) {
          overlapsFixed++;
          // Prefer trimming prevAudio.endTime slightly if it has generous duration (> 0.55s)
          const idealPrevEnd = Number((curr.startTime - minGapSec).toFixed(3));
          if (idealPrevEnd - prevAudio.startTime >= 0.55) {
            prevAudio.endTime = idealPrevEnd;
          } else {
            curr.startTime = minAllowedStart;
            if (curr.endTime < curr.startTime + 0.25) {
              curr.endTime = Number((curr.startTime + 0.25).toFixed(3));
            }
          }
        }
      }

      prevAudio = curr;
    }

    // Minimum linger hygiene pass for audio-track subtitles (helps .srt imports or very brief utterances
    // stay readable on screen without colliding with the next spoken subtitle)
    const audioTrackSegments = polished.filter(
      (s) => !(s.source === 'visual_ocr' || Boolean(s.isVisualOcr))
    );
    for (let i = 0; i < audioTrackSegments.length; i++) {
      const curr = audioTrackSegments[i];
      const next = audioTrackSegments[i + 1];
      const currentDur = curr.endTime - curr.startTime;
      if (currentDur < minHoldDurationSec) {
        const desiredEnd = curr.startTime + minHoldDurationSec;
        const maxAllowedEnd = next
          ? Math.max(curr.endTime, next.startTime - minGapSec)
          : desiredEnd;
        const extendedEnd = Math.min(desiredEnd, maxAllowedEnd);
        if (extendedEnd > curr.endTime + 0.01) {
          curr.endTime = Number(extendedEnd.toFixed(3));
        }
      }
    }
  }

  return {
    segments: polished,
    totalLines: polished.length,
    glossaryFixes,
    burmeseWrapped,
    secondaryWrapped,
    overlapsFixed,
  };
}
