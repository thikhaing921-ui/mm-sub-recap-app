export const GITHUB_TOKEN_STORAGE = 'github_models_api_key';
export const GITHUB_TOKEN_POOL_STORAGE = 'github_models_api_key_pool_v1';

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

export function loadSavedGitHubTokenConfig(): {
  githubApiKey: string;
  githubApiKeyPool: string[];
} {
  let githubApiKey = '';
  let githubApiKeyPool: string[] = [];
  try {
    githubApiKey = (localStorage.getItem(GITHUB_TOKEN_STORAGE) || '').trim();
    const rawPool = localStorage.getItem(GITHUB_TOKEN_POOL_STORAGE);
    if (rawPool) {
      const parsed = JSON.parse(rawPool);
      if (Array.isArray(parsed)) {
        githubApiKeyPool = parsed
          .map((k) => (typeof k === 'string' ? k.trim() : ''))
          .filter(Boolean);
      }
    }
  } catch {
    // ignore storage errors
  }
  return { githubApiKey, githubApiKeyPool };
}

export function loadCandidateGitHubTokens(primaryKey = ''): string[] {
  const ordered: string[] = [];
  const add = (k?: string | null) => {
    const trimmed = (k || '').trim();
    if (trimmed && !ordered.includes(trimmed)) {
      ordered.push(trimmed);
    }
  };

  add(primaryKey);
  const { githubApiKey, githubApiKeyPool } = loadSavedGitHubTokenConfig();
  add(githubApiKey);
  for (const k of githubApiKeyPool) {
    add(k);
  }
  return ordered;
}

export function hasSavedGitHubToken(primaryKey = ''): boolean {
  return loadCandidateGitHubTokens(primaryKey).length > 0;
}

export function persistActiveGitHubToken(key: string): void {
  const clean = key.trim();
  if (!clean) return;
  try {
    localStorage.setItem(GITHUB_TOKEN_STORAGE, clean);
  } catch {
    // ignore storage errors
  }
}

/**
 * Robust JSON array extractor for OpenAI-compatible LLM outputs (GitHub Models / Groq).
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
