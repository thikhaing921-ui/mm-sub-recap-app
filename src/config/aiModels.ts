import type { GeminiModelOption, WhisperModelOption } from '../types/subtitle';

/**
 * Centralized AI Model Roster (Single Source of Truth across Client & Server).
 */

export const GEMINI_TRANSLATE_PRIMARY_MODEL: GeminiModelOption = 'gemini-4-hydrogen';
export const GEMINI_TRANSLATE_LITE_FALLBACK_MODEL: GeminiModelOption = 'gemini-3.5-flash-lite';

export const GEMINI_QUALITY_TRANSLATE_MODELS: readonly GeminiModelOption[] = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
] as const;

export const GEMINI_FAST_FREE_MODELS: readonly GeminiModelOption[] = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
] as const;

export const GROQ_STT_MODELS: readonly WhisperModelOption[] = [
  'whisper-large-v3',
  'whisper-large-v3-turbo',
] as const;

export const GROQ_VISION_MODELS: readonly string[] = ['qwen/qwen3.8-27b'] as const;

export const GROQ_TEXT_MODELS: readonly string[] = [
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
] as const;

export const GITHUB_VISION_MODELS: readonly string[] = [
  'openai/gpt-4.1-mini',
  'openai/gpt-4.1',
] as const;

export const GITHUB_TEXT_MODELS: readonly string[] = [
  'openai/gpt-4.1-mini',
  'openai/gpt-4.1',
] as const;

export function resolveSupportedGeminiModel(requestedModel?: string): GeminiModelOption {
  const clean = (requestedModel || '').trim();
  if (clean === 'gemini-3.1-flash-lite') {
    return GEMINI_TRANSLATE_LITE_FALLBACK_MODEL;
  }
  if ((GEMINI_QUALITY_TRANSLATE_MODELS as readonly string[]).includes(clean)) {
    return clean as GeminiModelOption;
  }
  return GEMINI_TRANSLATE_PRIMARY_MODEL;
}

export function buildGeminiQualityModelChain(preferredModel?: string): GeminiModelOption[] {
  const primary = resolveSupportedGeminiModel(preferredModel);
  return Array.from(new Set<GeminiModelOption>([primary, ...GEMINI_QUALITY_TRANSLATE_MODELS]));
}
