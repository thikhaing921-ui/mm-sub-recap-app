import React, { useState } from 'react';
import { Download, Smartphone, Laptop, X, WifiOff, Check } from 'lucide-react';
import { useOnlineStatus, usePWAInstall } from '../hooks/usePWAInstall';
import { UILanguage } from '../types/subtitle';

interface PWAInstallButtonProps {
  uiLanguage: UILanguage;
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ uiLanguage }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showBuildModal, setShowBuildModal] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  const handleCopy = async (cmd: string, id: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(id);
      setTimeout(() => setCopiedCmd(null), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <>
      {!isInstalled && isInstallable ? (
        <button
          type="button"
          onClick={() => void install()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 font-myanmar"
        >
          <Download className="w-3.5 h-3.5 shrink-0" />
          <span>{uiLanguage === 'my' ? 'App သွင်းရန် (Install)' : 'Install App'}</span>
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setShowBuildModal(true)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-800 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 font-myanmar"
        >
          <Smartphone className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span>{uiLanguage === 'my' ? 'APK / Desktop သွင်းရန်' : 'APK / Desktop App'}</span>
        </button>
      )}

      {showBuildModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4">
          <div className="w-full max-w-lg rounded-2xl bg-slate-900 border border-slate-800 p-5 shadow-2xl space-y-4">
            <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <Smartphone className="w-4 h-4 text-emerald-400 shrink-0" />
                <h3 className="text-sm font-semibold text-slate-100 font-myanmar">
                  {uiLanguage === 'my'
                    ? 'Android APK နှင့် Desktop App သွင်းယူရန် (API Key လုံးဝမပါ)'
                    : 'Install as Android APK or Desktop App (Zero Bundled API Keys)'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowBuildModal(false)}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs text-slate-300 font-myanmar">
              {isInstallable && (
                <div className="bg-emerald-950/40 border border-emerald-500/40 rounded-xl p-3 space-y-2">
                  <p className="font-semibold text-emerald-200">
                    {uiLanguage === 'my'
                      ? '၁။ ချက်ချင်း တိုက်ရိုက်သွင်းရန် (1-Click PWA Install)'
                      : '1. Instant 1-Click App Install'}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      void install();
                      setShowBuildModal(false);
                    }}
                    className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-semibold flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <Download className="w-4 h-4" />
                    <span>
                      {uiLanguage === 'my'
                        ? 'ယခု စက်ထဲသို့ App တိုက်ရိုက်သွင်းမည်'
                        : 'Install App Now'}
                    </span>
                  </button>
                </div>
              )}

              {isIOS && (
                <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 space-y-1.5">
                  <p className="font-semibold text-slate-100">
                    {uiLanguage === 'my' ? 'iPhone / iPad တွင် သွင်းရန်' : 'Install on iOS Safari'}
                  </p>
                  <p className="text-slate-400">
                    {uiLanguage === 'my'
                      ? 'Safari ၏ Share ခလုတ်ကိုနှိပ်ပြီး "Add to Home Screen" ကို ရွေးပါ။'
                      : 'Tap the Share button in Safari and select "Add to Home Screen".'}
                  </p>
                </div>
              )}

              <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-emerald-300 flex items-center gap-1.5">
                    <Smartphone className="w-3.5 h-3.5" />
                    <span>
                      {uiLanguage === 'my'
                        ? 'Android (.apk) ဖိုင် ထုတ်ယူရန် (Capacitor)'
                        : 'Build Native Android (.apk) via Capacitor'}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopy(
                        'npm run build && npx cap add android && npx cap sync android && npx cap open android',
                        'apk'
                      )
                    }
                    className="px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[11px] text-slate-200 cursor-pointer flex items-center gap-1"
                  >
                    {copiedCmd === 'apk' ? <Check className="w-3 h-3 text-emerald-400" /> : null}
                    <span>{copiedCmd === 'apk' ? 'Copied' : 'Copy Command'}</span>
                  </button>
                </div>
                <code className="block bg-slate-900 border border-slate-800 rounded-lg p-2 text-[11px] font-mono text-slate-200 overflow-x-auto">
                  npm run build && npx cap add android && npx cap sync android
                </code>
              </div>

              <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-indigo-300 flex items-center gap-1.5">
                    <Laptop className="w-3.5 h-3.5" />
                    <span>
                      {uiLanguage === 'my'
                        ? 'Desktop App (Windows / Mac) အဖြစ် Run ရန်'
                        : 'Run as Native Desktop App (Electron)'}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopy('npx electron electron-main.cjs', 'desktop')}
                    className="px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[11px] text-slate-200 cursor-pointer flex items-center gap-1"
                  >
                    {copiedCmd === 'desktop' ? <Check className="w-3 h-3 text-emerald-400" /> : null}
                    <span>{copiedCmd === 'desktop' ? 'Copied' : 'Copy Command'}</span>
                  </button>
                </div>
                <code className="block bg-slate-900 border border-slate-800 rounded-lg p-2 text-[11px] font-mono text-slate-200 overflow-x-auto">
                  npx electron electron-main.cjs
                </code>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setShowBuildModal(false)}
              className="w-full py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer font-myanmar"
            >
              {uiLanguage === 'my' ? 'ပိတ်မည်' : 'Close'}
            </button>
          </div>
        </div>
      )}
    </>
  );
};

export const OfflineIndicator: React.FC<{ uiLanguage: UILanguage }> = ({ uiLanguage }) => {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;

  return (
    <div className="fixed top-3 right-3 z-50 flex items-center gap-2 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white shadow-lg font-myanmar">
      <WifiOff className="w-3.5 h-3.5 shrink-0" />
      <span>
        {uiLanguage === 'my'
          ? 'Offline Mode — သိမ်းဆည်းထားသော ဒေတာများဖြင့် အလုပ်လုပ်နေပါသည်'
          : 'Offline Mode — Cached workspace active'}
      </span>
    </div>
  );
};
