import React, { useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Plus,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { AppSettings } from '../types/subtitle';
import { getTotalConfiguredApiKeys } from '../utils/translationStyle';
import { resetAllRouterCooldowns } from '../services/aiTaskRouter';
import { clearKeyHealth } from '../utils/keyHealthStore';
import { ApiQuotaTracker } from './ApiQuotaTracker';

export type ApiKeysModalTab = 'keys' | 'usage';

interface ApiKeysModalProps {
  isOpen: boolean;
  initialTab?: ApiKeysModalTab;
  onClose: () => void;
  settings: AppSettings;
  onSaveSettings: (newSettings: AppSettings) => void;
  onClearKeys?: () => void;
}

function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length <= 10) return '••••••••';
  return `${trimmed.slice(0, 6)}••••${trimmed.slice(-4)}`;
}

function parseMultiApiKeys(raw: string): string[] {
  return Array.from(
    new Set(
      (raw || '')
        .split(/[\r\n,;\s]+/)
        .map((k) => k.trim())
        .filter((k) => k.length >= 8)
    )
  );
}

export const ApiKeysModal: React.FC<ApiKeysModalProps> = ({
  isOpen,
  initialTab = 'keys',
  onClose,
  settings,
  onSaveSettings,
  onClearKeys,
}) => {
  const isMy = settings.uiLanguage === 'my';
  const [activeTab, setActiveTab] = useState<ApiKeysModalTab>(initialTab);

  const [geminiKeyInput, setGeminiKeyInput] = useState<string>('');
  const [groqKeyInput, setGroqKeyInput] = useState<string>('');
  const [githubKeyInput, setGithubKeyInput] = useState<string>('');

  const [showGeminiKey, setShowGeminiKey] = useState<boolean>(false);
  const [showGroqKey, setShowGroqKey] = useState<boolean>(false);
  const [showGitHubKey, setShowGitHubKey] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
    }
  }, [isOpen, initialTab]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const showTempFeedback = (msgMy: string, msgEn: string) => {
    setFeedback(isMy ? msgMy : msgEn);
    window.setTimeout(() => setFeedback(null), 3000);
  };

  const geminiPool = settings.geminiApiKeyPool || [];
  const groqPool = settings.groqApiKeyPool || [];
  const githubPool = settings.githubApiKeyPool || [];
  const keyCounts = getTotalConfiguredApiKeys(settings);

  const handleSaveInputsToPool = () => {
    const parsedGemini = parseMultiApiKeys(geminiKeyInput);
    const parsedGroq = parseMultiApiKeys(groqKeyInput);
    const parsedGitHub = parseMultiApiKeys(githubKeyInput);

    const totalNew = parsedGemini.length + parsedGroq.length + parsedGitHub.length;
    if (totalNew === 0) {
      showTempFeedback(
        'ထည့်သွင်းရန် API Key အသစ် ရိုက်ထည့်ပါ သို့မဟုတ် Paste လုပ်ပါ။',
        'Paste at least one valid API key to add to your pool.'
      );
      return;
    }

    const nextGeminiPool = Array.from(new Set([...parsedGemini, ...geminiPool]));
    const nextGroqPool = Array.from(new Set([...parsedGroq, ...groqPool]));
    const nextGitHubPool = Array.from(new Set([...parsedGitHub, ...githubPool]));

    const activeGemini = parsedGemini[0] || settings.geminiApiKey || nextGeminiPool[0] || '';
    const activeGroq = parsedGroq[0] || settings.groqApiKey || nextGroqPool[0] || '';
    const activeGitHub =
      parsedGitHub[0] || settings.githubApiKey || nextGitHubPool[0] || '';

    setGeminiKeyInput('');
    setGroqKeyInput('');
    setGithubKeyInput('');

    onSaveSettings({
      ...settings,
      geminiApiKey: activeGemini,
      geminiApiKeyPool: nextGeminiPool,
      groqApiKey: activeGroq,
      groqApiKeyPool: nextGroqPool,
      githubApiKey: activeGitHub,
      githubApiKeyPool: nextGitHubPool,
    });
    resetAllRouterCooldowns(true);

    showTempFeedback(
      `API Key ${totalNew} ခုကို Pool ထဲသို့ သိမ်းဆည်းပြီးပါပြီ။`,
      `Added ${totalNew} API key(s) to your pool.`
    );
  };

  const handleSelectKey = (provider: 'gemini' | 'groq' | 'github', key: string) => {
    const providerLabel = provider === 'github' ? 'GITHUB MODELS' : provider.toUpperCase();
    if (provider === 'gemini') {
      onSaveSettings({ ...settings, geminiApiKey: key });
    } else if (provider === 'groq') {
      onSaveSettings({ ...settings, groqApiKey: key });
    } else {
      onSaveSettings({ ...settings, githubApiKey: key });
    }
    resetAllRouterCooldowns(true);
    showTempFeedback(
      `${providerLabel} Key (${maskApiKey(key)}) သို့ ပြောင်းသုံးပြီးပါပြီ။`,
      `Switched active ${providerLabel} key to ${maskApiKey(key)}.`
    );
  };

  const handleRemoveKey = (provider: 'gemini' | 'groq' | 'github', keyToRemove: string) => {
    if (provider === 'gemini') {
      const remaining = geminiPool.filter((k) => k !== keyToRemove);
      const nextActive =
        settings.geminiApiKey === keyToRemove ? remaining[0] || '' : settings.geminiApiKey || '';
      onSaveSettings({ ...settings, geminiApiKey: nextActive, geminiApiKeyPool: remaining });
    } else if (provider === 'groq') {
      const remaining = groqPool.filter((k) => k !== keyToRemove);
      const nextActive =
        settings.groqApiKey === keyToRemove ? remaining[0] || '' : settings.groqApiKey || '';
      onSaveSettings({ ...settings, groqApiKey: nextActive, groqApiKeyPool: remaining });
    } else {
      const remaining = githubPool.filter((k) => k !== keyToRemove);
      const nextActive =
        settings.githubApiKey === keyToRemove
          ? remaining[0] || ''
          : settings.githubApiKey || '';
      onSaveSettings({
        ...settings,
        githubApiKey: nextActive,
        githubApiKeyPool: remaining,
      });
    }
    clearKeyHealth(provider, keyToRemove);
    resetAllRouterCooldowns(true, provider);
    showTempFeedback(
      `Key (${maskApiKey(keyToRemove)}) ကို ဖျက်ပြီးပါပြီ။`,
      `Removed key ${maskApiKey(keyToRemove)}.`
    );
  };

  const handleClearProvider = (provider: 'gemini' | 'groq' | 'github') => {
    const providerLabel = provider === 'github' ? 'GitHub Models' : provider.toUpperCase();
    if (provider === 'gemini') {
      setGeminiKeyInput('');
      onSaveSettings({ ...settings, geminiApiKey: '', geminiApiKeyPool: [] });
    } else if (provider === 'groq') {
      setGroqKeyInput('');
      onSaveSettings({ ...settings, groqApiKey: '', groqApiKeyPool: [] });
    } else {
      setGithubKeyInput('');
      onSaveSettings({ ...settings, githubApiKey: '', githubApiKeyPool: [] });
    }
    clearKeyHealth(provider);
    resetAllRouterCooldowns(true, provider);
    showTempFeedback(
      `${providerLabel} Key အားလုံး ဖျက်ပြီးပါပြီ။`,
      `Cleared all ${providerLabel} keys.`
    );
  };

  const handleClearAll = () => {
    setGeminiKeyInput('');
    setGroqKeyInput('');
    setGithubKeyInput('');
    if (onClearKeys) {
      onClearKeys();
    } else {
      onSaveSettings({
        ...settings,
        geminiApiKey: '',
        geminiApiKeyPool: [],
        groqApiKey: '',
        groqApiKeyPool: [],
        githubApiKey: '',
        githubApiKeyPool: [],
      });
    }
    clearKeyHealth();
    resetAllRouterCooldowns(true);
    showTempFeedback(
      'သိမ်းထားသော API Key အားလုံးကို ဖျက်ပြီးပါပြီ။',
      'Cleared all saved API keys.'
    );
  };

  const renderProviderPoolSection = (opts: {
    provider: 'gemini' | 'groq' | 'github';
    title: string;
    roleNote: string;
    placeholder: string;
    inputValue: string;
    onChangeInput: (val: string) => void;
    showPassword: boolean;
    onToggleShow: () => void;
    activeKey: string;
    pool: string[];
    accentText: string;
    activeBg: string;
    helpUrl: string;
    helpLabel: string;
  }) => {
    const orderedPool = Array.from(
      new Set([...(opts.activeKey ? [opts.activeKey] : []), ...opts.pool])
    ).filter(Boolean);

    return (
      <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs">
              <span className={`font-semibold ${opts.accentText}`}>{opts.title}</span>
              <span className="text-slate-600" aria-hidden="true">
                ·
              </span>
              <span className="text-slate-400 font-myanmar truncate">{opts.roleNote}</span>
            </div>
          </div>

          <div className="flex items-center gap-3 text-[11px] shrink-0">
            <a
              href={opts.helpUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-indigo-400 hover:text-indigo-300 underline underline-offset-2 font-myanmar whitespace-nowrap"
            >
              {opts.helpLabel}
            </a>
            {orderedPool.length > 0 && (
              <button
                type="button"
                onClick={() => handleClearProvider(opts.provider)}
                className="text-slate-400 hover:text-rose-400 transition-colors cursor-pointer font-myanmar whitespace-nowrap"
              >
                {isMy ? 'အားလုံးဖျက်' : 'Clear'}
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative flex-1 min-w-0">
            <input
              type={opts.showPassword ? 'text' : 'password'}
              value={opts.inputValue}
              onChange={(e) => opts.onChangeInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleSaveInputsToPool();
                }
              }}
              placeholder={opts.placeholder}
              className="w-full bg-slate-900 border border-slate-700/90 focus:border-indigo-500 focus:outline-none rounded-lg pl-3 pr-9 py-2 text-xs text-slate-100 placeholder-slate-500 font-mono tabular-nums transition-colors"
            />
            <button
              type="button"
              onClick={opts.onToggleShow}
              aria-label={opts.showPassword ? 'Hide API key' : 'Show API key'}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 cursor-pointer"
            >
              {opts.showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>

        {orderedPool.length > 0 && (
          <div className="space-y-1.5 pt-1">
            <div className="text-[11px] text-slate-400 font-myanmar tabular-nums">
              {isMy
                ? `သိမ်းထားသော Key Pool (${orderedPool.length} ခု — Auto-Rotation အသင့်)`
                : `Saved Pool (${orderedPool.length} key${orderedPool.length > 1 ? 's' : ''} · Auto-rotation active)`}
            </div>
            <div className="space-y-1 max-h-32 overflow-y-auto pr-0.5">
              {orderedPool.map((k) => {
                const isActive = k === opts.activeKey;
                return (
                  <div
                    key={k}
                    className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-xs ${
                      isActive
                        ? `${opts.activeBg} text-slate-100`
                        : 'bg-slate-900/70 border-slate-800 text-slate-300'
                    }`}
                  >
                    <span className="font-mono tabular-nums truncate">{maskApiKey(k)}</span>
                    <div className="flex items-center gap-2 shrink-0">
                      {isActive ? (
                        <span className={`text-[11px] font-semibold font-myanmar ${opts.accentText}`}>
                          {isMy ? 'သုံးနေဆဲ' : 'Active'}
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleSelectKey(opts.provider, k)}
                          className="px-2 py-0.5 rounded bg-slate-800 hover:bg-indigo-600 text-slate-200 text-[11px] font-medium transition-colors cursor-pointer font-myanmar"
                        >
                          {isMy ? 'ပြောင်းသုံး' : 'Use'}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleRemoveKey(opts.provider, k)}
                        aria-label="Remove key"
                        className="p-1 rounded text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-2 sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={isMy ? 'API Key Pool နှင့် Quota စီမံခန့်ခွဲမှု' : 'API Keys & Quota Manager'}
    >
      <div
        className="w-full max-w-3xl max-h-[90vh] bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="px-4 sm:px-5 py-3.5 bg-slate-950/90 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-indigo-400 shrink-0">
              <KeyRound className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-slate-100 font-myanmar truncate">
                {isMy ? 'API Key Pool နှင့် Quota စီမံခန့်ခွဲမှု' : 'API Keys & Usage Monitor'}
              </h2>
              <p className="text-[11px] text-slate-400 font-myanmar tabular-nums truncate">
                {isMy
                  ? `Gemini ${keyCounts.geminiCount} · Groq ${keyCounts.groqCount} · GitHub ${keyCounts.githubCount} · Browser ထဲတွင်သာ လုံခြုံစွာသိမ်းသည်`
                  : `Gemini ${keyCounts.geminiCount} · Groq ${keyCounts.groqCount} · GitHub ${keyCounts.githubCount} · Stored locally in browser`}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label={isMy ? 'ပိတ်မည်' : 'Close'}
            className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-white border border-slate-800 transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 2-Tab Navigation */}
        <div className="px-4 sm:px-5 py-2.5 bg-slate-950/60 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0">
          <div className="inline-flex items-center gap-1 p-1 bg-slate-900 border border-slate-800 rounded-lg">
            <button
              type="button"
              onClick={() => setActiveTab('keys')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap font-myanmar ${
                activeTab === 'keys'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5" />
              <span>{isMy ? `API Key Pool (${keyCounts.totalCount})` : `Keys Pool (${keyCounts.totalCount})`}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('usage')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap font-myanmar ${
                activeTab === 'usage'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Activity className="w-3.5 h-3.5" />
              <span>{isMy ? 'Key စစ်ဆေးမှု & Quota' : 'Verify & Usage'}</span>
            </button>
          </div>

          {activeTab === 'keys' && keyCounts.totalCount > 0 && (
            <button
              type="button"
              onClick={handleClearAll}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-medium text-slate-400 hover:text-rose-300 bg-slate-900 hover:bg-rose-950/40 border border-slate-800 transition-colors cursor-pointer whitespace-nowrap font-myanmar"
            >
              <Trash2 className="w-3 h-3" />
              <span>{isMy ? 'Key အားလုံးဖျက်မည်' : 'Delete All Keys'}</span>
            </button>
          )}
        </div>

        {/* Feedback Banner */}
        {feedback && (
          <div className="px-4 sm:px-5 py-2 bg-emerald-950/50 border-b border-emerald-500/30 text-xs text-emerald-200 flex items-center gap-2 font-myanmar shrink-0">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>{feedback}</span>
          </div>
        )}

        {/* Modal Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
          {activeTab === 'keys' ? (
            <>
              <div className="flex items-start gap-2.5 text-xs text-slate-300 bg-slate-950/60 border border-slate-800/90 rounded-lg px-3.5 py-2.5 font-myanmar">
                <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                <span>
                  {isMy
                    ? 'Key များစွာ (ကော်မာ သို့မဟုတ် စာကြောင်းခွဲ၍) တစ်ပြိုင်နက် Paste ထည့်နိုင်ပါသည်။ 429 Limit ထိပါက အခြား Key နှင့် Provider များသို့ အလိုအလျောက် ပြောင်းပေးပါမည်။'
                    : 'Paste one or multiple keys (comma or space separated). Automatic zero-downtime key rotation handles 429 rate limits seamlessly.'}
                </span>
              </div>

              {renderProviderPoolSection({
                provider: 'gemini',
                title: 'Gemini API',
                roleNote: isMy
                  ? 'Stage 3 · မြန်မာဘာသာပြန် & Recap (gemini-4-hydrogen → gemini-3.1-flash-lite)'
                  : 'Stage 3 · Burmese Translation & Recap (gemini-4-hydrogen → gemini-3.1-flash-lite)',
                placeholder: 'AIzaSy... (Paste 1 or multiple Gemini keys)',
                inputValue: geminiKeyInput,
                onChangeInput: setGeminiKeyInput,
                showPassword: showGeminiKey,
                onToggleShow: () => setShowGeminiKey((v) => !v),
                activeKey: settings.geminiApiKey || '',
                pool: geminiPool,
                accentText: 'text-indigo-300',
                activeBg: 'bg-indigo-500/10 border-indigo-500/40',
                helpUrl: 'https://aistudio.google.com/apikey',
                helpLabel: isMy ? 'Gemini Key ယူရန်' : 'Get Gemini Key',
              })}

              {renderProviderPoolSection({
                provider: 'groq',
                title: 'Groq API',
                roleNote: isMy
                  ? 'Stage 1/2A · အသံဖမ်း Whisper STT & Free Text'
                  : 'Stage 1/2A · Whisper Audio STT & Free Text',
                placeholder: 'gsk_... (Paste 1 or multiple Groq keys)',
                inputValue: groqKeyInput,
                onChangeInput: setGroqKeyInput,
                showPassword: showGroqKey,
                onToggleShow: () => setShowGroqKey((v) => !v),
                activeKey: settings.groqApiKey || '',
                pool: groqPool,
                accentText: 'text-amber-300',
                activeBg: 'bg-amber-500/10 border-amber-500/40',
                helpUrl: 'https://console.groq.com/keys',
                helpLabel: isMy ? 'Groq Key ယူရန်' : 'Get Groq Key',
              })}

              {renderProviderPoolSection({
                provider: 'github',
                title: 'GitHub Models API',
                roleNote: isMy
                  ? 'Stage 2B · 1-Pass Vision OCR (gpt-4.1-mini → gpt-4.1 · Models: Read-only)'
                  : 'Stage 2B · 1-Pass Vision OCR (gpt-4.1-mini → gpt-4.1 · Models: Read-only)',
                placeholder: 'github_pat_... (Paste 1 or multiple GitHub Tokens with Models: Read-only)',
                inputValue: githubKeyInput,
                onChangeInput: setGithubKeyInput,
                showPassword: showGitHubKey,
                onToggleShow: () => setShowGitHubKey((v) => !v),
                activeKey: settings.githubApiKey || '',
                pool: githubPool,
                accentText: 'text-cyan-300',
                activeBg: 'bg-cyan-500/10 border-cyan-500/40',
                helpUrl: 'https://github.com/settings/personal-access-tokens/new',
                helpLabel: isMy ? 'GitHub Token ယူရန်' : 'Get GitHub Token',
              })}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleSaveInputsToPool}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors cursor-pointer font-myanmar"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>
                    {isMy ? 'API Key များ Pool ထဲ သိမ်းမည်' : 'Add / Save Keys to Pool'}
                  </span>
                </button>
              </div>
            </>
          ) : (
            <ApiQuotaTracker
              uiLanguage={settings.uiLanguage}
              geminiApiKey={settings.geminiApiKey || ''}
              geminiApiKeyPool={geminiPool}
              geminiModel={settings.geminiModel}
              groqApiKey={settings.groqApiKey || ''}
              groqApiKeyPool={groqPool}
              whisperModel={settings.whisperModel}
              githubApiKey={settings.githubApiKey || ''}
              githubApiKeyPool={githubPool}
              onSelectGeminiKey={(k) => handleSelectKey('gemini', k)}
              onSelectGroqKey={(k) => handleSelectKey('groq', k)}
              onSelectGitHubKey={(k) => handleSelectKey('github', k)}
            />
          )}
        </div>
      </div>
    </div>
  );
};
