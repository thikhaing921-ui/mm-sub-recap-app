import React, { useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Plus,
  Trash2,
  Download,
  Upload,
  Sparkles,
  Loader2,
  Edit3,
  Check,
  X,
  FolderPlus,
  GitMerge,
} from 'lucide-react';
import { GlossaryEntry, SeriesProfile, UILanguage } from '../types/subtitle';

export function mergeDuplicateGlossaryEntries(entries: GlossaryEntry[]): {
  mergedEntries: GlossaryEntry[];
  removedCount: number;
  mergedTermNames: string[];
} {
  const byTermKey = new Map<string, GlossaryEntry>();
  const passthroughEmptyEntries: GlossaryEntry[] = [];
  const mergedTermNamesSet = new Set<string>();
  let removedCount = 0;

  for (const entry of entries) {
    const trimmedOriginal = entry.originalTerm.trim();
    if (!trimmedOriginal) {
      passthroughEmptyEntries.push(entry);
      continue;
    }

    const key = trimmedOriginal.toLowerCase();
    const existing = byTermKey.get(key);

    if (!existing) {
      byTermKey.set(key, {
        ...entry,
        originalTerm: trimmedOriginal,
        myanmarTranslation: entry.myanmarTranslation.trim(),
        pronounNote: entry.pronounNote.trim(),
      });
    } else {
      removedCount++;
      mergedTermNamesSet.add(existing.originalTerm);

      const mergedMyanmar =
        existing.myanmarTranslation.trim() || entry.myanmarTranslation.trim();

      const rawParts = [existing.pronounNote, entry.pronounNote]
        .flatMap((note) =>
          note
            .split(/\s*(?:;|·|\|)\s*/)
            .map((part) => part.trim())
            .filter(Boolean)
        );

      const uniqueNotes: string[] = [];
      for (const part of rawParts) {
        const lowerPart = part.toLowerCase();
        const alreadyCovered = uniqueNotes.some(
          (u) =>
            u.toLowerCase() === lowerPart ||
            u.toLowerCase().includes(lowerPart)
        );
        if (!alreadyCovered) {
          const shorterIdx = uniqueNotes.findIndex((u) =>
            lowerPart.includes(u.toLowerCase())
          );
          if (shorterIdx !== -1) {
            uniqueNotes[shorterIdx] = part;
          } else {
            uniqueNotes.push(part);
          }
        }
      }

      byTermKey.set(key, {
        ...existing,
        myanmarTranslation: mergedMyanmar,
        pronounNote: uniqueNotes.join(' · '),
      });
    }
  }

  return {
    mergedEntries: [...Array.from(byTermKey.values()), ...passthroughEmptyEntries],
    removedCount,
    mergedTermNames: Array.from(mergedTermNamesSet),
  };
}

interface GlossaryDrawerProps {
  uiLanguage: UILanguage;
  profiles: SeriesProfile[];
  activeProfileId: string;
  onSelectProfile: (profileId: string) => void;
  onCreateProfile: (name: string) => void;
  onRenameProfile: (profileId: string, newName: string) => void;
  onDeleteProfile: (profileId: string) => void;
  onUpdateEntries: (entries: GlossaryEntry[]) => void;
  onImportProfileJson: (importedEntries: GlossaryEntry[], importedName?: string) => void;
  onAutoExtractFromTranscript: () => Promise<void>;
  isExtractingGlossary: boolean;
  canAutoExtract: boolean;
}

