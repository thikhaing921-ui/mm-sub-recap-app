import { Router, Request, Response } from 'express';
import { ThinkingLevel, Type } from '@google/genai';
import {
  DEFAULT_SERVER_AI_TIMEOUT_MS,
  DEFAULT_SERVER_STT_TIMEOUT_MS,
  GEMINI_QUALITY_TRANSLATE_MODELS,
  GITHUB_TEXT_MODELS,
  GITHUB_VISION_MODELS,
  GROQ_TEXT_FREE_MODELS,
  GROQ_VISION_FREE_MODELS,
  TranslateRequestBody,
  buildGeminiCandidateClients,
  buildOrderedApiKeys,
  buildOrderedGeminiFastModels,
  cleanAndParseJsonArray,
  clearAllServerKeyHealth,
  clearServerKeyHealth,
  createGeminiClient,
  extractOpenAiCompatibleContent,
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
  withHardTimeout,
} from '../shared.ts';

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

      const selectedModel = resolveSupportedModel(model);
      const isEnglishSource = sourceLang === 'en';
      const safeTimeoutMs =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
          ? Math.max(5000, Math.min(55_000, Math.round(timeoutMs)))
          : DEFAULT_SERVER_AI_TIMEOUT_MS;
      const safeMaxModels =
        typeof maxModelAttempts === 'number' && Number.isFinite(maxModelAttempts)
          ? Math.max(1, Math.min(GEMINI_QUALITY_TRANSLATE_MODELS.length, Math.round(maxModelAttempts)))
          : GEMINI_QUALITY_TRANSLATE_MODELS.length;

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
          timeoutMs: safeTimeoutMs,
          maxModelAttempts: safeMaxModels,
          thinkingMode: 'light',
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

      res.status(status).json({ error: message });
    }
  });

  router.post('/api/gemini/chat', async (req: Request, res: Response) => {
    try {
      const {
        model,
        systemInstruction,
        history,
        message,
        geminiApiKey,
        geminiApiKeyPool,
        pinnedApiKey,
        timeoutMs,
        maxModelAttempts,
      } = req.body as {
        model?: string;
        systemInstruction?: string;
        history?: Array<{ role: 'user' | 'model'; text: string }>;
        message?: string;
        geminiApiKey?: string;
        geminiApiKeyPool?: string[];
        pinnedApiKey?: string;
        timeoutMs?: number;
        maxModelAttempts?: number;
      };

      if (!message || typeof message !== 'string' || !message.trim()) {
        res.status(400).json({ error: 'message is required.' });
        return;
      }

      const clients = buildGeminiCandidateClients(geminiApiKey, geminiApiKeyPool, pinnedApiKey);
      const safeTimeoutMs =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
          ? Math.max(5000, Math.min(35_000, Math.round(timeoutMs)))
          : DEFAULT_SERVER_AI_TIMEOUT_MS;
      const safeMaxModels =
        typeof maxModelAttempts === 'number' && Number.isFinite(maxModelAttempts)
          ? Math.max(1, Math.min(2, Math.round(maxModelAttempts)))
          : 2;
      const fallbackModels = buildOrderedGeminiFastModels(model, safeMaxModels);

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

          const thinkingVariants: Array<'budget_zero' | 'minimal'> = ['budget_zero', 'minimal'];
          for (let vIdx = 0; vIdx < thinkingVariants.length; vIdx++) {
            const variant = thinkingVariants[vIdx];
            try {
              const chat = client.chats.create({
                model: modelName,
                history: formattedHistory,
                config: {
                  systemInstruction:
                    systemInstruction ||
                    'You are an expert Myanmar (Burmese) and English subtitle localization director, Donghua/Wuxia terminology specialist, and Myanmar Slang consultant.',
                  thinkingConfig:
                    variant === 'budget_zero'
                      ? { thinkingBudget: 0 }
                      : { thinkingLevel: ThinkingLevel.MINIMAL },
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
      res.status(status).json({ error: message });
    }
  });

  // ============================================================================
  // Server-Side Groq Whisper Proxy & Zero-Cost Live API Key Verification
  // Reads real `x-ratelimit-*` headers without browser CORS stripping
  // ============================================================================

  router.post('/api/groq/transcribe', async (req: Request, res: Response) => {
    const upstreamController = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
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
      };

      const cleanKey = (groqApiKey || '').trim();
      if (!cleanKey) {
        res.status(400).json({ error: 'groqApiKey is required.' });
        return;
      }
      if (!audioBase64 || typeof audioBase64 !== 'string') {
        res.status(400).json({ error: 'audioBase64 is required.' });
        return;
      }

      const safeTimeoutMs =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
          ? Math.max(10_000, Math.min(55_000, Math.round(timeoutMs)))
          : DEFAULT_SERVER_STT_TIMEOUT_MS;

      const audioBuffer = Buffer.from(audioBase64, 'base64');
      const formData = new FormData();
      const blob = new Blob([audioBuffer], { type: mimeType || 'audio/mpeg' });
      formData.append('file', blob, filename);
      formData.append('model', model);
      formData.append('response_format', 'verbose_json');
      formData.append('timestamp_granularities[]', 'segment');
      const parsedTemp = Number(temperature);
      const safeTempStr =
        temperature !== undefined && Number.isFinite(parsedTemp) && parsedTemp >= 0 && parsedTemp <= 1
          ? String(parsedTemp)
          : '0';
      formData.append('temperature', safeTempStr);
      const cleanLang = typeof language === 'string' ? language.trim().toLowerCase() : '';
      if (/^[a-z]{2}$/.test(cleanLang)) {
        formData.append('language', cleanLang);
      }
      if (typeof prompt === 'string' && prompt.trim()) {
        formData.append('prompt', prompt.trim().slice(0, 200));
      }

      timeoutHandle = setTimeout(() => upstreamController.abort(), safeTimeoutMs);

      const upstream = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cleanKey}`,
        },
        body: formData,
        signal: upstreamController.signal,
      });

      const rateLimits = extractGroqLiveRateLimits(upstream.headers);

      if (!upstream.ok) {
        const errText = await upstream.text();
        res.status(upstream.status).json({
          error: errText || `Groq Whisper HTTP ${upstream.status}`,
          rateLimits,
        });
        return;
      }

      const data = (await upstream.json()) as {
        segments?: Array<{ id: number; start: number; end: number; text: string }>;
        text?: string;
      };

      res.json({
        segments: data.segments ?? [],
        text: data.text ?? '',
        rateLimits,
      });
    } catch (err: unknown) {
      const isAbortTimeout =
        upstreamController.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError');
      res.status(isAbortTimeout ? 504 : 500).json({
        error: isAbortTimeout
          ? `SERVER_TIMEOUT: Groq Whisper transcription timed out after ${Math.round(
              DEFAULT_SERVER_STT_TIMEOUT_MS / 1000
            )}s.`
          : err instanceof Error
          ? err.message
          : String(err),
      });
    } finally {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
      }
    }
  });

  // ============================================================================
  // Server-Side GitHub Models Key Pool Vision / Text Chat Proxy
  // Locked 2-Model Key-First Chain: openai/gpt-4.1-mini -> openai/gpt-4.1
  // ============================================================================

  router.post('/api/github-models/chat', async (req: Request, res: Response) => {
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
        githubApiKey,
        githubApiKeyPool,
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
        githubApiKey?: string;
        githubApiKeyPool?: string[];
        pinnedApiKey?: string;
      };

      const sanitizedMessages = validateChatMessagesPayload(messages);
      if (!sanitizedMessages) {
        res.status(400).json({ error: 'Valid non-empty messages array is required.' });
        return;
      }

      const orderedKeys = buildOrderedApiKeys(
        githubApiKey,
        githubApiKeyPool,
        20,
        pinnedApiKey
      );
      if (orderedKeys.length === 0) {
        res.status(400).json({
          error:
            'မိမိကိုယ်ပိုင် GitHub Models Token (PAT) ထည့်သွင်းရန် လိုအပ်ပါသည် — Settings တွင် GitHub Token (github_pat_...) ကို ထည့်သွင်းပါ။',
        });
        return;
      }

      const defaultChain =
        mode === 'vision' ? [...GITHUB_VISION_MODELS] : [...GITHUB_TEXT_MODELS];
      const allowedSet = new Set([
        ...GITHUB_TEXT_MODELS,
        ...GITHUB_VISION_MODELS,
      ]);
      const requestedModels = Array.isArray(models)
        ? models
            .map((m) => (typeof m === 'string' ? m.trim() : ''))
            .filter((m) => m && allowedSet.has(m))
        : [];
      const safeMaxModels =
        typeof maxModelAttempts === 'number' && Number.isFinite(maxModelAttempts)
          ? Math.max(1, Math.min(2, Math.round(maxModelAttempts)))
          : 2;
      const mergedModels =
        strictModels && requestedModels.length > 0
          ? Array.from(new Set(requestedModels))
          : Array.from(new Set([...requestedModels, ...defaultChain]));
      const candidateModels = mergedModels.slice(0, safeMaxModels);

      const safeTemp =
        typeof temperature === 'number' && Number.isFinite(temperature)
          ? Math.max(0, Math.min(2, temperature))
          : 0.2;
      const safeMaxTokens =
        typeof maxTokens === 'number' && Number.isFinite(maxTokens)
          ? Math.max(64, Math.min(4096, Math.round(maxTokens)))
          : undefined;
      const maxAllowedTimeoutMs = mode === 'vision' ? 65_000 : 35_000;
      const defaultModeTimeoutMs = mode === 'vision' ? 55_000 : DEFAULT_SERVER_AI_TIMEOUT_MS;
      const safeTimeoutMs =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
          ? Math.max(5000, Math.min(maxAllowedTimeoutMs, Math.round(timeoutMs)))
          : defaultModeTimeoutMs;

      const extractConciseGitHubError = (raw: string, status: number): string => {
        const trimmed = (raw || '').trim();
        if (!trimmed) return `GitHub Models HTTP ${status}`;
        try {
          const parsed = JSON.parse(trimmed) as {
            error?: { message?: string; code?: string | number; details?: string } | string;
            message?: string;
          };
          if (typeof parsed?.error === 'string' && parsed.error.trim()) {
            return parsed.error.trim().replace(/\s+/g, ' ').slice(0, 320);
          }
          if (parsed?.error && typeof parsed.error === 'object') {
            const msg = typeof parsed.error.message === 'string' ? parsed.error.message.trim() : '';
            const details =
              typeof parsed.error.details === 'string' ? parsed.error.details.trim() : '';
            const parts = [msg, details].filter(Boolean);
            if (parts.length > 0) {
              return parts.join(' — ').replace(/\s+/g, ' ').slice(0, 320);
            }
          }
          if (typeof parsed?.message === 'string' && parsed.message.trim()) {
            return parsed.message.trim().replace(/\s+/g, ' ').slice(0, 320);
          }
        } catch {
          // Non-JSON body
        }
        return trimmed.replace(/\s+/g, ' ').slice(0, 320);
      };

      const deadKeyIndices = new Set<number>();
      let lastStatus = 500;
      let lastErrorText = 'GitHub Models request failed across all models and tokens.';
      let lastRateLimits: ReturnType<typeof extractGroqLiveRateLimits> | undefined;
      let sawRateLimit = false;
      let sawAuthOrCreditError = false;

      for (const candidateModel of candidateModels) {
        // Strictly per-model scope: rotate across ALL GitHub tokens for Model 1 first,
        // then reset rateLimitedKeyIndices and rotate across ALL GitHub tokens for Model 2.
        const rateLimitedKeyIndices = new Set<number>();
        for (let keyIdx = 0; keyIdx < orderedKeys.length; keyIdx++) {
          if (deadKeyIndices.has(keyIdx) || rateLimitedKeyIndices.has(keyIdx)) {
            continue;
          }
          const currentKey = orderedKeys[keyIdx];
          const keyFp = getProviderKeyFingerprint('github', currentKey);
          if (isModelUnsupportedForKey(keyFp, candidateModel)) {
            continue;
          }

          const tryFormats: Array<boolean> =
            responseFormat === 'json_object' ? [true, false] : [false];

          let advanceToNextKey = false;
          let advanceToNextModel = false;

          for (let vIdx = 0; vIdx < tryFormats.length; vIdx++) {
            const useJsonObject = tryFormats[vIdx];
            const hasMoreVariants = vIdx < tryFormats.length - 1;
            const upstreamController = new AbortController();
            const timeoutHandle = setTimeout(() => upstreamController.abort(), safeTimeoutMs);
            try {
              const payload: Record<string, unknown> = {
                model: candidateModel,
                messages: sanitizedMessages,
                temperature: safeTemp,
                ...(safeMaxTokens ? { max_tokens: safeMaxTokens } : {}),
                ...(useJsonObject ? { response_format: { type: 'json_object' } } : {}),
              };

              const upstream = await fetch('https://models.github.ai/inference/chat/completions', {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${currentKey}`,
                  'Content-Type': 'application/json',
                  Accept: 'application/vnd.github+json',
                  'X-GitHub-Api-Version': '2022-11-28',
                },
                body: JSON.stringify(payload),
                signal: upstreamController.signal,
              });

              const rawBody = await upstream.text();
              const rateLimits = extractGroqLiveRateLimits(upstream.headers);
              if (rateLimits) {
                lastRateLimits = rateLimits;
              }

              if (upstream.ok) {
                let parsedJson: unknown = {};
                try {
                  parsedJson = JSON.parse(rawBody);
                } catch {
                  lastStatus = 502;
                  lastErrorText = 'GitHub Models returned malformed JSON response.';
                  rateLimitedKeyIndices.add(keyIdx);
                  advanceToNextKey = true;
                  break;
                }

                const { content, usageMetadata } = extractOpenAiCompatibleContent(parsedJson);
                if (!content) {
                  lastStatus = 502;
                  lastErrorText = `GitHub Models (${candidateModel}) returned empty content.`;
                  rateLimitedKeyIndices.add(keyIdx);
                  advanceToNextKey = true;
                  break;
                }

                const returnedModel =
                  typeof (parsedJson as { model?: unknown }).model === 'string' &&
                  (parsedJson as { model?: string }).model!.trim()
                    ? (parsedJson as { model: string }).model.trim()
                    : candidateModel;

                res.json({
                  content,
                  modelUsed: returnedModel,
                  keyIndexUsed: keyIdx,
                  usageMetadata,
                  rateLimits,
                });
                return;
              }

              lastStatus = upstream.status;
              lastErrorText = extractConciseGitHubError(rawBody, upstream.status);
              const lowerErr = lastErrorText.toLowerCase();

              // 401 / 403: bad PAT or missing `models:read` account permission
              if (upstream.status === 401 || upstream.status === 403) {
                sawAuthOrCreditError = true;
                deadKeyIndices.add(keyIdx);
                advanceToNextKey = true;
                break;
              }

              // 429 rate limit: rotate to next GitHub token on current model first;
              // only if ALL tokens hit 429 on Model 1 does outer loop move to Model 2.
              if (
                upstream.status === 429 ||
                lowerErr.includes('rate limit') ||
                lowerErr.includes('too many requests') ||
                lowerErr.includes('ratelimitreached')
              ) {
                sawRateLimit = true;
                rateLimitedKeyIndices.add(keyIdx);
                advanceToNextKey = true;
                break;
              }

              // 400 when json_object response_format is unsupported -> retry without it
              if (upstream.status === 400 && hasMoreVariants) {
                continue;
              }

              // 404 model unavailable
              if (
                upstream.status === 404 ||
                lowerErr.includes('unknown_model') ||
                lowerErr.includes('model not found')
              ) {
                markModelUnsupportedForKey(keyFp, candidateModel);
                advanceToNextModel = true;
                break;
              }

              // 413 payload / token cap exceeded
              if (upstream.status === 413 || lowerErr.includes('tokens_limit_reached')) {
                rateLimitedKeyIndices.add(keyIdx);
                advanceToNextKey = true;
                break;
              }

              if (upstream.status >= 500) {
                rateLimitedKeyIndices.add(keyIdx);
                advanceToNextKey = true;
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
                ? `SERVER_TIMEOUT: GitHub Models timed out after ${Math.round(safeTimeoutMs / 1000)}s.`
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
            res.status(sawAuthOrCreditError ? lastStatus : 403).json({
              error: `GitHub Models HTTP ${lastStatus} (${candidateModel}): ${lastErrorText}`,
              rawError: lastErrorText,
              rateLimited: false,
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
        : sawAuthOrCreditError
        ? lastStatus === 401
          ? 401
          : 403
        : lastStatus >= 400 && lastStatus < 600
        ? lastStatus
        : 500;
      const responseMessage =
        finalStatus === 429
          ? `GitHub Models HTTP 429 (${candidateModels.join(' -> ')}): ${lastErrorText}`
          : finalStatus === 504
          ? lastErrorText
          : `GitHub Models HTTP ${finalStatus} (${candidateModels.join(' -> ')}): ${lastErrorText}`;
      res.status(finalStatus).json({
        error: responseMessage,
        rawError: lastErrorText,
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
  // Server-Side Groq Free Text Chat Completions Proxy
  // Uses 2026 free production text models + forwards live token/request headers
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
          ? Math.max(1, Math.min(2, Math.round(maxModelAttempts)))
          : 2;
      const mergedGroqModels =
        strictModels && requestedModels.length > 0
          ? Array.from(new Set(requestedModels))
          : Array.from(new Set([...requestedModels, ...defaultGroqChain]));
      const candidateModels = mergedGroqModels.slice(0, safeMaxModels);

      const safeTemp =
        typeof temperature === 'number' && Number.isFinite(temperature)
          ? Math.max(0, Math.min(2, temperature))
          : 0.3;
      const safeMaxTokens =
        typeof maxTokens === 'number' && Number.isFinite(maxTokens)
          ? Math.max(64, Math.min(16384, Math.round(maxTokens)))
          : undefined;
      const safeTimeoutMs =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
          ? Math.max(5000, Math.min(35_000, Math.round(timeoutMs)))
          : DEFAULT_SERVER_AI_TIMEOUT_MS;

      const deadKeyIndices = new Set<number>();
      let lastStatus = 500;
      let lastErrorText = 'Groq chat completion failed across all models and keys.';
      let lastRateLimits: ReturnType<typeof extractGroqLiveRateLimits>;
      let sawRateLimit = false;

      for (const candidateModel of candidateModels) {
        const isQwen38 = candidateModel === 'qwen/qwen3.8-27b';

        for (let keyIdx = 0; keyIdx < orderedKeys.length; keyIdx++) {
          if (deadKeyIndices.has(keyIdx)) {
            continue;
          }
          const currentKey = orderedKeys[keyIdx];
          const keyFp = getProviderKeyFingerprint('groq', currentKey);
          if (isModelUnsupportedForKey(keyFp, candidateModel)) {
            continue;
          }

          // For qwen/qwen3.8-27b, ALWAYS pass reasoning_effort: "none" so it runs at 450+ tps without thinking stalls.
          const attemptConfigs: Array<{ useJsonObject: boolean; disableReasoning: boolean }> =
            responseFormat === 'json_object'
              ? [
                  { useJsonObject: true, disableReasoning: isQwen38 },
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
                  advanceToNextModel = true;
                  break;
                }

                const { content, usageMetadata } = extractOpenAiCompatibleContent(parsedJson);
                if (!content) {
                  lastStatus = 502;
                  lastErrorText = `Groq model ${candidateModel} returned empty content.`;
                  advanceToNextModel = true;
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
                advanceToNextKey = true;
                break;
              }

              if (upstream.status === 400 && cfgIdx < attemptConfigs.length - 1) {
                continue;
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

              advanceToNextModel = true;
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
              advanceToNextModel = true;
              break;
            } finally {
              clearTimeout(timeoutHandle);
            }
          }

          if (deadKeyIndices.size >= orderedKeys.length) {
            res.status(403).json({ error: lastErrorText, rateLimits: lastRateLimits });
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
      res.status(finalStatus).json({ error: lastErrorText, rateLimits: lastRateLimits });
    } catch (err: unknown) {
      res.status(500).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // ============================================================================
  // Live API Key Pool Verification (Gemini + Groq + GitHub Models)
  // ============================================================================

  router.post('/api/quota/verify-keys', async (req: Request, res: Response) => {
    try {
      const {
        geminiApiKey,
        geminiApiKeyPool,
        groqApiKey,
        groqApiKeyPool,
        githubApiKey,
        githubApiKeyPool,
        probeFreeTier = true,
      } = req.body as {
        geminiApiKey?: string;
        geminiApiKeyPool?: string[];
        groqApiKey?: string;
        groqApiKeyPool?: string[];
        githubApiKey?: string;
        githubApiKeyPool?: string[];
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

      const TRACKED_GEMINI_QUALITY_MODELS: readonly string[] = GEMINI_QUALITY_TRANSLATE_MODELS;

      const result: {
        gemini?: KeyVerifyItem;
        groq?: KeyVerifyItem;
        github?: KeyVerifyItem;
        geminiPool?: KeyVerifyItem[];
        groqPool?: KeyVerifyItem[];
        githubPool?: KeyVerifyItem[];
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
            availableQualityModels = TRACKED_GEMINI_QUALITY_MODELS.filter((id) =>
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

          // Step 2: Real Free-Tier generateContent micro-probe (1-2 output tokens)
          // Detects hidden HTTP 403 ("free tier is not available for this project"), limit:0, and per-model RPD!
          const client = createGeminiClient(key);
          const modelStatuses: Record<string, ModelProbeStatus> = {};

          const hProbe = await probeGeminiModel(client, 'gemini-4-hydrogen');
          modelStatuses['gemini-4-hydrogen'] = hProbe.status;

          if (hProbe.status === 'no_free_tier_403') {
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
          if (hProbe.status === 'invalid_key') {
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

          const liteModel =
            GEMINI_QUALITY_TRANSLATE_MODELS[GEMINI_QUALITY_TRANSLATE_MODELS.length - 1] ||
            'gemini-3.5-flash-lite';
          const fProbe = await probeGeminiModel(client, liteModel);
          modelStatuses[liteModel] = fProbe.status;

          if (fProbe.status === 'no_free_tier_403') {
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

          const fmt = (st: ModelProbeStatus) =>
            st === 'ready'
              ? '✓'
              : st === 'server_503'
              ? '503 Busy'
              : st === 'quota_429'
              ? '429 RPD'
              : st === 'limit_0'
              ? 'Limit 0'
              : '✕';

          const summaryDetail = `Hydrogen: ${fmt(hProbe.status)} · Flash-Lite: ${fmt(fProbe.status)}`;
          const hReady = hProbe.status === 'ready';
          const fReady = fProbe.status === 'ready';
          const anyReadyNow = hReady || fReady;
          const anyBusy503 =
            hProbe.status === 'server_503' || fProbe.status === 'server_503';

          if (anyReadyNow) {
            clearServerKeyHealth('gemini', keyFp);
            const msg =
              hReady && fReady
                ? `Free Tier အသင့် (${summaryDetail})`
                : hReady
                ? `Free Tier အသင့် — Hydrogen ✓ (${summaryDetail})`
                : `Free Tier အသင့် — Flash-Lite ✓ (${summaryDetail})`;
            return {
              keyIndex,
              status: 'ready',
              freeTierEligible: true,
              freeTierDetail: summaryDetail,
              modelStatuses,
              availableQualityModels,
              message: msg,
            };
          }

          if (anyBusy503) {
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

          if (hProbe.status === 'quota_429' || fProbe.status === 'quota_429') {
            return {
              keyIndex,
              status: 'cooldown_429',
              freeTierEligible: true,
              freeTierDetail: `Free Tier မှန် · ယနေ့ RPD ပြည့် (${summaryDetail})`,
              modelStatuses,
              availableQualityModels,
              message: `Free Tier သုံးခွင့်ရှိသော်လည်း ယနေ့ RPD Quota ပြည့်နေပါသည် (${summaryDetail})။`,
            };
          }

          if (hProbe.status === 'limit_0' && fProbe.status === 'limit_0') {
            markServerKeyDead('gemini', keyFp);
            return {
              keyIndex,
              status: 'invalid_key',
              freeTierEligible: false,
              freeTierDetail: 'Free Tier Limit = 0 (Billing လိုအပ်သည်)',
              modelStatuses,
              availableQualityModels,
              message: 'ဤ Gemini Key တွင် Free Tier Limit 0 ဖြစ်နေသဖြင့် အခမဲ့သုံးမရပါ။',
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
          // Zero-cost models list check — uses 0 audio seconds and captures live headers if exposed
          const qResp = await fetch('https://api.groq.com/openai/v1/models', {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${key}`,
            },
          });
          const rateLimits = extractGroqLiveRateLimits(qResp.headers);
          if (qResp.ok) {
            clearServerKeyHealth('groq', keyFp);
            let whisperReady = true;
            try {
              const qData = (await qResp.json()) as { data?: Array<{ id?: string }> };
              const ids = new Set((qData.data || []).map((m) => m.id || ''));
              whisperReady = ids.has('whisper-large-v3') || ids.has('whisper-large-v3-turbo');
            } catch {
              // ignore parse error
            }
            return {
              keyIndex,
              status: 'ready',
              freeTierEligible: true,
              freeTierDetail: whisperReady
                ? 'Free Tier ✓ · Whisper v3 + Turbo အသင့်'
                : 'Free Tier ✓ · Models OK',
              message: 'Groq API Key မှန်ကန်ပြီး Free Tier Whisper အသင့်ဖြစ်နေပါသည်။',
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

      const verifySingleGitHub = async (
        key: string,
        keyIndex: number
      ): Promise<KeyVerifyItem> => {
        const keyFp = getProviderKeyFingerprint('github', key);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12_000);
        try {
          // 1-token live probe verifies both token validity AND Account Permission: Models = Read-only
          const gResp = await fetch('https://models.github.ai/inference/chat/completions', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${key}`,
              'Content-Type': 'application/json',
              Accept: 'application/vnd.github+json',
              'X-GitHub-Api-Version': '2022-11-28',
            },
            body: JSON.stringify({
              model: 'openai/gpt-4.1-mini',
              messages: [{ role: 'user', content: 'ok' }],
              max_tokens: 1,
            }),
            signal: controller.signal,
          });
          const rateLimits = extractGroqLiveRateLimits(gResp.headers);

          if (gResp.ok) {
            clearServerKeyHealth('github', keyFp);
            return {
              keyIndex,
              status: 'ready',
              freeTierEligible: true,
              freeTierDetail: 'Free Tier · gpt-4.1-mini (150 RPD) + gpt-4.1 (50 RPD) ✓',
              message:
                'GitHub Models Token မှန်ကန်ပြီး Vision OCR (gpt-4.1-mini → gpt-4.1) အသင့်ဖြစ်နေပါသည်။',
              rateLimits,
            };
          }
          if (gResp.status === 429) {
            return {
              keyIndex,
              status: 'cooldown_429',
              freeTierEligible: true,
              freeTierDetail: 'HTTP 429 Rate Limit ထိနေသည်',
              message: 'GitHub Models HTTP 429 Rate Limit ထိနေပါသည်။',
              rateLimits,
            };
          }
          if (gResp.status === 401) {
            markServerKeyDead('github', keyFp);
            return {
              keyIndex,
              status: 'invalid_key',
              freeTierEligible: false,
              freeTierDetail: 'Token မမှန်ပါ သို့မဟုတ် သက်တမ်းကုန်နေသည် (HTTP 401)',
              message: 'GitHub Token မမှန်ပါ သို့မဟုတ် သက်တမ်းကုန်နေပါသည် (HTTP 401)။',
            };
          }
          if (gResp.status === 403) {
            markServerKeyDead('github', keyFp);
            return {
              keyIndex,
              status: 'invalid_key',
              freeTierEligible: false,
              freeTierDetail: 'Models: Read-only ခွင့်ပြုချက် မပါသေးပါ (HTTP 403)',
              message:
                'GitHub Token တွင် Account Permissions → Models (Read-only) ခွင့်ပြုချက် မပါသေးပါ (HTTP 403)။',
            };
          }
          const rawErr = (await gResp.text().catch(() => '')).trim().slice(0, 180);
          return {
            keyIndex,
            status: 'error',
            message: rawErr ? `GitHub Models HTTP ${gResp.status}: ${rawErr}` : `GitHub Models HTTP ${gResp.status}`,
          };
        } catch (err) {
          return {
            keyIndex,
            status: 'error',
            message: err instanceof Error ? err.message : String(err),
          };
        } finally {
          clearTimeout(timer);
        }
      };

      const geminiKeys = buildOrderedApiKeys(geminiApiKey, geminiApiKeyPool, 20);
      const groqKeys = buildOrderedApiKeys(groqApiKey, groqApiKeyPool, 20);
      const githubKeys = buildOrderedApiKeys(githubApiKey, githubApiKeyPool, 20);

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

      const [geminiResults, groqResults, githubResults] = await Promise.all([
        runGentleVerifyPool(geminiKeys, verifySingleGemini, 350),
        runGentleVerifyPool(groqKeys, verifySingleGroq, 350),
        runGentleVerifyPool(githubKeys, verifySingleGitHub, 350),
      ]);

      if (geminiResults.length > 0) {
        result.geminiPool = geminiResults;
        result.gemini = geminiResults[0];
      }
      if (groqResults.length > 0) {
        result.groqPool = groqResults;
        result.groq = groqResults[0];
      }
      if (githubResults.length > 0) {
        result.githubPool = githubResults;
        result.github = githubResults[0];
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
      } = req.body as {
        model?: string;
        promptText?: string;
        imageDataUrl?: string;
        geminiApiKey?: string;
        geminiApiKeyPool?: string[];
        pinnedApiKey?: string;
        timeoutMs?: number;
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
      const selectedModel = resolveSupportedModel(model);
      const safeTimeoutMs =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
          ? Math.max(5000, Math.min(55_000, Math.round(timeoutMs)))
          : 50_000;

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
          timeoutMs: safeTimeoutMs,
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
      res.status(status).json({ error: message });
    }
  });

  router.post('/api/quota/reset-cooldowns', (_req: Request, res: Response) => {
    clearAllServerKeyHealth();
    res.json({ ok: true });
  });

  return router;
}
