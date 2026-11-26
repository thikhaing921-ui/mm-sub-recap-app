import React, { useEffect, useRef, useState } from 'react';
import {
  Send,
  Trash2,
  Sparkles,
  Copy,
  Check,
  Bot,
  User,
  X,
} from 'lucide-react';
import {
  GeminiModelOption,
  GlossaryEntry,
  SubtitleSegment,
  TranslationGenre,
  UILanguage,
} from '../types/subtitle';
import {
  loadSavedGeminiKeyConfig,
  loadSavedProviderRoutingMode,
} from '../services/geminiService';
import { hasSavedGroqApiKey } from '../services/groqService';
import { hasSavedGitHubToken } from '../services/githubModelsService';
import { executeGeneralTextTask } from '../services/aiTaskRouter';

export type ChatbotModelId = 'auto_smart' | GeminiModelOption;

export type ChatbotRoleId = 'director' | 'donghua_bible' | 'slang_stylist';

interface ChatMessage {
  id: string;
  role: 'user' | 'model';
  text: string;
  timestamp: string;
  modelUsed?: string;
}

interface SubtitleChatbotProps {
  uiLanguage: UILanguage;
  genre: TranslationGenre;
  activeProfileName: string;
  glossaryEntries: GlossaryEntry[];
  segments: SubtitleSegment[];
}

const CHAT_HISTORY_STORAGE_KEY = 'subtitle_copilot_chat_history_v1';

const MODEL_OPTIONS: Array<{
  id: ChatbotModelId;
  labelMy: string;
  labelEn: string;
  descMy: string;
  descEn: string;
}> = [
  {
    id: 'auto_smart',
    labelMy: 'Auto Smart Load-Balanced (Groq → GitHub Models → Gemini)',
    labelEn: 'Auto Smart Load-Balanced (Groq → GitHub Models → Gemini)',
    descMy: 'Gemini Quota ချွေတာရန် Groq / GitHub Models Free Pool ဖြင့် ဦးစားပေးဖြေပြီး မရမှ Gemini သို့ ပြောင်းပေးသည်',
    descEn: 'Offloads chat to Groq & GitHub Models free pools first to save Gemini quota for Stage 3 translation',
  },
  {
    id: 'gemini-4-hydrogen',
    labelMy: 'Gemini 4 Hydrogen (Primary · Flagship)',
    labelEn: 'Gemini 4 Hydrogen (Primary · Flagship)',
    descMy: 'အရည်အသွေးအမြင့်ဆုံး မြန်မာစာတန်းထိုးနှင့် ဇာတ်လမ်းအနုစိတ် ဘာသာပြန်မှုအတွက်',
    descEn: 'Flagship quality model for nuanced Burmese localization and dialogue',
  },
  {
    id: 'gemini-3.1-flash-lite',
    labelMy: 'Gemini 3.1 Flash-Lite (Fallback · Fast Free)',
    labelEn: 'Gemini 3.1 Flash-Lite (Fallback · Fast Free)',
    descMy: 'မြန်ဆန်ပြီး Free Tier RPD ခံနိုင်ရည်မြင့်သော အရန်မော်ဒယ်',
    descEn: 'Fast free-tier fallback model for dialogue polish and translation checks',
  },
];

const ROLE_OPTIONS: Array<{
  id: ChatbotRoleId;
  labelMy: string;
  labelEn: string;
  instruction: string;
}> = [
  {
    id: 'director',
    labelMy: 'စာတန်းထိုး ဒါရိုက်တာ (Subtitle Director)',
    labelEn: 'Subtitle Localization Director',
    instruction:
      'You are an elite Myanmar (Burmese) and English Subtitle Localization Director. Help the user refine subtitle lines into natural spoken Burmese (Perfect Myanmar) or expressive Myanmar Slang, improve timing/conciseness (under 35 chars per line), and resolve translation nuances.',
  },
  {
    id: 'donghua_bible',
    labelMy: 'Donghua / သိုင်းဝေါဟာန် အကြံပေး (Series Bible Curator)',
    labelEn: 'Donghua & Wuxia Lore Specialist',
    instruction:
      'You are a Chinese Donghua, Wuxia/Xianxia, and Asian Drama Continuity & Glossary Curator for Myanmar subtitles. Explain cultivation ranks, sect titles, classical idioms, and recommend accurate Burmese transliterations and character pronoun pairs (e.g. ငါ/မင်း, ကျွန်တော်/ဆရာ, ဂိုဏ်းချုပ်ကြီး).',
  },
  {
    id: 'slang_stylist',
    labelMy: 'မြန်မာ Slang စတိုင်လစ် (Myanmar Slang Stylist)',
    labelEn: 'Myanmar Youth & Street Slang Stylist',
    instruction:
      'You are a modern Myanmar Youth & Street Slang Dialogue Stylist. Give the user 2–3 punchy, natural Burmese slang variations (e.g. သားကြီး, ဘော်ဒါ, အထာကျတယ်, ဂေါ်တယ်, ဂျင်းမထည့်နဲ့, စကေးကြမ်းတယ်) alongside a clean Perfect Myanmar version whenever they ask how to localize a phrase.',
  },
];

