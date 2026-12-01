import { Router, Request, Response } from 'express';
import { ThinkingLevel, Type } from '@google/genai';
import { ALL_GEMINI_MODELS } from '../../src/config/aiModels.ts';
import {
  DEFAULT_SERVER_AI_TIMEOUT_MS,
  DEFAULT_SERVER_STT_TIMEOUT_MS,
  DEFAULT_SERVER_VISION_TIMEOUT_MS,
  GEMINI_QUALITY_TRANSLATE_MODELS,
  STAGE3_GEMINI_TRANSLATE_MODELS,
  GEMINI_VISION_OCR_MODELS,
  GROQ_TEXT_FREE_MODELS,
  GROQ_VISION_FREE_MODELS,
  TranslateRequestBody,
  buildGeminiCandidateClients,
  buildOrderedApiKeys,
  buildOrderedGeminiFastModels,
  cleanAndParseJsonArray,
  clearAllServerKeyHealth,
  clearServerKeyHealth,
  clearServerProviderKeyHealth,
  createGeminiClient,
  extractOpenAiCompatibleContent,
  GEMINI_ERROR_RPD,
  GEMINI_ERROR_RPM,
  generateJsonWithModelFallback,
  getGeminiKeyFingerprint,
  getProviderKeyFingerprint,
  isGeminiQuotaError,
  isGeminiServerOverloadError,
  isModelUnsupportedForKey,
  isPermanentModelNotFoundError,
  isRateLimitOrTransientGeminiError,
  isTimeoutErrorMessage,
  isZeroQuotaModelError,
  markModelUnsupportedForKey,
  markServerKeyDead,
  resolveSupportedModel,
  resolveSupportedStage3GeminiTranslationModel,
  resolveSupportedTranslationModel,
  withHardTimeout,
} from '../shared.ts';
import { readNativeAudioChunkBuffer } from '../services/nativeMediaHelper.ts';
import { transcribeGroqAudioViaCurl } from '../services/groqSttUpload.ts';

function parseOptionalPositiveHeader(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null || raw.trim() === '') return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function extractGroqLiveRateLimits(headers: Headers) {
  const limitRequests = parseOptionalPositiveHeader(headers, 'x-ratelimit-limit-requests');
  const remainingRequests = parseOptionalPositiveHeader(headers, 'x-ratelimit-remaining-requests');
  const resetRequests = headers.get('x-ratelimit-reset-requests')?.trim() || undefined;
  const limitTokens = parseOptionalPositiveHeader(headers, 'x-ratelimit-limit-tokens');
  const remainingTokens = parseOptionalPositiveHeader(headers, 'x-ratelimit-remaining-tokens');
  const resetTokens = headers.get('x-ratelimit-reset-tokens')?.trim() || undefined;
  const limitAudioSeconds = parseOptionalPositiveHeader(headers, 'x-ratelimit-limit-audio-seconds');
  const remainingAudioSeconds = parseOptionalPositiveHeader(headers, 'x-ratelimit-remaining-audio-seconds');
  const resetAudioSeconds = headers.get('x-ratelimit-reset-audio-seconds')?.trim() || undefined;
  const retryAfterSeconds = parseOptionalPositiveHeader(headers, 'retry-after');

  const hasAny =
    limitRequests !== undefined ||
    remainingRequests !== undefined ||
    limitTokens !== undefined ||
    remainingTokens !== undefined ||
    limitAudioSeconds !== undefined ||
    remainingAudioSeconds !== undefined;

  if (!hasAny) {
    return retryAfterSeconds !== undefined ? { retryAfterSeconds } : undefined;
  }

  return {
    limitRequests: limitRequests && limitRequests > 0 ? limitRequests : undefined,
    remainingRequests:
      limitRequests && limitRequests > 0 && remainingRequests !== undefined
        ? remainingRequests
        : undefined,
    resetRequests,
    limitTokens: limitTokens && limitTokens > 0 ? limitTokens : undefined,
    remainingTokens:
      limitTokens && limitTokens > 0 && remainingTokens !== undefined
        ? remainingTokens
        : undefined,
    resetTokens,
    limitAudioSeconds: limitAudioSeconds && limitAudioSeconds > 0 ? limitAudioSeconds : undefined,
    remainingAudioSeconds:
      limitAudioSeconds && limitAudioSeconds > 0 && remainingAudioSeconds !== undefined
        ? remainingAudioSeconds
        : undefined,
    resetAudioSeconds,
    retryAfterSeconds,
    fetchedAt: new Date().toISOString(),
  };
}

const IMAGE_DATA_URL_RE = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/;
const MAX_SINGLE_FRAME_B64_CHARS = 2_800_000; // ~2MB binary image cap per frame

function validateChatMessagesPayload(messages: unknown): Array<{ role: string; content: unknown }> | null {
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > 80) {
    return null;
  }
  const allowedRoles = new Set(['system', 'user', 'assistant']);
  const sanitized: Array<{ role: string; content: unknown }> = [];
  for (const item of messages) {
    if (!item || typeof item !== 'object') return null;
    const role = String((item as { role?: unknown }).role || '').trim();
    const content = (item as { content?: unknown }).content;
    if (!allowedRoles.has(role)) return null;
    if (typeof content === 'string') {
      sanitized.push({ role, content });
      continue;
    }
    if (Array.isArray(content)) {
      if (content.length === 0 || content.length > 30) return null;
      const cleanParts: Array<Record<string, unknown>> = [];
      for (const part of content) {
        if (!part || typeof part !== 'object') return null;
        const p = part as Record<string, unknown>;
        if (p.type === 'text' && typeof p.text === 'string') {
          cleanParts.push({ type: 'text', text: p.text });
        } else if (
          p.type === 'image_url' &&
          p.image_url &&
          typeof p.image_url === 'object' &&
          typeof (p.image_url as { url?: unknown }).url === 'string'
        ) {
          const rawUrl = (p.image_url as { url: string }).url.trim();
          if (rawUrl.length > MAX_SINGLE_FRAME_B64_CHARS || !IMAGE_DATA_URL_RE.test(rawUrl)) {
            return null;
          }
          const detailVal = (p.image_url as { detail?: unknown }).detail;
          const cleanDetail =
            detailVal === 'auto' || detailVal === 'low' || detailVal === 'high'
              ? detailVal
              : undefined;
          cleanParts.push({
            type: 'image_url',
            image_url: { url: rawUrl, ...(cleanDetail ? { detail: cleanDetail } : {}) },
          });
        } else {
          return null;
        }
      }
      sanitized.push({ role, content: cleanParts });
      continue;
    }
    return null;
  }
  return sanitized;
}

function buildGeminiRouteErrorBody(
  message: string,
  status: number,
  upstreamStatus?: number,
  reason?: string
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    error: message,
    upstreamStatus: upstreamStatus ?? status,
    ...(reason ? { reason } : {}),
  };
  if (status === 429 && message.includes(GEMINI_ERROR_RPM)) {
    body.errorCode = GEMINI_ERROR_RPM;
  } else if (message.includes(GEMINI_ERROR_RPD)) {
    body.errorCode = GEMINI_ERROR_RPD;
  }
  return body;
}