export const GlossaryDrawer: React.FC<GlossaryDrawerProps> = ({
  uiLanguage,
  profiles,
  activeProfileId,
  onSelectProfile,
  onCreateProfile,
  onRenameProfile,
  onDeleteProfile,
  onUpdateEntries,
  onImportProfileJson,
  onAutoExtractFromTranscript,
  isExtractingGlossary,
  canAutoExtract,
}) => {
  const [isCreatingProfile, setIsCreatingProfile] = useState<boolean>(false);
  const [newProfileName, setNewProfileName] = useState<string>('');
  const [isRenamingProfile, setIsRenamingProfile] = useState<boolean>(false);
  const [renameValue, setRenameValue] = useState<string>('');
  const [importError, setImportError] = useState<string | null>(null);
  const [mergeFeedback, setMergeFeedback] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeProfile =
    profiles.find((p) => p.id === activeProfileId) || profiles[0];
  const entries = activeProfile?.entries || [];
  const validRuleCount = entries.filter(
    (e) => e.originalTerm.trim() !== '' && e.myanmarTranslation.trim() !== ''
  ).length;

  const duplicateInfo = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of entries) {
      const key = entry.originalTerm.trim().toLowerCase();
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const duplicateKeys = new Set<string>();
    let extraRows = 0;
    for (const [key, count] of counts.entries()) {
      if (count > 1) {
        duplicateKeys.add(key);
        extraRows += count - 1;
      }
    }
    return { duplicateKeys, extraRows };
  }, [entries]);

  const handleMergeDuplicates = () => {
    const { mergedEntries, removedCount, mergedTermNames } =
      mergeDuplicateGlossaryEntries(entries);

    if (removedCount === 0) {
      setMergeFeedback(
        uiLanguage === 'my'
          ? 'ထပ်နေသော ဝေါဟာရ မရှိပါ — အဘိဓာန် သန့်ရှင်းနေပါသည်။'
          : 'No duplicate terms found.'
      );
      setTimeout(() => setMergeFeedback(null), 3500);
      return;
    }

    onUpdateEntries(mergedEntries);
    const sampleNames = mergedTermNames.slice(0, 4).join(', ');
    setMergeFeedback(
      uiLanguage === 'my'
        ? `ထပ်နေသော ဝေါဟာရ ${removedCount} ခု (${sampleNames}) ကို ပေါင်းစည်းပြီးပါပြီ။`
        : `Merged ${removedCount} duplicate term(s) (${sampleNames}).`
    );
    setTimeout(() => setMergeFeedback(null), 4500);
  };

  const handleAddRow = () => {
    const nextEntry: GlossaryEntry = {
      id: `gloss-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      originalTerm: '',
      myanmarTranslation: '',
      pronounNote: '',
    };
    onUpdateEntries([...entries, nextEntry]);
  };

  const handleUpdateRow = (id: string, changes: Partial<GlossaryEntry>) => {
    onUpdateEntries(
      entries.map((entry) => (entry.id === id ? { ...entry, ...changes } : entry))
    );
  };

  const handleDeleteRow = (id: string) => {
    onUpdateEntries(entries.filter((entry) => entry.id !== id));
  };

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newProfileName.trim();
    if (!trimmed) return;
    onCreateProfile(trimmed);
    setNewProfileName('');
    setIsCreatingProfile(false);
  };

  const handleRenameSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = renameValue.trim();
    if (!trimmed || !activeProfile) return;
    onRenameProfile(activeProfile.id, trimmed);
    setIsRenamingProfile(false);
  };

  const handleExportJson = () => {
    if (!activeProfile) return;
    const exportPayload = {
      profileName: activeProfile.name,
      exportedAt: new Date().toISOString(),
      entries: activeProfile.entries,
    };
    const blob = new Blob([JSON.stringify(exportPayload, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    const safeName = activeProfile.name
      .toLowerCase()
      .replace(/[^a-z0-9\u1000-\u109f]+/gi, '_')
      .replace(/^_+|_+$/g, '');
    anchor.href = url;
    anchor.download = `${safeName || 'series'}_glossary.json`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  };

  const handleImportFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    setImportError(null);
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const rawArray = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.entries)
        ? parsed.entries
        : null;

      if (!rawArray) {
        throw new Error('JSON file must contain an `entries` array.');
      }

      const normalized: GlossaryEntry[] = rawArray
        .map((item: Record<string, unknown>, idx: number) => ({
          id: `imp-${Date.now()}-${idx}`,
          originalTerm: String(item.originalTerm ?? item.original ?? '').trim(),
          myanmarTranslation: String(item.myanmarTranslation ?? item.myanmar ?? item.burmese ?? '').trim(),
          pronounNote: String(item.pronounNote ?? item.note ?? item.pronoun ?? '').trim(),
        }))
        .filter((item: GlossaryEntry) => item.originalTerm || item.myanmarTranslation);

      onImportProfileJson(
        normalized,
        typeof parsed?.profileName === 'string' ? parsed.profileName : undefined
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setImportError(msg);
    } finally {
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  return (
    <section
      id="glossary"
      aria-label="Series Glossary and Character Bible"
      className="space-y-3"
    >
      {/* 1. Compact Header & Auto-Extract CTA */}
      <div className="bg-slate-950/90 border border-slate-800/90 rounded-lg p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <BookOpen className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
            <h2 className="text-xs font-semibold text-slate-100 truncate font-myanmar">
              {uiLanguage === 'my'
                ? 'ဇာတ်ကောင် နှင့် အသုံးအနှုန်း အဘိဓာန်'
                : 'Series Glossary & Character Bible'}
            </h2>
          </div>
          <span className="text-[11px] font-mono-tabular text-indigo-400 shrink-0">
            {validRuleCount} rules
          </span>
        </div>

        <button
          type="button"
          disabled={!canAutoExtract || isExtractingGlossary}
          onClick={onAutoExtractFromTranscript}
          className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white transition-colors whitespace-nowrap disabled:opacity-50 cursor-pointer font-myanmar"
        >
          {isExtractingGlossary ? (
            <>
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>
                {uiLanguage === 'my'
                  ? 'ဇာတ်ကောင်အမည်များ ရှာဖွေနေသည်...'
                  : 'Extracting Names...'}
              </span>
            </>
          ) : (
            <>
              <Sparkles className="w-3.5 h-3.5" />
              <span>
                {uiLanguage === 'my'
                  ? 'စာတန်းမှ ဇာတ်ကောင်အမည် အလိုအလျောက် ဆွဲထုတ်ရန်'
                  : 'Auto-Extract Names from Transcript'}
              </span>
            </>
          )}
        </button>
      </div>

      {/* 2. Series Profile Selector & Actions */}
      <div className="bg-slate-950/90 border border-slate-800/90 rounded-lg p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-1.5">
          {!isRenamingProfile ? (
            <select
              id="series-profile-select"
              value={activeProfile?.id || ''}
              onChange={(e) => onSelectProfile(e.target.value)}
              className="flex-1 min-w-0 bg-slate-900 border border-slate-800 focus:border-indigo-500 focus:outline-none rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-100 font-myanmar transition-colors"
            >
              {profiles.map((prof) => (
                <option key={prof.id} value={prof.id}>
                  {prof.name} ({prof.entries.length})
                </option>
              ))}
            </select>
          ) : (
            <form onSubmit={handleRenameSubmit} className="flex-1 flex items-center gap-1">
              <input
                type="text"
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                placeholder="Profile name..."
                className="flex-1 min-w-0 bg-slate-900 border border-indigo-500 focus:outline-none rounded-lg px-2 py-1 text-xs text-slate-100"
                autoFocus
              />
              <button
                type="submit"
                className="p-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white cursor-pointer"
              >
                <Check className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => setIsRenamingProfile(false)}
                className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            </form>
          )}

          {!isRenamingProfile && activeProfile && (
            <button
              type="button"
              onClick={() => {
                setRenameValue(activeProfile.name);
                setIsRenamingProfile(true);
                setIsCreatingProfile(false);
              }}
              title="Rename Profile"
              className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-800 cursor-pointer shrink-0"
            >
              <Edit3 className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              setIsCreatingProfile((prev) => !prev);
              setIsRenamingProfile(false);
            }}
            title="New Series Profile"
            className="p-1.5 rounded-lg bg-indigo-600/15 hover:bg-indigo-600/25 text-indigo-300 border border-indigo-500/30 cursor-pointer shrink-0"
          >
            <FolderPlus className="w-3.5 h-3.5" />
          </button>

          {profiles.length > 1 && activeProfile && (
            <button
              type="button"
              onClick={() => onDeleteProfile(activeProfile.id)}
              title="Delete Profile"
              className="p-1.5 rounded-lg bg-slate-900 hover:bg-red-950/40 text-slate-400 hover:text-red-400 border border-slate-800 cursor-pointer shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {isCreatingProfile && (
          <form onSubmit={handleCreateSubmit} className="flex items-center gap-1.5">
            <input
              type="text"
              value={newProfileName}
              onChange={(e) => setNewProfileName(e.target.value)}
              placeholder={
                uiLanguage === 'my'
                  ? 'Series အမည်သစ်...'
                  : 'New series name...'
              }
              className="flex-1 min-w-0 bg-slate-900 border border-indigo-500 focus:outline-none rounded-lg px-2.5 py-1 text-xs text-slate-100"
              autoFocus
            />
            <button
              type="submit"
              className="px-2.5 py-1 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
            >
              Create
            </button>
          </form>
        )}

        {/* Quick Toolbar: Add + Merge + Import/Export JSON */}
        <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-slate-800/70">
          <button
            type="button"
            onClick={handleAddRow}
            className="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-md bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/30 transition-colors whitespace-nowrap cursor-pointer font-myanmar"
          >
            <Plus className="w-3 h-3" />
            <span>{uiLanguage === 'my' ? 'အသစ်ထည့်ရန်' : 'Add Term'}</span>
          </button>

          <button
            type="button"
            onClick={handleMergeDuplicates}
            disabled={entries.length < 2}
            className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md border transition-colors whitespace-nowrap disabled:opacity-50 cursor-pointer font-myanmar ${
              duplicateInfo.extraRows > 0
                ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                : 'bg-slate-900 text-slate-300 border-slate-800'
            }`}
          >
            <GitMerge className="w-3 h-3 text-amber-400" />
            <span>
              {uiLanguage === 'my' ? 'ပေါင်းစည်းရန်' : 'Merge'}
              {duplicateInfo.extraRows > 0 ? ` (${duplicateInfo.extraRows})` : ''}
            </span>
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            title="Import JSON"
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-800 cursor-pointer"
          >
            <Upload className="w-3 h-3 text-indigo-400" />
            <span>Import</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            onChange={handleImportFileChange}
            className="hidden"
          />

          <button
            type="button"
            onClick={handleExportJson}
            disabled={entries.length === 0}
            title="Export JSON"
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-800 disabled:opacity-50 cursor-pointer"
          >
            <Download className="w-3 h-3 text-emerald-400" />
            <span>Export</span>
          </button>
        </div>
      </div>

      {mergeFeedback && (
        <div className="flex items-center justify-between gap-2 text-[11px] text-emerald-300 bg-emerald-950/30 border border-emerald-500/30 rounded-lg px-2.5 py-1.5 font-myanmar">
          <span>{mergeFeedback}</span>
          <button
            type="button"
            onClick={() => setMergeFeedback(null)}
            className="text-slate-400 hover:text-slate-200 cursor-pointer"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {importError && (
        <p className="text-[11px] text-red-400 bg-red-950/30 border border-red-500/30 rounded-lg px-2.5 py-1.5">
          {importError}
        </p>
      )}

      {/* 3. Compact Scrollable Glossary Entries List */}
      <div className="space-y-2 max-h-[420px] overflow-y-auto pr-0.5">
        {entries.length === 0 ? (
          <div className="py-6 px-3 text-center text-xs text-slate-500 bg-slate-950/60 border border-slate-800/80 rounded-lg font-myanmar">
            {uiLanguage === 'my'
              ? 'ဝေါဟာရ မရှိသေးပါ။ "အသစ်ထည့်ရန်" သို့မဟုတ် အပေါ်ရှိ Auto-Extract ကိုနှိပ်ပါ။'
              : 'No glossary terms yet. Click "Add Term" or "Auto-Extract".'}
          </div>
        ) : (
          entries.map((entry, idx) => {
            const isDuplicateTerm = duplicateInfo.duplicateKeys.has(
              entry.originalTerm.trim().toLowerCase()
            );
            return (
              <div
                key={entry.id}
                className={`p-2.5 rounded-lg border space-y-1.5 transition-colors ${
                  isDuplicateTerm
                    ? 'bg-amber-950/20 border-amber-500/50'
                    : 'bg-slate-950/80 border-slate-800/90'
                }`}
              >
                <div className="flex items-center gap-1.5">
                  <span className="text-[10px] font-mono-tabular text-slate-500 w-5 shrink-0">
                    #{idx + 1}
                  </span>
                  <input
                    type="text"
                    value={entry.originalTerm}
                    onChange={(e) =>
                      handleUpdateRow(entry.id, { originalTerm: e.target.value })
                    }
                    placeholder={uiLanguage === 'my' ? 'မူရင်းအမည် (Original)' : 'Original Term'}
                    className="flex-1 min-w-0 bg-slate-900 border border-slate-800 focus:border-indigo-500 focus:outline-none rounded px-2 py-1 text-xs text-slate-100 placeholder-slate-600"
                  />
                  <input
                    type="text"
                    value={entry.myanmarTranslation}
                    onChange={(e) =>
                      handleUpdateRow(entry.id, {
                        myanmarTranslation: e.target.value,
                      })
                    }
                    placeholder={uiLanguage === 'my' ? 'မြန်မာအမည်' : 'Myanmar Name'}
                    className="flex-1 min-w-0 bg-slate-900 border border-slate-800 focus:border-indigo-500 focus:outline-none rounded px-2 py-1 text-xs text-emerald-200 placeholder-slate-600 font-myanmar"
                  />
                  <button
                    type="button"
                    onClick={() => handleDeleteRow(entry.id)}
                    aria-label={`Delete glossary term ${entry.originalTerm}`}
                    className="p-1 text-slate-500 hover:text-red-400 transition-colors cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                <input
                  type="text"
                  value={entry.pronounNote}
                  onChange={(e) =>
                    handleUpdateRow(entry.id, { pronounNote: e.target.value })
                  }
                  placeholder={
                    uiLanguage === 'my'
                      ? 'နာမ်စား/ဆက်ဆံရေး မှတ်ချက် (ဥပမာ - ငါ/မင်း သုံးရန်)'
                      : 'Pronoun / relationship note...'
                  }
                  className="w-full bg-slate-900/70 border border-slate-800/80 focus:border-indigo-500 focus:outline-none rounded px-2 py-1 text-[11px] text-slate-300 placeholder-slate-600 font-myanmar"
                />
              </div>
            );
          })
        )}
      </div>
    </section>
  );
};