export const SubtitleChatbot: React.FC<SubtitleChatbotProps> = ({
  uiLanguage,
  genre,
  activeProfileName,
  glossaryEntries,
  segments,
}) => {
  const [isOpen, setIsOpen] = useState<boolean>(false);
  const [selectedModel, setSelectedModel] = useState<ChatbotModelId>('auto_smart');
  const [selectedRole, setSelectedRole] = useState<ChatbotRoleId>('director');
  const [input, setInput] = useState<string>('');
  const [isSending, setIsSending] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>(() => {
    try {
      const saved = localStorage.getItem(CHAT_HISTORY_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // ignore
    }
    return [
      {
        id: 'welcome-msg',
        role: 'model',
        text:
          uiLanguage === 'my'
            ? 'မင်္ဂလာပါ! ကျွန်တော်က မြန်မာစာတန်းထိုး ဘာသာပြန် အကြံပေး AI Co-Pilot ဖြစ်ပါတယ်။ စာကြောင်းများကို Perfect Myanmar သို့မဟုတ် Slang ပုံစံ ပြင်ဆင်လိုသည်ဖြစ်စေ၊ Donghua/Drama ဇာတ်ကောင် နာမ်စားနှင့် ဝေါဟာရများ မေးမြန်းလိုသည်ဖြစ်စေ အပြန်အလှန် ဆွေးနွေးနိုင်ပါတယ်။'
            : 'Hello! I am your Myanmar Subtitle Localization Co-Pilot. Ask me to polish subtitle lines into Perfect Myanmar or Slang, check character pronouns, or explain Donghua/drama idioms.',
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        modelUsed: 'gemini-4-hydrogen',
      },
    ];
  });

  const threadEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(CHAT_HISTORY_STORAGE_KEY, JSON.stringify(messages.slice(-40)));
    } catch {
      // ignore storage quota
    }
  }, [messages]);

  useEffect(() => {
    if (isOpen) {
      threadEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false);
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [isOpen]);

  const buildContextualSystemInstruction = (): string => {
    const roleObj = ROLE_OPTIONS.find((r) => r.id === selectedRole) ?? ROLE_OPTIONS[0];

    const glossarySummary =
      glossaryEntries.length > 0
        ? [
            `Active Series Glossary Profile: "${activeProfileName}" (${glossaryEntries.length} rules):`,
            ...glossaryEntries
              .slice(0, 30)
              .map(
                (g, i) =>
                  `${i + 1}. "${g.originalTerm}" => "${g.myanmarTranslation}" (${g.pronounNote || 'No note'})`
              ),
          ].join('\n')
        : 'No custom glossary entries defined yet.';

    const subtitleSample =
      segments.length > 0
        ? [
            `Current Workspace Subtitles (${segments.length} total lines; showing sample of up to 15 lines):`,
            ...segments.slice(0, 15).map(
              (s) =>
                `Line #${s.id} [${s.startTime.toFixed(1)}s-${s.endTime.toFixed(1)}s] ORIG: "${s.originalText}" | MY: "${s.burmeseText || '(untranslated)'}"`
            ),
          ].join('\n')
        : 'No subtitle lines are currently loaded in the editor.';

    return [
      roleObj.instruction,
      `Current Genre Setting: ${genre}.`,
      'Always respond clearly in Burmese (and English where helpful). When suggesting subtitle rewrites, provide both the "Perfect Myanmar (သဘာဝ မြန်မာစကားပြော)" and "Myanmar Slang (ဗန်းစကားပုံစံ)" options so the user can copy-paste their favorite directly into the Subtitle Editor.',
      glossarySummary,
      subtitleSample,
    ].join('\n\n');
  };

  const handleSendMessage = async (customPrompt?: string) => {
    const promptText = (customPrompt ?? input).trim();
    if (!promptText || isSending) return;

    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      text: promptText,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };

    const historyForApi = messages
      .filter((m) => m.id !== 'welcome-msg')
      .slice(-16)
      .map((m) => ({
        role: m.role,
        text: m.text,
      }));

    setMessages((prev) => [...prev, userMsg]);
    if (!customPrompt) setInput('');
    setIsSending(true);

    try {
      const { geminiApiKey, geminiApiKeyPool } = loadSavedGeminiKeyConfig();
      const hasGemini = Boolean(geminiApiKey || geminiApiKeyPool.length > 0);
      const hasGroq = hasSavedGroqApiKey();
      const hasGitHub = hasSavedGitHubToken();
      const routingMode = loadSavedProviderRoutingMode();

      if (!hasGemini && !hasGroq && !hasGitHub) {
        throw new Error(
          uiLanguage === 'my'
            ? 'မိမိကိုယ်ပိုင် API Key (Gemini, Groq, သို့မဟုတ် GitHub Models) အနည်းဆုံး တစ်ခု ထည့်သွင်းရန် လိုအပ်ပါသည် — Keys ခလုတ်တွင် ဦးစွာ ထည့်သွင်းပါ။'
            : 'Please enter at least one personal API key (Gemini, Groq, or GitHub Models) in Keys first.'
        );
      }

      const sysInst = buildContextualSystemInstruction();
      const effectiveGeminiModel: GeminiModelOption =
        selectedModel === 'auto_smart' ? 'gemini-4-hydrogen' : selectedModel;
      const preferGeminiFirst =
        hasGemini &&
        selectedModel !== 'auto_smart' &&
        routingMode !== 'groq_openrouter_first';

      const routed = await executeGeneralTextTask({
        systemInstruction: sysInst,
        history: historyForApi,
        message: promptText,
        geminiModel: effectiveGeminiModel,
        preferGeminiFirst,
        temperature: 0.4,
        label: 'Subtitle Co-Pilot Chat',
      });

      const providerPrefix =
        routed.providerUsed === 'groq'
          ? 'Groq · '
          : routed.providerUsed === 'github'
          ? 'GitHub Models · '
          : '';

      const botMsg: ChatMessage = {
        id: `model-${Date.now()}`,
        role: 'model',
        text: routed.text,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        modelUsed: `${providerPrefix}${routed.modelUsed}`,
      };
      setMessages((prev) => [...prev, botMsg]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errBotMsg: ChatMessage = {
        id: `err-${Date.now()}`,
        role: 'model',
        text:
          uiLanguage === 'my'
            ? `ချိတ်ဆက်မှု အခက်အခဲ ဖြစ်ပေါ်နေပါသည် (${msg})။ Auto Smart သို့မဟုတ် Gemini 3.5 Flash Lite မော်ဒယ်ဖြင့် ထပ်မံစမ်းသပ်ကြည့်ပါ။`
            : `Unable to complete chat request (${msg}). Try switching to Auto Smart or Gemini 3.5 Flash Lite.`,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
      setMessages((prev) => [...prev, errBotMsg]);
    } finally {
      setIsSending(false);
    }
  };

  const handleClearChat = () => {
    const resetMsg: ChatMessage = {
      id: 'welcome-msg',
      role: 'model',
      text:
        uiLanguage === 'my'
          ? 'စကားပြောမှတ်တမ်းကို ရှင်းလင်းပြီးပါပြီ။ စာတန်းထိုး သို့မဟုတ် ဝေါဟာရများအကြောင်း အသစ်မေးမြန်းနိုင်ပါသည်။'
          : 'Conversation history cleared. Ask any subtitle localization or glossary question to begin.',
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      modelUsed: selectedModel,
    };
    setMessages([resetMsg]);
    localStorage.removeItem(CHAT_HISTORY_STORAGE_KEY);
  };

  const handleCopyText = (id: string, text: string) => {
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1800);
  };

  const quickPrompts =
    uiLanguage === 'my'
      ? [
          'လက်ရှိ စာတန်းထိုးများထဲမှ ပိုမိုသဘာဝကျအောင် ပြင်သင့်သည့် စာကြောင်းများကို အကြံပြုပေးပါ',
          'ဤဇာတ်လမ်းတွဲအတွက် ဇာတ်ကောင် နာမ်စား (ငါ/မင်း, ကျွန်တော်/ဆရာ) သုံးနှုန်းပုံ စစ်ပေးပါ',
          'လူငယ်အကြိုက် မြန်မာ Slang ဗန်းစကား အသုံးအနှုန်း ၁၀ ခု နမူနာပြပေးပါ',
        ]
      : [
          'Review the loaded subtitle lines and suggest smoother Perfect Myanmar & Slang rewrites',
          'Check character pronoun consistency (ငါ/မင်း vs ကျွန်တော်/ဆရာ) against our Glossary',
          'Give me 10 expressive Myanmar street slang expressions for action/drama scenes',
        ];

  return (
    <>
      {/* Floating Bottom-Right AI Co-Pilot FAB (safely offset above mobile bottom nav) */}
      {!isOpen && (
        <button
          type="button"
          onClick={() => setIsOpen(true)}
          aria-label={uiLanguage === 'my' ? 'AI Co-Pilot ဖွင့်ရန်' : 'Open AI Co-Pilot'}
          className="fixed bottom-20 lg:bottom-5 right-4 lg:right-5 z-40 inline-flex items-center gap-2 px-4 py-2.5 rounded-full bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold shadow-xl shadow-indigo-950/60 border border-indigo-400/50 transition-all cursor-pointer font-myanmar"
        >
          <Sparkles className="w-4 h-4 shrink-0 text-indigo-100" />
          <span>{uiLanguage === 'my' ? 'AI Co-Pilot' : 'AI Co-Pilot'}</span>
        </button>
      )}

      {/* Smooth Right-Side Slide-Over Co-Pilot Drawer */}
      {isOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Subtitle Localization AI Co-Pilot"
          className="fixed inset-0 z-50 flex justify-end bg-slate-950/60 backdrop-blur-[2px]"
          onClick={() => setIsOpen(false)}
        >
          <aside
            className="w-full max-w-md h-full bg-slate-950 border-l border-slate-800 shadow-2xl flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Drawer Header */}
            <div className="px-4 py-3 bg-slate-900/90 border-b border-slate-800 flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-indigo-600/20 border border-indigo-500/35 flex items-center justify-center text-indigo-400 shrink-0">
                  <Sparkles className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h2 className="text-sm font-bold text-slate-100 font-myanmar truncate">
                    {uiLanguage === 'my' ? 'AI Co-Pilot အကြံပေး' : 'AI Co-Pilot'}
                  </h2>
                  <p className="text-[11px] text-slate-400 font-myanmar truncate">
                    {uiLanguage === 'my'
                      ? `Glossary ${glossaryEntries.length} · စာတန်း ${segments.length} ကြောင်း ချိတ်ထားသည်`
                      : `Context: ${glossaryEntries.length} glossary · ${segments.length} lines`}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={handleClearChat}
                  title={uiLanguage === 'my' ? 'မှတ်တမ်းရှင်းရန်' : 'Clear chat history'}
                  className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-rose-400 border border-slate-800 transition-colors cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setIsOpen(false)}
                  title={uiLanguage === 'my' ? 'ပိတ်မည် (Esc)' : 'Close (Esc)'}
                  className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-white border border-slate-800 transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Compact Role & Model Controls */}
            <div className="px-4 py-2.5 bg-slate-900/40 border-b border-slate-800/80 grid grid-cols-1 gap-2 shrink-0">
              <div className="grid grid-cols-2 gap-2">
                <select
                  aria-label="Co-Pilot Role"
                  value={selectedRole}
                  onChange={(e) => setSelectedRole(e.target.value as ChatbotRoleId)}
                  className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1.5 text-[11px] text-slate-200 font-myanmar focus:outline-none focus:border-indigo-500"
                >
                  {ROLE_OPTIONS.map((r) => (
                    <option key={r.id} value={r.id}>
                      {uiLanguage === 'my' ? r.labelMy : r.labelEn}
                    </option>
                  ))}
                </select>

                <select
                  aria-label="Co-Pilot Model"
                  value={selectedModel}
                  onChange={(e) => setSelectedModel(e.target.value as ChatbotModelId)}
                  className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1.5 text-[11px] text-slate-200 font-mono-tabular focus:outline-none focus:border-indigo-500"
                >
                  {MODEL_OPTIONS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {uiLanguage === 'my' ? m.labelMy : m.labelEn}
                    </option>
                  ))}
                </select>
              </div>

              {/* Compact Quick Prompt Starters */}
              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                {quickPrompts.map((qp, idx) => (
                  <button
                    key={idx}
                    type="button"
                    disabled={isSending}
                    onClick={() => void handleSendMessage(qp)}
                    className="px-2.5 py-1 text-[10px] rounded-md bg-slate-900 hover:bg-slate-800 text-indigo-300 border border-slate-800 transition-colors cursor-pointer font-myanmar whitespace-nowrap shrink-0 max-w-[240px] truncate"
                    title={qp}
                  >
                    {qp}
                  </button>
                ))}
              </div>
            </div>

            {/* Scrollable Conversation Thread */}
            <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-slate-950">
              {messages.map((msg) => {
                const isUser = msg.role === 'user';
                return (
                  <div
                    key={msg.id}
                    className={`flex items-start gap-2.5 ${isUser ? 'justify-end' : 'justify-start'}`}
                  >
                    {!isUser && (
                      <div className="w-6 h-6 rounded-md bg-indigo-600/20 border border-indigo-500/30 flex items-center justify-center text-indigo-400 shrink-0 mt-0.5">
                        <Bot className="w-3.5 h-3.5" />
                      </div>
                    )}

                    <div
                      className={`max-w-[85%] rounded-xl px-3.5 py-2.5 text-xs leading-relaxed space-y-1.5 font-myanmar ${
                        isUser
                          ? 'bg-indigo-600 text-white'
                          : 'bg-slate-900 border border-slate-800 text-slate-100'
                      }`}
                    >
                      <div className="whitespace-pre-wrap break-words">{msg.text}</div>

                      <div
                        className={`flex items-center justify-between gap-2 pt-1 text-[10px] font-mono-tabular ${
                          isUser ? 'text-indigo-200' : 'text-slate-400'
                        }`}
                      >
                        <span className="truncate">
                          {msg.timestamp}
                          {msg.modelUsed ? ` · ${msg.modelUsed}` : ''}
                        </span>

                        {!isUser && (
                          <button
                            type="button"
                            onClick={() => handleCopyText(msg.id, msg.text)}
                            className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-200 transition-colors cursor-pointer shrink-0"
                          >
                            {copiedId === msg.id ? (
                              <>
                                <Check className="w-3 h-3 text-emerald-400" />
                                <span className="text-emerald-400">Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                        )}
                      </div>
                    </div>

                    {isUser && (
                      <div className="w-6 h-6 rounded-md bg-slate-800 border border-slate-700 flex items-center justify-center text-slate-300 shrink-0 mt-0.5">
                        <User className="w-3.5 h-3.5" />
                      </div>
                    )}
                  </div>
                );
              })}

              {isSending && (
                <div className="flex items-center gap-2.5 text-xs text-slate-400 font-myanmar pl-1">
                  <Bot className="w-4 h-4 text-indigo-400 animate-spin shrink-0" />
                  <span>
                    {uiLanguage === 'my'
                      ? `${selectedModel} ဖြင့် စဉ်းစားနေပါသည်...`
                      : `Thinking with ${selectedModel}...`}
                  </span>
                </div>
              )}

              <div ref={threadEndRef} />
            </div>

            {/* Pinned Chat Input Form */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleSendMessage();
              }}
              className="p-3 bg-slate-900/90 border-t border-slate-800 flex items-center gap-2 shrink-0"
            >
              <input
                type="text"
                value={input}
                disabled={isSending}
                onChange={(e) => setInput(e.target.value)}
                placeholder={
                  uiLanguage === 'my'
                    ? 'စာကြောင်းပြင်ခိုင်းရန် သို့မဟုတ် ဝေါဟာရမေးရန်...'
                    : 'Ask to polish a line or check a term...'
                }
                className="flex-1 min-w-0 bg-slate-950 border border-slate-800 focus:border-indigo-500 focus:outline-none rounded-lg px-3 py-2 text-xs text-slate-100 font-myanmar"
              />
              <button
                type="submit"
                disabled={!input.trim() || isSending}
                className="inline-flex items-center justify-center gap-1 px-3.5 py-2 text-xs font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white transition-colors whitespace-nowrap shrink-0 disabled:opacity-45 cursor-pointer font-myanmar"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{uiLanguage === 'my' ? 'ပို့မည်' : 'Send'}</span>
              </button>
            </form>
          </aside>
        </div>
      )}
    </>
  );
};