export function createGeminiRouter(): Router {
  const router = Router();

  // Strict BYOK policy: No default server API keys are used on behalf of the user.

  router.post('/api/gemini/translate', async (req: Request, res: Response) => {
    try {
      const {
        model,
        systemInstruction,
        promptContent,
        sourceLang,
        singleLanguageOnly,
        geminiApiKey,
        geminiApiKeyPool,
        pinnedApiKey,
        timeoutMs,
        maxModelAttempts,
      } = req.body as TranslateRequestBody;

      if (!promptContent || typeof promptContent !== 'string') {
        res.status(400).json({ error: 'promptContent is required.' });
        return;
      }

      const selectedModel = resolveSupportedStage3GeminiTranslationModel(model);
      const isEnglishSource = sourceLang === 'en';
      const safeTimeoutMs =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
          ? Math.max(5000, Math.min(120_000, Math.round(timeoutMs)))
          : 115_000;
      const safeMaxModels =
        typeof maxModelAttempts === 'number' && Number.isFinite(maxModelAttempts)
          ? Math.max(1, Math.min(STAGE3_GEMINI_TRANSLATE_MODELS.length, Math.round(maxModelAttempts)))
          : STAGE3_GEMINI_TRANSLATE_MODELS.length;

      const responseSchema = singleLanguageOnly
        ? {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.INTEGER },
                burmese: { type: Type.STRING },
              },
              required: ['id', 'burmese'],
            },
          }
        : {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.INTEGER },
                burmese: { type: Type.STRING },
                secondary: {
                  type: Type.STRING,
                  description: isEnglishSource ? 'Simplified Chinese' : 'Natural English',
                },
              },
              required: ['id', 'burmese', 'secondary'],
            },
          };

      const { response, modelUsed, keyIndexUsed } = await generateJsonWithModelFallback(
        selectedModel,
        promptContent,
        systemInstruction,
        responseSchema,
        geminiApiKey,
        geminiApiKeyPool,
        {
          pinnedApiKey,
          modelChain: STAGE3_GEMINI_TRANSLATE_MODELS,
          timeoutMs: safeTimeoutMs,
          maxModelAttempts: safeMaxModels,
          thinkingMode: 'minimal_translate',
          maxOutputTokens: 8192,
        }
      );

      const rawJson = (response.text ?? '[]').trim();
      let items: Array<{
        id: number;
        burmese: string;
        secondary?: string;
        english?: string;
        chinese?: string;
        slang?: string;
      }> = [];
      try {
        items = cleanAndParseJsonArray(rawJson);
      } catch {
        res.status(502).json({
          error: 'Gemini returned malformed JSON output.',
          upstreamStatus: 502,
          reason: 'gemini_malformed_json',
          modelUsed,
          raw: rawJson.slice(0, 600),
        });
        return;
      }

      const rawUsage = (response as { usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number } })
        ?.usageMetadata;
      const usageMetadata = rawUsage
        ? {
            promptTokenCount: Number(rawUsage.promptTokenCount) || 0,
            candidatesTokenCount: Number(rawUsage.candidatesTokenCount) || 0,
            totalTokenCount: Number(rawUsage.totalTokenCount) || 0,
          }
        : undefined;

      res.json({ items, modelUsed, keyIndexUsed, usageMetadata });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const lowerMsg = message.toLowerCase();
      const numericStatus = (() => {
        if (!err || typeof err !== 'object') return undefined;
        const rec = err as { status?: unknown; statusCode?: unknown; code?: unknown };
        for (const value of [rec.status, rec.statusCode, rec.code]) {
          const parsed = typeof value === 'number' ? value : Number(value);
          if (
            parsed === 400 ||
            parsed === 401 ||
            parsed === 403 ||
            parsed === 404 ||
            parsed === 429 ||
            parsed === 500 ||
            parsed === 502 ||
            parsed === 503 ||
            parsed === 504
          ) {
            return parsed;
          }
        }
        return undefined;
      })();

      const isNetworkError =
        lowerMsg.includes('fetch failed') ||
        lowerMsg.includes('econnreset') ||
        lowerMsg.includes('etimedout') ||
        lowerMsg.includes('econnrefused') ||
        lowerMsg.includes('enotfound') ||
        lowerMsg.includes('eai_again') ||
        lowerMsg.includes('socket hang up') ||
        lowerMsg.includes('network');

      let status = 500;
      let reason = 'gemini_internal_or_unknown_error';

      if (
        numericStatus === 503 ||
        (isGeminiServerOverloadError(message) &&
          !message.includes('429') &&
          !message.includes('RESOURCE_EXHAUSTED'))
      ) {
        status = 503;
        reason = 'gemini_503_high_demand';
      } else if (isTimeoutErrorMessage(message) || numericStatus === 504) {
        status = 504;
        reason = 'gemini_504_timeout';
      } else if (
        numericStatus === 429 ||
        message.includes('429') ||
        message.includes('RESOURCE_EXHAUSTED')
      ) {
        status = 429;
        reason = message.includes(GEMINI_ERROR_RPD)
          ? 'gemini_429_rpd_exhausted'
          : 'gemini_429_rate_limit';
      } else if (
        numericStatus === 401 ||
        numericStatus === 403 ||
        message.includes('403') ||
        message.includes('PERMISSION_DENIED') ||
        message.includes('API_KEY_INVALID')
      ) {
        status = numericStatus === 401 ? 401 : 403;
        reason = 'gemini_auth_or_permission_denied';
      } else if (
        numericStatus === 404 ||
        message.includes('404') ||
        message.includes('NOT_FOUND')
      ) {
        status = 404;
        reason = 'gemini_404_model_or_resource_not_found';
      } else if (
        numericStatus === 400 ||
        message.includes('400') ||
        message.includes('INVALID_ARGUMENT') ||
        lowerMsg.includes('bad request')
      ) {
        status = 400;
        reason = 'gemini_400_bad_request';
      } else if (
        numericStatus === 502 ||
        message.includes('502') ||
        lowerMsg.includes('bad gateway')
      ) {
        status = 502;
        reason = 'gemini_502_bad_gateway';
      } else if (isNetworkError) {
        status = 502;
        reason = 'upstream_network_error';
      } else if (
        numericStatus === 500 ||
        message.includes('500') ||
        message.includes('INTERNAL')
      ) {
        status = 500;
        reason = 'gemini_500_internal_error';
      }

      res
        .status(status)
        .json(buildGeminiRouteErrorBody(message, status, numericStatus ?? status, reason));
    }
  });

  router.post('/api/gemini/chat', async (req: Request, res: Response) => {
    try {
      const {
        model,
        modelChain,
        systemInstruction,
        history,
        message,
        geminiApiKey,
        geminiApiKeyPool,
        pinnedApiKey,
        timeoutMs,
        maxModelAttempts,
        responseFormat,
        maxOutputTokens,
      } = req.body as {
        model?: string;
        modelChain?: string[];
        systemInstruction?: string;
        history?: Array<{ role: 'user' | 'model'; text: string }>;
        message?: string;
        geminiApiKey?: string;
        geminiApiKeyPool?: string[];
        pinnedApiKey?: string;
        timeoutMs?: number;
        maxModelAttempts?: number;
        responseFormat?: 'json_object' | 'text';
        maxOutputTokens?: number;
      };

      if (!message || typeof message !== 'string' || !message.trim()) {
        res.status(400).json({ error: 'message is required.' });
        return;
      }

      const clients = buildGeminiCandidateClients(geminiApiKey, geminiApiKeyPool, pinnedApiKey);
      const safeTimeoutMs =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
          ? Math.max(5000, Math.min(95_000, Math.round(timeoutMs)))
          : DEFAULT_SERVER_AI_TIMEOUT_MS;
      const whitelistedChain = Array.isArray(modelChain)
        ? Array.from(
            new Set(
              modelChain
                .map((m) => (typeof m === 'string' ? m.trim() : ''))
                .filter((m) => m && (ALL_GEMINI_MODELS as readonly string[]).includes(m))
            )
          )
        : [];
      const safeMaxModels =
        typeof maxModelAttempts === 'number' && Number.isFinite(maxModelAttempts)
          ? Math.max(1, Math.min(3, Math.round(maxModelAttempts)))
          : whitelistedChain.length > 0
          ? whitelistedChain.length
          : 2;
      const fallbackModels =
        whitelistedChain.length > 0
          ? whitelistedChain.slice(0, safeMaxModels)
          : buildOrderedGeminiFastModels(model, safeMaxModels);
      const safeMaxOutputTokens =
        typeof maxOutputTokens === 'number' && Number.isFinite(maxOutputTokens)
          ? Math.max(128, Math.min(8192, Math.round(maxOutputTokens)))
          : undefined;

      const formattedHistory = Array.isArray(history)
        ? history
            .filter(
              (h) =>
                h &&
                (h.role === 'user' || h.role === 'model') &&
                typeof h.text === 'string' &&
                h.text.trim() !== ''
            )
            .map((h) => ({
              role: h.role,
              parts: [{ text: h.text }],
            }))
        : [];

      let replyText = '';
      let usedModel = fallbackModels[0];
      let usedKeyIdx = 0;
      let chatUsageMetadata:
        | { promptTokenCount: number; candidatesTokenCount: number; totalTokenCount: number }
        | undefined;
      let lastError: unknown = null;

      outerLoop: for (let cIdx = 0; cIdx < clients.length; cIdx++) {
        const { client, keyFingerprint } = clients[cIdx];
        for (let i = 0; i < fallbackModels.length; i++) {
          const modelName = fallbackModels[i];
          if (isModelUnsupportedForKey(keyFingerprint, modelName)) {
            continue;
          }

          const isGemini4 = modelName.startsWith('gemini-4-');
          const thinkingVariants: Array<'budget_zero' | 'minimal' | 'level_low' | 'omitted'> =
            isGemini4
              ? ['level_low', 'omitted']
              : ['budget_zero', 'minimal', 'omitted'];
          for (let vIdx = 0; vIdx < thinkingVariants.length; vIdx++) {
            const variant = thinkingVariants[vIdx];
            try {
              const thinkingPatch =
                variant === 'budget_zero'
                  ? { thinkingConfig: { thinkingBudget: 0 } }
                  : variant === 'minimal'
                  ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } }
                  : variant === 'level_low'
                  ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                  : {};
              const chat = client.chats.create({
                model: modelName,
                history: formattedHistory,
                config: {
                  systemInstruction:
                    systemInstruction ||
                    'You are an expert Myanmar (Burmese) and English subtitle localization director, Donghua/Wuxia terminology specialist, and Myanmar Slang consultant.',
                  ...(responseFormat === 'json_object'
                    ? { responseMimeType: 'application/json' }
                    : {}),
                  ...(safeMaxOutputTokens ? { maxOutputTokens: safeMaxOutputTokens } : {}),
                  ...thinkingPatch,
                },
              });

              const response = await withHardTimeout(
                chat.sendMessage({
                  message: message.trim(),
                }),
                safeTimeoutMs,
                `Gemini Chat (${modelName})`
              );

              replyText = (response.text ?? '').trim();
              usedModel = modelName;
              usedKeyIdx = cIdx;
              const rawUsage = (response as { usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number } })
                ?.usageMetadata;
              if (rawUsage) {
                chatUsageMetadata = {
                  promptTokenCount: Number(rawUsage.promptTokenCount) || 0,
                  candidatesTokenCount: Number(rawUsage.candidatesTokenCount) || 0,
                  totalTokenCount: Number(rawUsage.totalTokenCount) || 0,
                };
              }
              break outerLoop;
            } catch (err: unknown) {
              lastError = err;
              const msg = err instanceof Error ? err.message : String(err);

              const isKeyInvalid =
                msg.includes('API_KEY_INVALID') ||
                msg.includes('API key not valid') ||
                msg.includes('403') ||
                msg.includes('PERMISSION_DENIED');

              if (isKeyInvalid) {
                // Skip remaining models for this invalid key and move to the next key in the pool
                continue outerLoop;
              }

              if (isPermanentModelNotFoundError(msg)) {
                markModelUnsupportedForKey(keyFingerprint, modelName);
                break;
              }

              const isThinkingRejected =
                msg.toLowerCase().includes('thinking') || msg.includes('INVALID_ARGUMENT');

              if (isThinkingRejected && vIdx < thinkingVariants.length - 1) {
                continue;
              }

              const canFallback =
                isTimeoutErrorMessage(msg) ||
                isRateLimitOrTransientGeminiError(msg) ||
                isThinkingRejected;

              if (!canFallback && cIdx === clients.length - 1 && i === fallbackModels.length - 1) {
                throw err;
              }
              break;
            }
          }
        }
      }

      if (!replyText && lastError) {
        throw lastError;
      }
      if (!replyText) {
        throw new Error('No supported Gemini model responded for the provided API key(s).');
      }

      res.json({
        reply: replyText,
        modelUsed: usedModel,
        keyIndexUsed: usedKeyIdx,
        usageMetadata: chatUsageMetadata,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const status = isTimeoutErrorMessage(message)
        ? 504
        : message.includes('429') || message.includes('RESOURCE_EXHAUSTED')
        ? 429
        : message.includes('403') || message.includes('PERMISSION_DENIED') || message.includes('API_KEY_INVALID')
        ? 403
        : message.includes('404') || message.includes('NOT_FOUND')
        ? 404
        : 500;
      res.status(status).json(buildGeminiRouteErrorBody(message, status));
    }
  });

  // ============================================================================
  // Server-Side Groq Whisper Proxy & Zero-Cost Live API Key Verification
  // Reads real `x-ratelimit-*` headers without browser CORS stripping
  // ============================================================================

  router.post('/api/groq/transcribe', async (req: Request, res: Response) => {
    let safeTimeoutMs = DEFAULT_SERVER_STT_TIMEOUT_MS;
    try {
      const {
        audioBase64,
        filename = 'chunk.mp3',
        mimeType = 'audio/mpeg',
        model = 'whisper-large-v3-turbo',
        language,
        prompt,
        temperature,
        groqApiKey,
        timeoutMs,
        nativeAudioJobId,
        nativeChunkIndex,
      } = req.body as {
        audioBase64?: string;
        filename?: string;
        mimeType?: string;
        model?: string;
        language?: string;
        prompt?: string;
        temperature?: string | number;
        groqApiKey?: string;
        timeoutMs?: number;
        nativeAudioJobId?: string;
        nativeChunkIndex?: number;
      };

      const cleanKey = (groqApiKey || '').trim();
      if (!cleanKey) {
        res.status(400).json({ error: 'groqApiKey is required.' });
        return;
      }

      safeTimeoutMs =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
          ? Math.max(10_000, Math.min(55_000, Math.round(timeoutMs)))
          : DEFAULT_SERVER_STT_TIMEOUT_MS;

      let audioBuffer: Buffer | null = null;
      const cleanJobId =
        typeof nativeAudioJobId === 'string' ? nativeAudioJobId.trim() : '';
      const chunkIdx = Number(nativeChunkIndex);
      if (cleanJobId && Number.isInteger(chunkIdx) && chunkIdx >= 0) {
        audioBuffer = readNativeAudioChunkBuffer(cleanJobId, chunkIdx);
        if (!audioBuffer) {
          if (audioBase64 && typeof audioBase64 === 'string') {
            audioBuffer = Buffer.from(audioBase64, 'base64');
          } else {
            res.status(400).json({
              error:
                'GROQ_STT_NATIVE_CHUNK_MISSING: extracted MP3 chunk is not on server disk. Re-extract audio or retry with base64 payload.',
            });
            return;
          }
        }
      }
      if (!audioBuffer) {
        if (!audioBase64 || typeof audioBase64 !== 'string') {
          res.status(400).json({ error: 'audioBase64 is required.' });
          return;
        }
        audioBuffer = Buffer.from(audioBase64, 'base64');
      }

      if (audioBuffer.length < 1024) {
        res.status(400).json({
          error: `Audio payload too small for Whisper (${audioBuffer.length} bytes). Re-extract audio chunks.`,
        });
        return;
      }

      const parsedTemp = Number(temperature);
      const safeTempStr =
        temperature !== undefined && Number.isFinite(parsedTemp) && parsedTemp >= 0 && parsedTemp <= 1
          ? String(parsedTemp)
          : '0';
      const cleanLang = typeof language === 'string' ? language.trim().toLowerCase() : '';
      const safeFilename =
        typeof filename === 'string' && filename.trim() ? filename.trim() : 'chunk.mp3';

      const curlResult = await transcribeGroqAudioViaCurl({
        audioBuffer,
        filename: safeFilename,
        model: String(model || 'whisper-large-v3'),
        apiKey: cleanKey,
        temperature: safeTempStr,
        language: cleanLang,
        prompt: typeof prompt === 'string' ? prompt : undefined,
        timeoutMs: safeTimeoutMs,
      });

      if (!curlResult.ok) {
        res.status(curlResult.status).json({
          error: curlResult.bodyText || `Groq Whisper HTTP ${curlResult.status}`,
        });
        return;
      }

      let data: {
        segments?: Array<{ id: number; start: number; end: number; text: string }>;
        text?: string;
      } = {};
      try {
        data = JSON.parse(curlResult.bodyText) as typeof data;
      } catch {
        res.status(502).json({
          error: 'Groq Whisper returned non-JSON response.',
        });
        return;
      }

      res.json({
        segments: data.segments ?? [],
        text: data.text ?? '',
      });
    } catch (err: unknown) {
      const errSnippet = (err instanceof Error ? err.message : String(err)).slice(0, 160);
      const isTimeout = /timed out|ETIMEDOUT|timeout/i.test(errSnippet);
      res.status(isTimeout ? 504 : 500).json({
        error: isTimeout
          ? `SERVER_TIMEOUT: Groq Whisper transcription timed out after ${Math.round(
              safeTimeoutMs / 1000
            )}s.`
          : err instanceof Error
          ? err.message
          : String(err),
      });
    }
  });

  // ============================================================================
  // Server-Side Groq Free Vision / Text Chat Completions Proxy
  // Supports Qwen 3.8 Multimodal Vision (`image_url` + `json_object`) & Free Text
  // ============================================================================

  router.post('/api/groq/chat', async (req: Request, res: Response) => {
    try {
      const {
        messages,
        mode = 'text',
        models,
        strictModels = false,
        timeoutMs,
        maxModelAttempts,
        responseFormat,
        temperature,
        maxTokens,
        groqApiKey,
        groqApiKeyPool,
        pinnedApiKey,
      } = req.body as {
        messages?: unknown;
        mode?: 'text' | 'vision';
        models?: string[];
        strictModels?: boolean;
        timeoutMs?: number;
        maxModelAttempts?: number;
        responseFormat?: 'json_object' | 'text';
        temperature?: number;
        maxTokens?: number;
        groqApiKey?: string;
        groqApiKeyPool?: string[];
        pinnedApiKey?: string;
      };

      const sanitizedMessages = validateChatMessagesPayload(messages);
      if (!sanitizedMessages) {
        res.status(400).json({ error: 'Valid non-empty messages array is required.' });
        return;
      }

      const orderedKeys = buildOrderedApiKeys(groqApiKey, groqApiKeyPool, 20, pinnedApiKey);
      if (orderedKeys.length === 0) {
        res.status(400).json({
          error:
            'မိမိကိုယ်ပိုင် Groq API Key ထည့်သွင်းရန် လိုအပ်ပါသည် — Settings တွင် Groq API Key (gsk_...) ကို ထည့်သွင်းပါ။',
        });
        return;
      }

      const defaultGroqChain =
        mode === 'vision' ? [...GROQ_VISION_FREE_MODELS] : [...GROQ_TEXT_FREE_MODELS];
      const allowedGroqSet = new Set([
        ...GROQ_TEXT_FREE_MODELS,
        ...GROQ_VISION_FREE_MODELS,
      ]);
      const requestedModels = Array.isArray(models)
        ? models
            .map((m) => (typeof m === 'string' ? m.trim() : ''))
            .filter((m) => m && allowedGroqSet.has(m))
        : [];
      const safeMaxModels =
        typeof maxModelAttempts === 'number' && Number.isFinite(maxModelAttempts)
          ? Math.max(1, Math.min(3, Math.round(maxModelAttempts)))
          : 3;
      const mergedGroqModels =
        strictModels && requestedModels.length > 0
          ? Array.from(new Set(requestedModels))
          : Array.from(new Set([...requestedModels, ...defaultGroqChain]));
      const candidateModels = mergedGroqModels.slice(0, safeMaxModels);

      const safeTemp =
        typeof temperature === 'number' && Number.isFinite(temperature)
          ? Math.max(0, Math.min(2, temperature))
          : mode === 'vision'
          ? 0.1
          : 0.3;
      const safeMaxTokens =
        typeof maxTokens === 'number' && Number.isFinite(maxTokens)
          ? Math.max(64, Math.min(16384, Math.round(maxTokens)))
          : undefined;
      const maxAllowedTimeoutMs = mode === 'vision' ? DEFAULT_SERVER_VISION_TIMEOUT_MS : 120_000;
      const defaultModeTimeoutMs =
        mode === 'vision' ? DEFAULT_SERVER_VISION_TIMEOUT_MS : DEFAULT_SERVER_AI_TIMEOUT_MS;
      const safeTimeoutMs =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
          ? Math.max(5000, Math.min(maxAllowedTimeoutMs, Math.round(timeoutMs)))
          : defaultModeTimeoutMs;

      const deadKeyIndices = new Set<number>();
      let lastStatus = 500;
      let lastErrorText = 'Groq chat completion failed across all models and keys.';
      let lastRateLimits: ReturnType<typeof extractGroqLiveRateLimits>;
      let sawRateLimit = false;

      for (const candidateModel of candidateModels) {
        const isQwen38 = candidateModel === 'qwen/qwen3.8-27b';
        const rateLimitedKeyIndices = new Set<number>();

        for (let keyIdx = 0; keyIdx < orderedKeys.length; keyIdx++) {
          if (deadKeyIndices.has(keyIdx) || rateLimitedKeyIndices.has(keyIdx)) {
            continue;
          }
          const currentKey = orderedKeys[keyIdx];
          const keyFp = getProviderKeyFingerprint('groq', currentKey);
          if (isModelUnsupportedForKey(keyFp, candidateModel)) {
            continue;
          }

          // For qwen/qwen3.8-27b, prefer reasoning_effort: "none" + json_object; gracefully step down on HTTP 400.
          const attemptConfigs: Array<{ useJsonObject: boolean; disableReasoning: boolean }> =
            responseFormat === 'json_object'
              ? [
                  { useJsonObject: true, disableReasoning: isQwen38 },
                  ...(isQwen38 ? [{ useJsonObject: true, disableReasoning: false }] : []),
                  { useJsonObject: false, disableReasoning: isQwen38 },
                  ...(isQwen38 ? [{ useJsonObject: false, disableReasoning: false }] : []),
                ]
              : [
                  { useJsonObject: false, disableReasoning: isQwen38 },
                  ...(isQwen38 ? [{ useJsonObject: false, disableReasoning: false }] : []),
                ];

          let advanceToNextKey = false;
          let advanceToNextModel = false;

          for (let cfgIdx = 0; cfgIdx < attemptConfigs.length; cfgIdx++) {
            const { useJsonObject, disableReasoning } = attemptConfigs[cfgIdx];
            const upstreamController = new AbortController();
            const timeoutHandle = setTimeout(() => upstreamController.abort(), safeTimeoutMs);
            try {
              const payload: Record<string, unknown> = {
                model: candidateModel,
                messages: sanitizedMessages,
                temperature: safeTemp,
                ...(safeMaxTokens ? { max_tokens: safeMaxTokens } : {}),
                ...(useJsonObject ? { response_format: { type: 'json_object' } } : {}),
                ...(disableReasoning ? { reasoning_effort: 'none' } : {}),
              };

              const upstream = await fetch('https://api.groq.com/openai/v1/chat/completions', {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${currentKey}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify(payload),
                signal: upstreamController.signal,
              });

              const rateLimits = extractGroqLiveRateLimits(upstream.headers);
              if (rateLimits) {
                lastRateLimits = rateLimits;
              }

              const rawBody = await upstream.text();

              if (upstream.ok) {
                let parsedJson: unknown = {};
                try {
                  parsedJson = JSON.parse(rawBody);
                } catch {
                  lastStatus = 502;
                  lastErrorText = 'Groq returned malformed JSON response.';
                  rateLimitedKeyIndices.add(keyIdx);
                  advanceToNextKey = true;
                  break;
                }

                const { content, usageMetadata } = extractOpenAiCompatibleContent(parsedJson);
                if (!content) {
                  lastStatus = 502;
                  lastErrorText = `Groq model ${candidateModel} returned empty content.`;
                  rateLimitedKeyIndices.add(keyIdx);
                  advanceToNextKey = true;
                  break;
                }

                res.json({
                  content,
                  modelUsed: candidateModel,
                  keyIndexUsed: keyIdx,
                  usageMetadata,
                  rateLimits,
                });
                return;
              }

              lastStatus = upstream.status;
              lastErrorText = rawBody.slice(0, 500) || `Groq Chat HTTP ${upstream.status}`;
              const lowerErr = lastErrorText.toLowerCase();

              if (upstream.status === 401 || upstream.status === 403) {
                deadKeyIndices.add(keyIdx);
                advanceToNextKey = true;
                break;
              }

              if (
                upstream.status === 429 ||
                lowerErr.includes('rate_limit') ||
                lowerErr.includes('rate limit')
              ) {
                sawRateLimit = true;
                rateLimitedKeyIndices.add(keyIdx);
                advanceToNextKey = true;
                break;
              }

              if (upstream.status === 400 && cfgIdx < attemptConfigs.length - 1) {
                continue;
              }

              if (upstream.status === 413) {
                rateLimitedKeyIndices.add(keyIdx);
                advanceToNextKey = true;
                break;
              }

              if (
                upstream.status === 404 ||
                lowerErr.includes('model_not_found') ||
                lowerErr.includes('decommissioned') ||
                lowerErr.includes('does not exist')
              ) {
                markModelUnsupportedForKey(keyFp, candidateModel);
                advanceToNextModel = true;
                break;
              }

              rateLimitedKeyIndices.add(keyIdx);
              advanceToNextKey = true;
              break;
            } catch (fetchErr) {
              const isAbortTimeout =
                upstreamController.signal.aborted ||
                (fetchErr instanceof Error && fetchErr.name === 'AbortError');
              lastStatus = isAbortTimeout ? 504 : 502;
              lastErrorText = isAbortTimeout
                ? `SERVER_TIMEOUT: Groq upstream (${candidateModel}) timed out after ${Math.round(
                    safeTimeoutMs / 1000
                  )}s.`
                : fetchErr instanceof Error
                ? fetchErr.message
                : String(fetchErr);
              rateLimitedKeyIndices.add(keyIdx);
              advanceToNextKey = true;
              break;
            } finally {
              clearTimeout(timeoutHandle);
            }
          }

          if (deadKeyIndices.size >= orderedKeys.length) {
            res.status(403).json({
              error: lastErrorText,
              upstreamStatus: lastStatus,
              rateLimited: false,
              rateLimits: lastRateLimits,
            });
            return;
          }
          if (advanceToNextKey) {
            continue;
          }
          if (advanceToNextModel) {
            break;
          }
        }
      }

      const finalStatus = sawRateLimit
        ? 429
        : lastStatus >= 400 && lastStatus < 600
        ? lastStatus
        : 500;
      res.status(finalStatus).json({
        error: lastErrorText,
        upstreamStatus: finalStatus,
        rateLimited: sawRateLimit,
        rateLimits: lastRateLimits,
      });
    } catch (err: unknown) {
      res.status(500).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // ============================================================================
  // Live API Key Pool Verification (Gemini + Groq — Split-Bucket 2-Platform)
  // ============================================================================

  router.post('/api/quota/verify-keys', async (req: Request, res: Response) => {
    try {
      const {
        geminiApiKey,
        geminiApiKeyPool,
        groqApiKey,
        groqApiKeyPool,
        probeFreeTier = true,
      } = req.body as {
        geminiApiKey?: string;
        geminiApiKeyPool?: string[];
        groqApiKey?: string;
        groqApiKeyPool?: string[];
        probeFreeTier?: boolean;
      };

      type ModelProbeStatus =
        | 'ready'
        | 'quota_429'
        | 'server_503'
        | 'no_free_tier_403'
        | 'limit_0'
        | 'invalid_key'
        | 'error';

      type KeyVerifyItem = {
        keyIndex: number;
        status: 'ready' | 'invalid_key' | 'cooldown_429' | 'busy' | 'error';
        message: string;
        freeTierEligible?: boolean;
        freeTierDetail?: string;
        modelStatuses?: Record<string, ModelProbeStatus>;
        availableQualityModels?: string[];
        rateLimits?: ReturnType<typeof extractGroqLiveRateLimits>;
      };

      const TRACKED_GEMINI_MODELS: readonly string[] = [
        ...GEMINI_QUALITY_TRANSLATE_MODELS,
        ...GEMINI_VISION_OCR_MODELS,
      ];

      const result: {
        gemini?: KeyVerifyItem;
        groq?: KeyVerifyItem;
        geminiPool?: KeyVerifyItem[];
        groqPool?: KeyVerifyItem[];
      } = {};

      const probeGeminiModel = async (
        client: ReturnType<typeof createGeminiClient>,
        modelName: string
      ): Promise<{ status: ModelProbeStatus; detail?: string }> => {
        try {
          await withHardTimeout(
            client.models.generateContent({
              model: modelName,
              contents: 'OK',
              config: {
                maxOutputTokens: 2,
              },
            }),
            10_000,
            `Verify ${modelName}`
          );
          return { status: 'ready' };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const lower = msg.toLowerCase();
          if (
            msg.includes('403') ||
            msg.includes('PERMISSION_DENIED') ||
            lower.includes('free tier is not available')
          ) {
            return { status: 'no_free_tier_403', detail: msg.slice(0, 140) };
          }
          if (msg.includes('API_KEY_INVALID') || lower.includes('api key not valid') || msg.includes('401')) {
            return { status: 'invalid_key', detail: msg.slice(0, 140) };
          }
          if (isZeroQuotaModelError(msg)) {
            return { status: 'limit_0', detail: msg.slice(0, 140) };
          }
          if (isGeminiQuotaError(msg)) {
            return { status: 'quota_429', detail: msg.slice(0, 140) };
          }
          if (isGeminiServerOverloadError(msg)) {
            return { status: 'server_503', detail: msg.slice(0, 140) };
          }
          return { status: 'error', detail: msg.slice(0, 140) };
        }
      };

      const verifySingleGemini = async (key: string, keyIndex: number): Promise<KeyVerifyItem> => {
        const keyFp = getGeminiKeyFingerprint(key);
        try {
          // Step 1: Zero-cost live models discovery (API key passed via header, never URL query)
          const gResp = await fetch(
            'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100',
            {
              method: 'GET',
              headers: {
                'x-goog-api-key': key,
              },
            }
          );
          if (!gResp.ok) {
            if (gResp.status === 429) {
              return {
                keyIndex,
                status: 'cooldown_429',
                freeTierEligible: true,
                freeTierDetail: 'HTTP 429 Quota/Rate-Limit ထိနေသည်',
                message: 'Gemini HTTP 429 Rate Limit ထိနေပါသည်။',
              };
            }
            if (gResp.status === 400 || gResp.status === 401 || gResp.status === 403) {
              markServerKeyDead('gemini', keyFp);
              return {
                keyIndex,
                status: 'invalid_key',
                freeTierEligible: false,
                freeTierDetail: `Key မမှန်ပါ သို့မဟုတ် ပိတ်ထားသည် (HTTP ${gResp.status})`,
                message: `Gemini Key မမှန်ပါ (HTTP ${gResp.status})။`,
              };
            }
            return { keyIndex, status: 'error', message: `Gemini HTTP ${gResp.status}` };
          }

          let availableQualityModels: string[] = [];
          try {
            const body = (await gResp.json()) as {
              models?: Array<{
                name?: string;
                supportedGenerationMethods?: string[];
              }>;
            };
            const liveGenerateContentIds = new Set<string>(
              (Array.isArray(body.models) ? body.models : [])
                .filter(
                  (m) =>
                    typeof m?.name === 'string' &&
                    Array.isArray(m.supportedGenerationMethods) &&
                    m.supportedGenerationMethods.includes('generateContent')
                )
                .map((m) => m.name!.replace(/^models\//i, '').trim())
            );
            availableQualityModels = TRACKED_GEMINI_MODELS.filter((id) =>
              liveGenerateContentIds.has(id)
            );
          } catch {
            // Keep empty list if body parsing fails
          }

          if (!probeFreeTier) {
            return {
              keyIndex,
              status: 'ready',
              freeTierEligible: true,
              freeTierDetail:
                availableQualityModels.length > 0
                  ? availableQualityModels.join(', ')
                  : 'Models list OK',
              message: `Gemini API Key မှန်ကန်ပြီး အသင့်ဖြစ်နေပါသည်။`,
              availableQualityModels,
            };
          }

          // Step 2: Real Free-Tier generateContent micro-probe across all 4 active Gemini models
          // Detects hidden HTTP 403 ("free tier is not available for this project"), limit:0, and per-model RPD!
          const client = createGeminiClient(key);
          const modelStatuses: Record<string, ModelProbeStatus> = {};
          const sleepMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

          for (let mIdx = 0; mIdx < TRACKED_GEMINI_MODELS.length; mIdx++) {
            const candidateModel = TRACKED_GEMINI_MODELS[mIdx];
            const probe = await probeGeminiModel(client, candidateModel);
            modelStatuses[candidateModel] = probe.status;

            if (probe.status === 'no_free_tier_403') {
              markServerKeyDead('gemini', keyFp);
              return {
                keyIndex,
                status: 'invalid_key',
                freeTierEligible: false,
                freeTierDetail: 'Free Tier သုံးခွင့်မရှိသော Project (HTTP 403 — Key လဲရန်)',
                modelStatuses,
                availableQualityModels,
                message:
                  'HTTP 403: ဤ Key ၏ Project တွင် Gemini Free Tier သုံးခွင့်မရှိပါ (AI Studio တွင် Project အသစ်ဖြင့် Key ထုတ်ပါ)။',
              };
            }
            if (probe.status === 'invalid_key') {
              markServerKeyDead('gemini', keyFp);
              return {
                keyIndex,
                status: 'invalid_key',
                freeTierEligible: false,
                freeTierDetail: 'API Key မမှန်ပါ (Invalid)',
                modelStatuses,
                availableQualityModels,
                message: 'Gemini API Key မမှန်ပါ။',
              };
            }

            if (mIdx < TRACKED_GEMINI_MODELS.length - 1) {
              await sleepMs(150);
            }
          }

          const shortModelTag = (modelId: string) =>
            modelId === 'gemini-4-hydrogen'
              ? '4H'
              : modelId === 'gemini-3.8-flash'
              ? '3.8'
              : modelId === 'gemini-3.6-flash'
              ? '3.6'
              : modelId === 'gemini-3.5-flash-lite'
              ? '3.5L'
              : modelId.replace(/^gemini-/, '');

          const fmt = (st: ModelProbeStatus) =>
            st === 'ready'
              ? '✓'
              : st === 'server_503'
              ? '503'
              : st === 'quota_429'
              ? '429'
              : st === 'limit_0'
              ? 'Limit0'
              : '✕';

          const summaryDetail = TRACKED_GEMINI_MODELS.map(
            (m) => `${shortModelTag(m)}:${fmt(modelStatuses[m] || 'error')}`
          ).join(' · ');

          const readyModels = TRACKED_GEMINI_MODELS.filter((m) => modelStatuses[m] === 'ready');
          const busy503Models = TRACKED_GEMINI_MODELS.filter(
            (m) => modelStatuses[m] === 'server_503'
          );
          const quota429Models = TRACKED_GEMINI_MODELS.filter(
            (m) => modelStatuses[m] === 'quota_429'
          );
          const allLimit0 = TRACKED_GEMINI_MODELS.every((m) => modelStatuses[m] === 'limit_0');

          if (readyModels.length > 0) {
            clearServerKeyHealth('gemini', keyFp);
            const readyTags = readyModels.map(shortModelTag).join(', ');
            return {
              keyIndex,
              status: 'ready',
              freeTierEligible: true,
              freeTierDetail: summaryDetail,
              modelStatuses,
              availableQualityModels,
              message: `Free Tier အသင့် (${readyModels.length}/${TRACKED_GEMINI_MODELS.length}: ${readyTags}) — ${summaryDetail}`,
            };
          }

          if (busy503Models.length > 0) {
            return {
              keyIndex,
              status: 'busy',
              freeTierEligible: true,
              freeTierDetail: `Server 503 ခေတ္တကျပ်နေသည် (${summaryDetail})`,
              modelStatuses,
              availableQualityModels,
              message: `Free Tier မှန်ကန် · Google Server 503 ခေတ္တကျပ်နေသည် (${summaryDetail})`,
            };
          }

          if (quota429Models.length > 0) {
            return {
              keyIndex,
              status: 'cooldown_429',
              freeTierEligible: true,
              freeTierDetail: `Free Tier မှန် · Quota/RPD ပြည့် (${summaryDetail})`,
              modelStatuses,
              availableQualityModels,
              message: `Free Tier သုံးခွင့်ရှိသော်လည်း စမ်းသပ်ထားသော Model များတွင် Quota/RPD ပြည့်နေပါသည် (${summaryDetail})။`,
            };
          }

          if (allLimit0) {
            markServerKeyDead('gemini', keyFp);
            return {
              keyIndex,
              status: 'invalid_key',
              freeTierEligible: false,
              freeTierDetail: `Free Tier Limit = 0 (${summaryDetail})`,
              modelStatuses,
              availableQualityModels,
              message: `ဤ Gemini Key တွင် စစ်ဆေးသော Model အားလုံး Free Tier Limit 0 ဖြစ်နေသဖြင့် အခမဲ့သုံးမရပါ (${summaryDetail})။`,
            };
          }

          return {
            keyIndex,
            status: 'error',
            freeTierEligible: undefined,
            freeTierDetail: summaryDetail,
            modelStatuses,
            availableQualityModels,
            message: `Gemini စစ်ဆေးမှု မအောင်မြင်ပါ (${summaryDetail})`,
          };
        } catch (err) {
          return {
            keyIndex,
            status: 'error',
            message: err instanceof Error ? err.message : String(err),
          };
        }
      };

      const verifySingleGroq = async (key: string, keyIndex: number): Promise<KeyVerifyItem> => {
        const keyFp = getProviderKeyFingerprint('groq', key);
        try {
          // Step 1: Zero-cost models list check — confirms key auth and exposed model IDs
          const qResp = await fetch('https://api.groq.com/openai/v1/models', {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${key}`,
            },
          });
          let rateLimits = extractGroqLiveRateLimits(qResp.headers);
          if (qResp.ok) {
            let whisperReady = true;
            let qwenVisionReady = false;
            try {
              const qData = (await qResp.json()) as { data?: Array<{ id?: string }> };
              const ids = new Set((qData.data || []).map((m) => m.id || ''));
              whisperReady = ids.has('whisper-large-v3') || ids.has('whisper-large-v3-turbo');
              qwenVisionReady = GROQ_VISION_FREE_MODELS.some((vm) => ids.has(vm));
            } catch {
              // ignore parse error
            }

            const targetGroqModel = GROQ_VISION_FREE_MODELS[0] || 'qwen/qwen3.8-27b';
            const modelStatuses: Record<string, ModelProbeStatus> = {};

            // Step 2: Live 1-token micro-probe on Groq Qwen to read real x-ratelimit-* & catch live 429
            if (probeFreeTier) {
              try {
                const probeCtrl = new AbortController();
                const probeTimer = setTimeout(() => probeCtrl.abort(), 10_000);
                try {
                  const chatResp = await fetch(
                    'https://api.groq.com/openai/v1/chat/completions',
                    {
                      method: 'POST',
                      headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${key}`,
                      },
                      body: JSON.stringify({
                        model: targetGroqModel,
                        messages: [{ role: 'user', content: 'OK' }],
                        max_tokens: 2,
                        temperature: 0,
                      }),
                      signal: probeCtrl.signal,
                    }
                  );
                  const probeLimits = extractGroqLiveRateLimits(chatResp.headers);
                  if (probeLimits) {
                    rateLimits = { ...(rateLimits || {}), ...probeLimits };
                  }
                  if (chatResp.ok) {
                    modelStatuses[targetGroqModel] = 'ready';
                  } else if (chatResp.status === 429) {
                    modelStatuses[targetGroqModel] = 'quota_429';
                    return {
                      keyIndex,
                      status: 'cooldown_429',
                      freeTierEligible: true,
                      freeTierDetail: `Groq ${targetGroqModel} HTTP 429 Rate Limit/Quota ထိနေသည်`,
                      modelStatuses,
                      message: `Groq HTTP 429 Rate Limit (${targetGroqModel}) — ခေတ္တစောင့်ပြီး ပြန်သုံးနိုင်ပါသည်။`,
                      rateLimits,
                    };
                  } else if (chatResp.status === 401 || chatResp.status === 403) {
                    modelStatuses[targetGroqModel] = 'invalid_key';
                    markServerKeyDead('groq', keyFp);
                    return {
                      keyIndex,
                      status: 'invalid_key',
                      freeTierEligible: false,
                      freeTierDetail: `Key မမှန်ပါ (HTTP ${chatResp.status})`,
                      modelStatuses,
                      message: `Groq Key မမှန်ပါ (HTTP ${chatResp.status})။`,
                      rateLimits,
                    };
                  } else if (chatResp.status === 502 || chatResp.status === 503 || chatResp.status === 504) {
                    modelStatuses[targetGroqModel] = 'server_503';
                  } else {
                    modelStatuses[targetGroqModel] = 'error';
                  }
                } finally {
                  clearTimeout(probeTimer);
                }
              } catch {
                // Keep Whisper models check valid if live chat micro-probe times out
                modelStatuses[targetGroqModel] = 'error';
              }
            }

            clearServerKeyHealth('groq', keyFp);
            const remReqSuffix =
              rateLimits?.remainingRequests !== undefined && rateLimits?.limitRequests !== undefined
                ? ` (${rateLimits.remainingRequests}/${rateLimits.limitRequests} req left)`
                : '';
            const detailLabel = whisperReady
              ? qwenVisionReady
                ? `Free Tier ✓ · Whisper v3 + Qwen 3.8 Vision/Text${remReqSuffix}`
                : `Free Tier ✓ · Whisper v3 + Free Text${remReqSuffix}`
              : `Free Tier ✓ · Models OK${remReqSuffix}`;
            return {
              keyIndex,
              status: 'ready',
              freeTierEligible: true,
              freeTierDetail: detailLabel,
              modelStatuses: Object.keys(modelStatuses).length > 0 ? modelStatuses : undefined,
              message: qwenVisionReady
                ? 'Groq API Key မှန်ကန်ပြီး Whisper STT + Qwen 3.8 Vision Fallback အသင့်ဖြစ်နေပါသည်။'
                : 'Groq API Key မှန်ကန်ပြီး Free Tier Whisper အသင့်ဖြစ်နေပါသည်။',
              rateLimits,
            };
          }
          if (qResp.status === 429) {
            return {
              keyIndex,
              status: 'cooldown_429',
              freeTierEligible: true,
              freeTierDetail: 'HTTP 429 Rate Limit ထိနေသည်',
              message: 'Groq HTTP 429 Rate Limit ထိနေပါသည်။',
              rateLimits,
            };
          }
          if (qResp.status === 401 || qResp.status === 403) {
            markServerKeyDead('groq', keyFp);
            return {
              keyIndex,
              status: 'invalid_key',
              freeTierEligible: false,
              freeTierDetail: `Key မမှန်ပါ (HTTP ${qResp.status})`,
              message: `Groq Key မမှန်ပါ (HTTP ${qResp.status})။`,
              rateLimits,
            };
          }
          return {
            keyIndex,
            status: 'error',
            message: `Groq HTTP ${qResp.status}`,
            rateLimits,
          };
        } catch (err) {
          return {
            keyIndex,
            status: 'error',
            message: err instanceof Error ? err.message : String(err),
          };
        }
      };

      const geminiKeys = buildOrderedApiKeys(geminiApiKey, geminiApiKeyPool, 20);
      const groqKeys = buildOrderedApiKeys(groqApiKey, groqApiKeyPool, 20);

      // Gentle sequential verification with 350ms spacing per provider to prevent burst 429s
      const runGentleVerifyPool = async (
        keys: string[],
        verifier: (k: string, idx: number) => Promise<KeyVerifyItem>,
        delayMs = 350
      ): Promise<KeyVerifyItem[]> => {
        const items: KeyVerifyItem[] = [];
        for (let idx = 0; idx < keys.length; idx++) {
          if (idx > 0 && delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
          items.push(await verifier(keys[idx], idx));
        }
        return items;
      };

      const [geminiResults, groqResults] = await Promise.all([
        runGentleVerifyPool(geminiKeys, verifySingleGemini, 350),
        runGentleVerifyPool(groqKeys, verifySingleGroq, 350),
      ]);

      if (geminiResults.length > 0) {
        result.geminiPool = geminiResults;
        result.gemini = geminiResults[0];
      }
      if (groqResults.length > 0) {
        result.groqPool = groqResults;
        result.groq = groqResults[0];
      }

      res.json(result);
    } catch (err: unknown) {
      res.status(500).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/api/gemini/vision', async (req: Request, res: Response) => {
    try {
      const {
        model,
        promptText,
        imageDataUrl,
        geminiApiKey,
        geminiApiKeyPool,
        pinnedApiKey,
        timeoutMs,
        maxModelAttempts,
      } = req.body as {
        model?: string;
        promptText?: string;
        imageDataUrl?: string;
        geminiApiKey?: string;
        geminiApiKeyPool?: string[];
        pinnedApiKey?: string;
        timeoutMs?: number;
        maxModelAttempts?: number;
      };

      if (!promptText || typeof promptText !== 'string' || !promptText.trim()) {
        res.status(400).json({ error: 'promptText is required.' });
        return;
      }

      const rawUrl = typeof imageDataUrl === 'string' ? imageDataUrl.trim() : '';
      const imgMatch = rawUrl.match(IMAGE_DATA_URL_RE);
      if (!imgMatch || rawUrl.length > MAX_SINGLE_FRAME_B64_CHARS) {
        res.status(400).json({ error: 'Valid imageDataUrl (jpeg/png/webp <= 2.8M chars) is required.' });
        return;
      }

      const mimeType = `image/${imgMatch[1] === 'jpg' ? 'jpeg' : imgMatch[1]}`;
      const base64Data = imgMatch[2];
      const requestedClean = typeof model === 'string' ? model.trim() : '';
      const selectedModel = (GEMINI_VISION_OCR_MODELS as readonly string[]).includes(requestedClean)
        ? requestedClean
        : GEMINI_VISION_OCR_MODELS[0];
      const safeTimeoutMs =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
          ? Math.max(5000, Math.min(DEFAULT_SERVER_VISION_TIMEOUT_MS, Math.round(timeoutMs)))
          : DEFAULT_SERVER_VISION_TIMEOUT_MS;
      const safeMaxModels =
        typeof maxModelAttempts === 'number' && Number.isFinite(maxModelAttempts)
          ? Math.max(1, Math.min(GEMINI_VISION_OCR_MODELS.length, Math.round(maxModelAttempts)))
          : GEMINI_VISION_OCR_MODELS.length;

      const visionSchema = {
        type: Type.OBJECT,
        properties: {
          captions: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                start: { type: Type.NUMBER },
                end: { type: Type.NUMBER },
                text: { type: Type.STRING },
                xPct: { type: Type.NUMBER },
                yPct: { type: Type.NUMBER },
                sceneSpeakerHint: { type: Type.STRING },
              },
              required: ['start', 'end', 'text', 'xPct', 'yPct'],
            },
          },
          sceneBeat: { type: Type.STRING },
        },
        required: ['captions'],
      };

      const { response, modelUsed, keyIndexUsed } = await generateJsonWithModelFallback(
        selectedModel,
        [
          {
            role: 'user',
            parts: [
              { text: promptText },
              {
                inlineData: {
                  mimeType,
                  data: base64Data,
                },
              },
            ],
          },
        ],
        undefined,
        visionSchema,
        geminiApiKey,
        geminiApiKeyPool,
        {
          pinnedApiKey,
          modelChain: GEMINI_VISION_OCR_MODELS,
          timeoutMs: safeTimeoutMs,
          maxModelAttempts: safeMaxModels,
          thinkingMode: 'none',
        }
      );

      const content = (response.text ?? '').trim();
      if (!content) {
        res.status(502).json({ error: `Gemini Vision (${modelUsed}) returned empty content.` });
        return;
      }

      const rawUsage = (response as {
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          totalTokenCount?: number;
        };
      })?.usageMetadata;

      res.json({
        content,
        modelUsed,
        keyIndexUsed,
        usageMetadata: rawUsage
          ? {
              promptTokenCount: Number(rawUsage.promptTokenCount) || 0,
              candidatesTokenCount: Number(rawUsage.candidatesTokenCount) || 0,
              totalTokenCount: Number(rawUsage.totalTokenCount) || 0,
            }
          : undefined,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const status = isTimeoutErrorMessage(message)
        ? 504
        : isGeminiServerOverloadError(message) && !message.includes('429') && !message.includes('RESOURCE_EXHAUSTED')
        ? 503
        : message.includes('429') || message.includes('RESOURCE_EXHAUSTED')
        ? 429
        : message.includes('403') || message.includes('PERMISSION_DENIED') || message.includes('API_KEY_INVALID')
        ? 403
        : message.includes('404') || message.includes('NOT_FOUND')
        ? 404
        : 500;
      res.status(status).json(buildGeminiRouteErrorBody(message, status));
    }
  });

  router.post('/api/quota/reset-cooldowns', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { provider?: string };
    const p = body.provider;
    if (p === 'gemini' || p === 'groq') {
      clearServerProviderKeyHealth(p);
    } else {
      clearAllServerKeyHealth();
    }
    res.json({ ok: true });
  });

  return router;
}
