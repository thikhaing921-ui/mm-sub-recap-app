import type { GeminiModelOption, WhisperModelOption } from '../types/subtitle';

/**
 * Centralized AI Model Roster (Single Source of Truth across Client & Server).
 * Phase 5C Zero-Clash 2-Platform Architecture (Gemini + Groq only):
 * - Stage 3 Translation / Recap: ['gemini-4-hydrogen', 'gemini-3.8-flash']
 * - Stage 2B Gemini Vision OCR: ['gemini-3.6-flash', 'gemini-3.5-flash-lite']
 * - Stage 2B Groq Vision Fallback: ['qwen/qwen3.8-27b']
 * - General Text (Chatbot / Glossary): Groq -> Gemini ['gemini-3.6-flash', 'gemini-3.5-flash-lite']
 */

export const GEMINI_TRANSLATE_PRIMARY_MODEL: GeminiModelOption = 'gemini-4-hydrogen';
export const GEMINI_TRANSLATE_LITE_FALLBACK_MODEL: GeminiModelOption = 'gemini-3.5-flash-lite';

export const GEMINI_QUALITY_TRANSLATE_MODELS: readonly GeminiModelOption[] = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
] as const;

export const STAGE3_GEMINI_TRANSLATE_MODELS: readonly GeminiModelOption[] = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
] as const;

export const STAGE3_GROQ_TRANSLATE_MODELS: readonly string[] = [
  'openai/gpt-oss-120b',
  'qwen/qwen3.8-27b',
] as const;

export const GEMINI_VISION_OCR_MODELS: readonly GeminiModelOption[] = [
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
] as const;

export const GEMINI_GENERAL_TEXT_MODELS: readonly GeminiModelOption[] = [
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
] as const;

export const GEMINI_FAST_FREE_MODELS: readonly GeminiModelOption[] = GEMINI_GENERAL_TEXT_MODELS;

export const ALL_GEMINI_MODELS: readonly GeminiModelOption[] = [
  ...GEMINI_QUALITY_TRANSLATE_MODELS,
  ...GEMINI_VISION_OCR_MODELS,
] as const;

export const GROQ_STT_MODELS: readonly WhisperModelOption[] = [
  'whisper-large-v3',
  'whisper-large-v3-turbo',
] as const;

export const GROQ_VISION_OCR_MODELS: readonly string[] = ['qwen/qwen3.8-27b'] as const;
export const GROQ_VISION_MODELS: readonly string[] = GROQ_VISION_OCR_MODELS;

export const GROQ_TEXT_MODELS: readonly string[] = [
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
] as const;

export function resolveSupportedGeminiModel(requestedModel?: string): GeminiModelOption {
  const clean = (requestedModel || '').trim();
  if (clean === 'gemini-3.1-flash-lite') {
    return GEMINI_TRANSLATE_LITE_FALLBACK_MODEL;
  }
  if ((ALL_GEMINI_MODELS as readonly string[]).includes(clean)) {
    return clean as GeminiModelOption;
  }
  return GEMINI_VISION_OCR_MODELS[0];
}

export function resolveSupportedGeminiTranslationModel(requestedModel?: string): GeminiModelOption {
  const clean = (requestedModel || '').trim();
  if ((GEMINI_QUALITY_TRANSLATE_MODELS as readonly string[]).includes(clean)) {
    return clean as GeminiModelOption;
  }
  return GEMINI_TRANSLATE_PRIMARY_MODEL;
}

export function resolveSupportedStage3GeminiTranslationModel(
  requestedModel?: string
): GeminiModelOption {
  const clean = (requestedModel || '').trim();
  if ((STAGE3_GEMINI_TRANSLATE_MODELS as readonly string[]).includes(clean)) {
    return clean as GeminiModelOption;
  }
  return GEMINI_TRANSLATE_PRIMARY_MODEL;
}

export function buildStage3GeminiModelChain(preferredModel?: string): GeminiModelOption[] {
  const primary = resolveSupportedStage3GeminiTranslationModel(preferredModel);
  return Array.from(new Set<GeminiModelOption>([primary, ...STAGE3_GEMINI_TRANSLATE_MODELS]));
}

export function buildGeminiQualityModelChain(preferredModel?: string): GeminiModelOption[] {
  const primary = resolveSupportedGeminiTranslationModel(preferredModel);
  return Array.from(new Set<GeminiModelOption>([primary, ...GEMINI_QUALITY_TRANSLATE_MODELS]));
}

export function buildGeminiVisionModelChain(preferredModel?: string): GeminiModelOption[] {
  const clean = (preferredModel || '').trim();
  const primary: GeminiModelOption = (GEMINI_VISION_OCR_MODELS as readonly string[]).includes(clean)
    ? (clean as GeminiModelOption)
    : GEMINI_VISION_OCR_MODELS[0];
  return Array.from(new Set<GeminiModelOption>([primary, ...GEMINI_VISION_OCR_MODELS]));
}
