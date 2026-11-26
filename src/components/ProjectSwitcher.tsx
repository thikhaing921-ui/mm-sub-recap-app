import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Clock,
  Download,
  FileVideo,
  FolderKanban,
  FolderPlus,
  Loader2,
  Pencil,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { ProjectSummary, UILanguage } from '../types/subtitle';

interface ProjectSwitcherProps {
  uiLanguage: UILanguage;
  activeProjectId: string;
  activeProjectName: string;
  activeSegmentCount: number;
  savedProjects: ProjectSummary[];
  autoSaveStatus: 'saved' | 'saving';
  disabled?: boolean;
  onCreateNewProject: (name: string, keepSeriesPresets: boolean) => Promise<unknown>;
  onSwitchProject: (projectId: string) => Promise<boolean>;
  onRenameActiveProject: (newName: string) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
  onExportMmproj: () => Promise<{ filename: string }>;
  onImportMmproj: (
    file: File
  ) => Promise<
    { ok: true; projectName: string; segmentCount: number } | { ok: false; error: string }
  >;
}

function formatRelativeTime(timestamp: number, uiLanguage: UILanguage): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 45) {
    return uiLanguage === 'my' ? 'ယခုလေးတင်' : 'Just now';
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return uiLanguage === 'my' ? `${diffMin} မိနစ်အကြာ` : `${diffMin}m ago`;
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) {
    return uiLanguage === 'my' ? `${diffHr} နာရီအကြာ` : `${diffHr}h ago`;
  }
  const d = new Date(timestamp);
  return d.toLocaleDateString(uiLanguage === 'my' ? 'my-MM' : 'en-GB', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const ProjectSwitcher: React.FC<ProjectSwitcherProps> = ({
  uiLanguage,
  activeProjectId,
  activeProjectName,
  activeSegmentCount,
  savedProjects,
  autoSaveStatus,
  disabled = false,
  onCreateNewProject,
  onSwitchProject,
  onRenameActiveProject,
  onDeleteProject,
  onExportMmproj,
  onImportMmproj,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(activeProjectName);

  const [showNewForm, setShowNewForm] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [keepSeriesPresets, setKeepSeriesPresets] = useState(true);

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setRenameDraft(activeProjectName);
  }, [activeProjectName]);

  useEffect(() => {
    if (isRenaming) {
      window.setTimeout(() => renameInputRef.current?.select(), 20);
    }
  }, [isRenaming]);

  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(null), 4500);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  useEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
        setIsRenaming(false);
        setConfirmDeleteId(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsOpen(false);
        setIsRenaming(false);
        setConfirmDeleteId(null);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  const handleCommitRename = async () => {
    const clean = renameDraft.trim();
    if (!clean) {
      setRenameDraft(activeProjectName);
      setIsRenaming(false);
      return;
    }
    if (clean !== activeProjectName) {
      setIsBusy(true);
      try {
        await onRenameActiveProject(clean);
        setFeedback({
          type: 'success',
          text:
            uiLanguage === 'my'
              ? `Project အမည်ကို "${clean}" သို့ ပြောင်းပြီးပါပြီ။`
              : `Renamed project to "${clean}".`,
        });
      } finally {
        setIsBusy(false);
      }
    }
    setIsRenaming(false);
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (disabled || isBusy) return;
    setIsBusy(true);
    try {
      const nextNum = String(savedProjects.length + 1).padStart(2, '0');
      const nameToUse = newProjectName.trim() || `Episode ${nextNum}`;
      await onCreateNewProject(nameToUse, keepSeriesPresets);
      setNewProjectName('');
      setShowNewForm(false);
      setFeedback({
        type: 'success',
        text:
          uiLanguage === 'my'
            ? `"${nameToUse}" အပိုင်းအသစ် ဖန်တီးပြီးပါပြီ။`
            : `Created new project "${nameToUse}".`,
      });
    } finally {
      setIsBusy(false);
    }
  };

  const handleSelectProject = async (id: string) => {
    if (disabled || isBusy || id === activeProjectId) return;
    setIsBusy(true);
    try {
      const ok = await onSwitchProject(id);
      if (ok) {
        setConfirmDeleteId(null);
        setIsRenaming(false);
        setIsOpen(false);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleConfirmDelete = async (id: string) => {
    if (disabled || isBusy) return;
    setIsBusy(true);
    try {
      await onDeleteProject(id);
      setConfirmDeleteId(null);
    } finally {
      setIsBusy(false);
    }
  };

  const handleExportClick = async () => {
    if (isBusy) return;
    setIsBusy(true);
    try {
      const { filename } = await onExportMmproj();
      setFeedback({
        type: 'success',
        text:
          uiLanguage === 'my'
            ? `"${filename}" ကို သိမ်းဆည်းပြီးပါပြီ။`
            : `Exported "${filename}" successfully.`,
      });
    } finally {
      setIsBusy(false);
    }
  };

  const handleImportFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || disabled || isBusy) return;
    setIsBusy(true);
    try {
      const result = await onImportMmproj(file);
      if (result.ok) {
        setFeedback({
          type: 'success',
          text:
            uiLanguage === 'my'
              ? `"${result.projectName}" (${result.segmentCount} ကြောင်း) တင်သွင်းပြီးပါပြီ။`
              : `Imported "${result.projectName}" (${result.segmentCount} lines).`,
        });
      } else {
        setFeedback({
          type: 'error',
          text: result.error,
        });
      }
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <div ref={containerRef} className="relative">
      {/* Compact Header Trigger */}
      <button
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        title={
          uiLanguage === 'my'
            ? 'Project / အပိုင်းများ ပြောင်းရန် နှင့် .mmproj ဖိုင် Export/Import လုပ်ရန်'
            : 'Switch Episodes / Projects & Export/Import .mmproj files'
        }
        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs transition-colors cursor-pointer max-w-[210px] sm:max-w-[260px] ${
          isOpen
            ? 'bg-slate-800 border-indigo-500/70 text-white shadow-sm'
            : 'bg-slate-900/90 hover:bg-slate-800/90 border-slate-700/80 text-slate-200'
        }`}
      >
        <FolderKanban className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
        <span className="truncate font-medium font-myanmar">{activeProjectName}</span>
        <span className="hidden sm:inline-block text-[10px] font-mono text-slate-400 bg-slate-950/80 border border-slate-800 px-1.5 py-0.5 rounded shrink-0">
          {activeSegmentCount}
        </span>
        <span
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
            autoSaveStatus === 'saving' ? 'bg-amber-400 animate-pulse' : 'bg-emerald-400'
          }`}
          title={
            autoSaveStatus === 'saving'
              ? uiLanguage === 'my'
                ? 'အလိုအလျောက် သိမ်းနေသည်...'
                : 'Auto-saving...'
              : uiLanguage === 'my'
              ? 'IndexedDB တွင် သိမ်းပြီး'
              : 'Saved to IndexedDB'
          }
        />
        <ChevronDown
          className={`w-3.5 h-3.5 text-slate-400 shrink-0 transition-transform ${
            isOpen ? 'rotate-180 text-indigo-300' : ''
          }`}
        />
      </button>

      {/* Hidden File Input for .mmproj Import */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".mmproj,.json,application/json"
        onChange={handleImportFileChange}
        className="hidden"
      />

      {/* Dropdown / Popover Panel */}
      {isOpen && (
        <div className="absolute left-0 mt-2 w-[330px] sm:w-[390px] bg-slate-900 border border-slate-700/90 rounded-xl shadow-2xl z-50 overflow-hidden">
          {/* Active Project Header & Inline Rename */}
          <div className="px-3.5 py-2.5 bg-slate-950/90 border-b border-slate-800 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 font-myanmar">
                {uiLanguage === 'my' ? 'လက်ရှိ Project / အပိုင်း' : 'Active Episode / Project'}
              </span>
              <span
                className={`inline-flex items-center gap-1 text-[10px] font-medium font-myanmar ${
                  autoSaveStatus === 'saving' ? 'text-amber-300' : 'text-emerald-400'
                }`}
              >
                {autoSaveStatus === 'saving' ? (
                  <>
                    <Loader2 className="w-3 h-3 animate-spin" />
                    <span>{uiLanguage === 'my' ? 'သိမ်းနေသည်...' : 'Saving...'}</span>
                  </>
                ) : (
                  <>
                    <Check className="w-3 h-3" />
                    <span>{uiLanguage === 'my' ? 'အလိုအလျောက် သိမ်းပြီး' : 'Auto-saved'}</span>
                  </>
                )}
              </span>
            </div>

            {isRenaming ? (
              <div className="flex items-center gap-1.5">
                <input
                  ref={renameInputRef}
                  type="text"
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleCommitRename();
                    if (e.key === 'Escape') {
                      setRenameDraft(activeProjectName);
                      setIsRenaming(false);
                    }
                  }}
                  placeholder={uiLanguage === 'my' ? 'Project အမည်...' : 'Project name...'}
                  className="flex-1 min-w-0 px-2.5 py-1 text-xs bg-slate-900 border border-indigo-500/80 rounded-lg text-white focus:outline-none font-myanmar"
                />
                <button
                  type="button"
                  onClick={() => void handleCommitRename()}
                  disabled={isBusy}
                  className="p-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white cursor-pointer disabled:opacity-50"
                  title={uiLanguage === 'my' ? 'သိမ်းမည်' : 'Save name'}
                >
                  <Check className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setRenameDraft(activeProjectName);
                    setIsRenaming(false);
                  }}
                  className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
                  title={uiLanguage === 'my' ? 'မလုပ်တော့ပါ' : 'Cancel'}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-white truncate font-myanmar">
                    {activeProjectName}
                  </p>
                  <p className="text-[11px] text-slate-400 font-myanmar">
                    {uiLanguage === 'my'
                      ? `စာတန်းထိုး ${activeSegmentCount} ကြောင်း`
                      : `${activeSegmentCount} subtitle line(s)`}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setIsRenaming(true)}
                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg transition-colors cursor-pointer shrink-0 font-myanmar"
                >
                  <Pencil className="w-3 h-3" />
                  <span>{uiLanguage === 'my' ? 'အမည်ပြောင်း' : 'Rename'}</span>
                </button>
              </div>
            )}
          </div>

          {/* Inline Status / Feedback Banner */}
          {feedback && (
            <div
              className={`px-3.5 py-2 text-[11px] font-medium border-b flex items-center justify-between gap-2 font-myanmar ${
                feedback.type === 'success'
                  ? 'bg-emerald-950/60 border-emerald-500/30 text-emerald-200'
                  : 'bg-red-950/60 border-red-500/30 text-red-200'
              }`}
            >
              <span className="truncate">{feedback.text}</span>
              <button
                type="button"
                onClick={() => setFeedback(null)}
                className="text-current opacity-70 hover:opacity-100 cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* New Episode / Blank Project Section */}
          <div className="px-3.5 py-2.5 border-b border-slate-800 bg-slate-900/60">
            {!showNewForm ? (
              <button
                type="button"
                disabled={disabled || isBusy}
                onClick={() => {
                  const nextNum = String(savedProjects.length + 1).padStart(2, '0');
                  setNewProjectName(`Episode ${nextNum}`);
                  setShowNewForm(true);
                }}
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600/90 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 font-myanmar"
              >
                <FolderPlus className="w-3.5 h-3.5" />
                <span>
                  {uiLanguage === 'my'
                    ? 'အပိုင်းအသစ် / Project အသစ် ဖန်တီးမည်'
                    : 'New Episode / Blank Project'}
                </span>
              </button>
            ) : (
              <form onSubmit={handleCreateSubmit} className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-indigo-300 font-myanmar">
                    {uiLanguage === 'my' ? 'အပိုင်းအသစ် ဖန်တီးရန်' : 'Create New Episode'}
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowNewForm(false)}
                    className="text-slate-400 hover:text-slate-200 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                <input
                  type="text"
                  value={newProjectName}
                  onChange={(e) => setNewProjectName(e.target.value)}
                  placeholder={
                    uiLanguage === 'my'
                      ? 'ဥပမာ - Episode 02 - Donghua'
                      : 'e.g. Episode 02 - Donghua'
                  }
                  autoFocus
                  className="w-full px-2.5 py-1.5 text-xs bg-slate-950 border border-slate-700 focus:border-indigo-500 rounded-lg text-white focus:outline-none font-myanmar"
                />
                <label className="flex items-start gap-2 text-[11px] text-slate-300 cursor-pointer select-none font-myanmar">
                  <input
                    type="checkbox"
                    checked={keepSeriesPresets}
                    onChange={(e) => setKeepSeriesPresets(e.target.checked)}
                    className="mt-0.5 rounded border-slate-600 bg-slate-950 text-indigo-500 focus:ring-indigo-500"
                  />
                  <span>
                    {uiLanguage === 'my'
                      ? 'လက်ရှိ Glossary အဘိဓာန်၊ Blur အကွက် နှင့် Styling Preset များ ဆက်သုံးမည်'
                      : 'Keep active Glossary, Blur layout & Styling preset'}
                  </span>
                </label>
                <div className="flex items-center gap-1.5 pt-0.5">
                  <button
                    type="submit"
                    disabled={disabled || isBusy}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 font-myanmar"
                  >
                    <FolderPlus className="w-3.5 h-3.5" />
                    <span>{uiLanguage === 'my' ? 'ဖန်တီးမည်' : 'Create Project'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowNewForm(false)}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium cursor-pointer font-myanmar"
                  >
                    {uiLanguage === 'my' ? 'မလုပ်တော့ပါ' : 'Cancel'}
                  </button>
                </div>
              </form>
            )}
          </div>

          {/* Saved Episodes List (IndexedDB) */}
          <div className="px-3.5 pt-2.5 pb-2">
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 font-myanmar">
                {uiLanguage === 'my'
                  ? `သိမ်းထားသော အပိုင်းများ (${savedProjects.length})`
                  : `Saved Projects (${savedProjects.length})`}
              </span>
              {disabled && (
                <span className="text-[10px] text-amber-300 font-myanmar">
                  {uiLanguage === 'my' ? 'Pipeline အလုပ်လုပ်နေသည်' : 'Pipeline busy'}
                </span>
              )}
            </div>

            <div className="max-h-56 overflow-y-auto space-y-1 pr-0.5">
              {savedProjects.length === 0 ? (
                <p className="text-xs text-slate-500 py-4 text-center font-myanmar">
                  {uiLanguage === 'my' ? 'သိမ်းထားသော Project မရှိသေးပါ။' : 'No saved projects yet.'}
                </p>
              ) : (
                savedProjects.map((proj) => {
                  const isActive = proj.id === activeProjectId;
                  const isConfirmingDelete = confirmDeleteId === proj.id;
                  return (
                    <div
                      key={proj.id}
                      className={`group rounded-lg border px-2.5 py-2 transition-colors ${
                        isActive
                          ? 'bg-indigo-950/45 border-indigo-500/50'
                          : 'bg-slate-950/60 border-slate-800/90 hover:border-slate-700 hover:bg-slate-800/50'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          disabled={disabled || isBusy}
                          onClick={() => void handleSelectProject(proj.id)}
                          className="flex-1 min-w-0 text-left cursor-pointer disabled:cursor-not-allowed"
                        >
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`text-xs font-semibold truncate font-myanmar ${
                                isActive ? 'text-indigo-200' : 'text-slate-100'
                              }`}
                            >
                              {proj.name}
                            </span>
                            {isActive && (
                              <span className="text-[9px] uppercase tracking-wide font-bold px-1.5 py-0.5 rounded bg-indigo-500/25 text-indigo-300 border border-indigo-500/40 shrink-0">
                                {uiLanguage === 'my' ? 'ဖွင့်ထား' : 'Active'}
                              </span>
                            )}
                          </div>

                          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] text-slate-400">
                            <span className="font-mono text-slate-300">
                              {proj.segmentCount}{' '}
                              {uiLanguage === 'my' ? 'ကြောင်း' : 'lines'}
                            </span>
                            <span className="inline-flex items-center gap-0.5">
                              <Clock className="w-2.5 h-2.5" />
                              {formatRelativeTime(proj.updatedAt, uiLanguage)}
                            </span>
                            {proj.mediaFileName && (
                              <span
                                className="inline-flex items-center gap-0.5 text-slate-400 truncate max-w-[155px]"
                                title={proj.mediaFileName}
                              >
                                <FileVideo className="w-2.5 h-2.5 shrink-0 text-slate-500" />
                                <span className="truncate">{proj.mediaFileName}</span>
                              </span>
                            )}
                          </div>
                        </button>

                        {/* 2-Step Inline Delete Confirmation (no window.confirm) */}
                        <div className="shrink-0 flex items-center gap-1 pt-0.5">
                          {isConfirmingDelete ? (
                            <>
                              <button
                                type="button"
                                disabled={disabled || isBusy}
                                onClick={() => void handleConfirmDelete(proj.id)}
                                className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-red-600 hover:bg-red-500 text-white cursor-pointer disabled:opacity-50 font-myanmar"
                              >
                                {uiLanguage === 'my' ? 'ဖျက်မည်' : 'Delete'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="p-0.5 rounded text-slate-400 hover:text-white cursor-pointer"
                                title={uiLanguage === 'my' ? 'မဖျက်ပါ' : 'Cancel'}
                              >
                                <X className="w-3 h-3" />
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              disabled={disabled || isBusy}
                              onClick={() => setConfirmDeleteId(proj.id)}
                              className="p-1 rounded text-slate-500 hover:text-red-400 hover:bg-red-950/40 transition-colors cursor-pointer disabled:opacity-40"
                              title={uiLanguage === 'my' ? 'Project ဖျက်ရန်' : 'Delete project'}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Portability Footer: Export / Import `.mmproj` */}
          <div className="px-3.5 py-2.5 bg-slate-950/90 border-t border-slate-800 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 font-myanmar">
                {uiLanguage === 'my' ? '.mmproj ဖိုင် Backup / ပြောင်းရွှေ့ရန်' : 'Portable .mmproj File'}
              </span>
              <span className="text-[10px] text-slate-500 font-mono">v1 JSON</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleExportClick()}
                className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-200 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 font-myanmar"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{uiLanguage === 'my' ? 'Export .mmproj' : 'Export .mmproj'}</span>
              </button>
              <button
                type="button"
                disabled={disabled || isBusy}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 font-myanmar"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>{uiLanguage === 'my' ? 'Import .mmproj' : 'Import .mmproj'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
