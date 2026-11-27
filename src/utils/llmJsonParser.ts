export interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content:
    | string
    | Array<
        | { type: 'text'; text: string }
        | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } }
      >;
}

export interface TranslatedItemOutput {
  id: number;
  burmese: string;
  secondary?: string;
  english?: string;
  chinese?: string;
  slang?: string;
}

/**
 * Robust JSON array extractor for OpenAI-compatible LLM outputs (Groq, etc.).
 * Handles markdown code fences, `{ items: [...] }` or `{ entries: [...] }` wrappers,
 * and partial array recovery if trailing tokens were truncated.
 */
export function parseJsonArrayFromLlmText<T = unknown>(rawText: string): T[] {
  const cleaned = (rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const tryExtractArray = (parsed: unknown): T[] | null => {
    if (Array.isArray(parsed)) return parsed as T[];
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      for (const candidateKey of ['items', 'entries', 'subtitles', 'translations', 'data', 'results']) {
        if (Array.isArray(obj[candidateKey])) {
          return obj[candidateKey] as T[];
        }
      }
      for (const val of Object.values(obj)) {
        if (Array.isArray(val)) {
          return val as T[];
        }
      }
    }
    return null;
  };

  try {
    const direct = JSON.parse(cleaned);
    const extracted = tryExtractArray(direct);
    if (extracted) return extracted;
  } catch {
    // Attempt bracket slice extraction
  }

  const firstBracket = cleaned.indexOf('[');
  const lastBracket = cleaned.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    try {
      const sliced = JSON.parse(cleaned.slice(firstBracket, lastBracket + 1));
      if (Array.isArray(sliced)) return sliced as T[];
    } catch {
      // continue to last-brace recovery
    }
  }

  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBracket !== -1 && lastBrace > firstBracket) {
    try {
      const recovered = JSON.parse(`${cleaned.slice(firstBracket, lastBrace + 1)}]`);
      if (Array.isArray(recovered)) return recovered as T[];
    } catch {
      // fall through
    }
  }

  throw new Error('LLM returned malformed JSON array output.');
}

/**
 * Robust JSON object extractor for OpenAI-compatible LLM outputs (Groq, Gemini, etc.).
 */
export function parseJsonObjectFromLlmText<T extends Record<string, unknown> = Record<string, unknown>>(
  rawText: string
): T {
  const cleaned = (rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const tryExtractObject = (parsed: unknown): T | null => {
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as T;
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      for (const key of ['result', 'data', 'payload', 'promo', 'promoKit']) {
        const nested = obj[key];
        if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
          return nested as T;
        }
      }
    }
    return null;
  };

  try {
    const direct = JSON.parse(cleaned);
    const extracted = tryExtractObject(direct);
    if (extracted) return extracted;
  } catch {
    // brace slice below
  }

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const sliced = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      const extracted = tryExtractObject(sliced);
      if (extracted) return extracted;
    } catch {
      // fall through
    }
  }

  throw new Error('LLM returned malformed JSON object output.');
}