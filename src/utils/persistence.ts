import { ExtractedAudioChunk } from '../services/ffmpegService';
import type { RecapSegment } from '../types/recap';
import {
  GlossaryEntry,
  LogEntry,
  MasterAnalysisCache,
  MmprojFilePayload,
  OverlayStyleConfig,
  PipelineCheckpoint,
  PipelineProgress,
  MasterPromoLock,
  PromoKitResult,
  ProjectSourceLanguage,
  ProjectSourceMetadata,
  ProjectSummary,
  SavedProject,
  SeriesProfile,
  SrtStylingConfig,
  SubtitleSegment,
  TargetLanguageMode,
  TranslationGenre,
} from '../types/subtitle';
import {
  DEFAULT_OVERLAY_STYLE,
  loadSavedOverlayStyle,
} from '../components/editor/overlayStyleConstants';
import { DEFAULT_SRT_STYLING_CONFIG, loadSrtStylingConfig } from './srtStyling';
import {
  detectTranscriptSourceLanguage,
  filterOutDemoSegments,
  isSampleSubtitles,
} from './srt';

import type {
  EpisodePartOutputRecord,
  EpisodeSessionState,
} from '../types/episode';

const LOCAL_STORAGE_WORKSPACE_KEY = 'myanmar_subtitle_studio_workspace_v1';
const LOCAL_STORAGE_TRANSCRIPT_BACKUP_KEY = 'myanmar_subtitle_studio_transcript_backup_v1';
const LOCAL_STORAGE_EPISODE_SESSION_PREFIX = 'mm_sub_episode_session_v1_';
const LOCAL_STORAGE_RECAP_STUDIO_PREFIX = 'mm_sub_recap_studio_v2_';
const IDB_NAME = 'MyanmarSubtitleStudioDB';
const IDB_VERSION = 4;
const STORE_MEDIA = 'media_store';
const STORE_CHUNKS = 'chunks_store';
const STORE_PROJECTS = 'projects';
const STORE_EPISODE_OUTPUTS = 'episode_part_outputs';
const STORE_WORKSPACE = 'workspace_store';

export const MMPROJ_APP_ID = 'mm-ai-subtitle-studio' as const;
export const MMPROJ_SCHEMA_VERSION = 1 as const;

export interface PersistedWorkspaceState {
  baseFileName: string;
  segments: SubtitleSegment[];
  recapSyncedSegments?: SubtitleSegment[];
  recapRemappedOriginalSegments?: SubtitleSegment[];
  recapBurnedInSubtitles?: boolean;
  recapScriptSegments?: RecapSegment[];
  masterAnalysisCache?: MasterAnalysisCache;
  promoKit?: PromoKitResult | null;
  sourceMetadata?: ProjectSourceMetadata;
  masterPromoLock?: MasterPromoLock;
  progress: PipelineProgress;
  logs: LogEntry[];
  checkpoint: PipelineCheckpoint;
}

export const DEFAULT_CHECKPOINT: PipelineCheckpoint = {
  mediaFileName: null,
  mediaFileSize: null,
  totalAudioChunks: 0,
  completedWhisperChunks: 0,
  stage1Completed: false,
  stage2Completed: false,
  visualOcrCompleted: false,
  stage3Completed: false,
  lastUpdatedAt: new Date().toISOString(),
};

export function generateProjectId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `proj-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Legacy no-op retained for backward-compatible imports.
 * Heavy subtitle segments are now persisted asynchronously in IndexedDB (`workspace_store` & `projects`)
 * rather than synchronously serializing megabytes into `localStorage`.
 */
export function saveTranscriptBackupToLocalStorage(
  _segments: SubtitleSegment[],
  _baseFileName: string
): void {
  // Intentionally no-op to avoid blocking the UI thread or hitting the ~5 MB localStorage quota.
}

export function loadTranscriptBackupFromLocalStorage(): {
  segments: SubtitleSegment[];
  baseFileName: string;
} | null {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_TRANSCRIPT_BACKUP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      segments?: SubtitleSegment[];
      baseFileName?: string;
    };
    if (!parsed || !Array.isArray(parsed.segments)) {
      return null;
    }
    const clean = filterOutDemoSegments(parsed.segments);
    if (clean.length === 0) {
      localStorage.removeItem(LOCAL_STORAGE_TRANSCRIPT_BACKUP_KEY);
      return null;
    }
    return {
      segments: clean,
      baseFileName: parsed.baseFileName || 'subtitles',
    };
  } catch {
    return null;
  }
}

export function normalizeWorkspacePayload(
  state: PersistedWorkspaceState
): PersistedWorkspaceState {
  const trimmedLogs = Array.isArray(state.logs) ? state.logs.slice(-150) : [];
  const cleanSegments = filterOutDemoSegments(state.segments || []);
  const cleanRecapSynced = Array.isArray(state.recapSyncedSegments)
    ? filterOutDemoSegments(state.recapSyncedSegments)
    : undefined;
  const cleanRecapRemapped = Array.isArray(state.recapRemappedOriginalSegments)
    ? filterOutDemoSegments(state.recapRemappedOriginalSegments)
    : undefined;
  const cleanMasterCache = sanitizeMasterAnalysisCache(state.masterAnalysisCache);
  return {
    ...state,
    segments: cleanSegments,
    ...(cleanRecapSynced && cleanRecapSynced.length > 0
      ? { recapSyncedSegments: cleanRecapSynced }
      : { recapSyncedSegments: undefined }),
    ...(cleanRecapRemapped && cleanRecapRemapped.length > 0
      ? { recapRemappedOriginalSegments: cleanRecapRemapped }
      : { recapRemappedOriginalSegments: undefined }),
    ...(typeof state.recapBurnedInSubtitles === 'boolean'
      ? { recapBurnedInSubtitles: state.recapBurnedInSubtitles }
      : {}),
    ...(cleanMasterCache
      ? { masterAnalysisCache: cleanMasterCache }
      : { masterAnalysisCache: undefined }),
    ...(state.promoKit
      ? (() => {
          const cleanPromo = sanitizePromoKitResult(
            state.promoKit,
            cleanMasterCache?.durationSec ??
              Math.max(3, ...cleanSegments.map((s) => s.endTime || 0))
          );
          return cleanPromo ? { promoKit: cleanPromo } : { promoKit: undefined };
        })()
      : { promoKit: undefined }),
    ...(sanitizeSourceMetadata(state.sourceMetadata)
      ? { sourceMetadata: sanitizeSourceMetadata(state.sourceMetadata) }
      : {}),
    ...(sanitizeMasterPromoLock(state.masterPromoLock)
      ? { masterPromoLock: sanitizeMasterPromoLock(state.masterPromoLock) }
      : {}),
    logs: trimmedLogs,
  };
}

function sanitizeLoadedWorkspace(
  parsed: PersistedWorkspaceState | null | undefined
): PersistedWorkspaceState | null {
  if (!parsed || !Array.isArray(parsed.segments)) return null;

  const hadDemoSegments = isSampleSubtitles(parsed.segments);
  let cleanSegments = filterOutDemoSegments(parsed.segments);

  const hasUserSource = Boolean(
    parsed.checkpoint?.mediaFileName ||
      parsed.checkpoint?.stage1Completed ||
      parsed.checkpoint?.stage2Completed
  );

  if (!hasUserSource) {
    cleanSegments = [];
  } else if (cleanSegments.length === 0) {
    const backup = loadTranscriptBackupFromLocalStorage();
    if (backup && backup.segments.length > 0) {
      cleanSegments = backup.segments;
    } else if (hadDemoSegments && parsed.checkpoint?.stage1Completed) {
      parsed.checkpoint = {
        ...parsed.checkpoint,
        completedWhisperChunks: 0,
        stage2Completed: false,
        stage3Completed: false,
      };
    }
  }

  if (
    parsed.baseFileName === 'myanmar_slang_subtitles' ||
    parsed.baseFileName === 'myanmar_subtitles'
  ) {
    parsed.baseFileName =
      parsed.checkpoint?.mediaFileName?.replace(/\.[^/.]+$/, '') || 'subtitles';
  }

  parsed.segments = cleanSegments.map((seg) => ({
    ...seg,
    isRetranslating: false,
  }));
  if (Array.isArray(parsed.recapSyncedSegments)) {
    parsed.recapSyncedSegments = filterOutDemoSegments(parsed.recapSyncedSegments).map((seg) => ({
      ...seg,
      isRetranslating: false,
    }));
  }
  if (Array.isArray(parsed.recapRemappedOriginalSegments)) {
    parsed.recapRemappedOriginalSegments = filterOutDemoSegments(
      parsed.recapRemappedOriginalSegments
    ).map((seg) => ({
      ...seg,
      isRetranslating: false,
    }));
  }
  parsed.recapBurnedInSubtitles = Boolean(parsed.recapBurnedInSubtitles);
  parsed.masterAnalysisCache = sanitizeMasterAnalysisCache(parsed.masterAnalysisCache);
  return parsed;
}

/**
 * Legacy no-op retained for compatibility.
 * Workspace state is now saved asynchronously per `projectId` into IndexedDB `workspace_store`.
 */
export function saveWorkspaceToLocalStorage(_state: PersistedWorkspaceState): void {
  // Intentionally no-op: heavy workspace state is persisted in IndexedDB (`saveWorkspaceToIDB`).
}

/**
 * Loads legacy workspace state from `localStorage` (used for one-time zero-data-loss migration to IndexedDB).
 */
export function loadWorkspaceFromLocalStorage(): PersistedWorkspaceState | null {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_WORKSPACE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedWorkspaceState;
    return sanitizeLoadedWorkspace(parsed);
  } catch {
    return null;
  }
}

export function clearWorkspaceFromLocalStorage(): void {
  try {
    localStorage.removeItem(LOCAL_STORAGE_WORKSPACE_KEY);
    localStorage.removeItem(LOCAL_STORAGE_TRANSCRIPT_BACKUP_KEY);
  } catch {
    // ignore
  }
}

/** One-time purge of pre-IDB v4 transcript backup blobs from localStorage. */
export function purgeLegacyTranscriptBackupFromLocalStorage(): void {
  try {
    localStorage.removeItem(LOCAL_STORAGE_TRANSCRIPT_BACKUP_KEY);
  } catch {
    // ignore
  }
}

/**
 * Opens IndexedDB for storing binary File blobs, ExtractedAudioChunk[] arrays,
 * project-scoped workspace states (`workspace_store`), and multi-project snapshots (`projects`).
 */
function openStudioIndexedDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(IDB_NAME, IDB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_MEDIA)) {
        db.createObjectStore(STORE_MEDIA);
      }
      if (!db.objectStoreNames.contains(STORE_CHUNKS)) {
        db.createObjectStore(STORE_CHUNKS);
      }
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        const projectStore = db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
        projectStore.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_EPISODE_OUTPUTS)) {
        const epStore = db.createObjectStore(STORE_EPISODE_OUTPUTS, { keyPath: 'key' });
        epStore.createIndex('sessionId', 'sessionId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_WORKSPACE)) {
        db.createObjectStore(STORE_WORKSPACE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveWorkspaceToIDB(
  projectId: string,
  state: PersistedWorkspaceState
): Promise<void> {
  const cleanId = (projectId || '').trim();
  if (!cleanId) return;
  try {
    const payload = normalizeWorkspacePayload(state);
    const db = await openStudioIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_WORKSPACE, 'readwrite');
      tx.objectStore(STORE_WORKSPACE).put(payload, cleanId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('Could not persist workspace state to IndexedDB:', err);
  }
}

export async function loadWorkspaceFromIDB(
  projectId: string
): Promise<PersistedWorkspaceState | null> {
  const cleanId = (projectId || '').trim();
  if (!cleanId) return null;
  try {
    const db = await openStudioIndexedDB();
    const record = await new Promise<PersistedWorkspaceState | null>((resolve, reject) => {
      const tx = db.transaction(STORE_WORKSPACE, 'readonly');
      const req = tx.objectStore(STORE_WORKSPACE).get(cleanId);
      req.onsuccess = () => resolve((req.result as PersistedWorkspaceState) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return sanitizeLoadedWorkspace(record);
  } catch {
    return null;
  }
}

export async function deleteWorkspaceFromIDB(projectId: string): Promise<void> {
  const cleanId = (projectId || '').trim();
  if (!cleanId) return;
  try {
    const db = await openStudioIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_WORKSPACE, 'readwrite');
      tx.objectStore(STORE_WORKSPACE).delete(cleanId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore
  }
}

// ============================================================================
// SMART 10-MINUTE EPISODE PART-BY-PART PERSISTENCE (IndexedDB + localStorage)
// ============================================================================

export function saveEpisodeSessionToLocalStorage(
  session: EpisodeSessionState | null,
  projectId?: string
): void {
  try {
    const key = `${LOCAL_STORAGE_EPISODE_SESSION_PREFIX}${projectId || 'default'}`;
    if (!session) {
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(key, JSON.stringify(session));
  } catch (err) {
    console.warn('Failed to persist episode session:', err);
  }
}

function normalizeReloadedEpisodeSession(
  parsed: EpisodeSessionState | null
): EpisodeSessionState | null {
  if (!parsed || !parsed.sessionId || !Array.isArray(parsed.parts)) return null;
  return {
    ...parsed,
    runState: parsed.runState === 'running' ? 'paused' : parsed.runState,
    parts: parsed.parts.map((p) =>
      p.status === 'slicing' ||
      p.status === 'subtitling' ||
      p.status === 'scripting' ||
      p.status === 'rendering'
        ? {
            ...p,
            status: 'pending',
            stageProgressPct: 0,
            stageMessage: '',
          }
        : p
    ),
  };
}

export function loadEpisodeSessionFromLocalStorage(
  projectId?: string
): EpisodeSessionState | null {
  try {
    const key = `${LOCAL_STORAGE_EPISODE_SESSION_PREFIX}${projectId || 'default'}`;
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return normalizeReloadedEpisodeSession(JSON.parse(raw) as EpisodeSessionState);
  } catch {
    return null;
  }
}

function episodeSessionWorkspaceKey(projectId?: string): string {
  const clean = (projectId || 'default').trim() || 'default';
  return `episodeSession:${clean}`;
}

export async function saveEpisodeSessionToWorkspace(
  session: EpisodeSessionState | null,
  projectId?: string
): Promise<void> {
  const key = episodeSessionWorkspaceKey(projectId || session?.projectId);
  try {
    const db = await openStudioIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_WORKSPACE, 'readwrite');
      const store = tx.objectStore(STORE_WORKSPACE);
      if (!session) {
        store.delete(key);
      } else {
        store.put(session, key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('Failed to persist episode session to IndexedDB:', err);
  }
}

export async function loadEpisodeSessionFromWorkspace(
  projectId?: string
): Promise<EpisodeSessionState | null> {
  const key = episodeSessionWorkspaceKey(projectId);
  try {
    const db = await openStudioIndexedDB();
    const raw = await new Promise<EpisodeSessionState | null>((resolve, reject) => {
      const tx = db.transaction(STORE_WORKSPACE, 'readonly');
      const req = tx.objectStore(STORE_WORKSPACE).get(key);
      req.onsuccess = () => resolve((req.result as EpisodeSessionState) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return normalizeReloadedEpisodeSession(raw);
  } catch {
    return null;
  }
}

export async function saveEpisodePartOutputToIDB(
  record: EpisodePartOutputRecord
): Promise<void> {
  try {
    const db = await openStudioIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_EPISODE_OUTPUTS, 'readwrite');
      tx.objectStore(STORE_EPISODE_OUTPUTS).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('Could not save episode part output to IndexedDB:', err);
  }
}

export async function loadEpisodePartOutputFromIDB(
  key: string
): Promise<EpisodePartOutputRecord | null> {
  try {
    const db = await openStudioIndexedDB();
    const record = await new Promise<EpisodePartOutputRecord | null>((resolve, reject) => {
      const tx = db.transaction(STORE_EPISODE_OUTPUTS, 'readonly');
      const req = tx.objectStore(STORE_EPISODE_OUTPUTS).get(key);
      req.onsuccess = () =>
        resolve((req.result as EpisodePartOutputRecord) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return record;
  } catch {
    return null;
  }
}

export async function deleteEpisodeSessionOutputsFromIDB(
  sessionId: string
): Promise<void> {
  if (!sessionId) return;
  try {
    const db = await openStudioIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_EPISODE_OUTPUTS, 'readwrite');
      const store = tx.objectStore(STORE_EPISODE_OUTPUTS);
      const idx = store.index('sessionId');
      const req = idx.openCursor(IDBKeyRange.only(sessionId));
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore cleanup errors
  }
}

const LEGACY_MEDIA_KEY = 'current_media_file';
const LEGACY_RENDERED_RECAP_MEDIA_KEY = 'rendered_recap_media_file';
const LEGACY_RENDERED_RECAP_SOURCE_META_KEY = 'myanmar_subtitle_studio_recap_source_meta_v1';
const LEGACY_AUDIO_CHUNKS_KEY = 'extracted_audio_chunks';

function makeProjectMediaKey(projectId?: string): string {
  const clean = (projectId || '').trim();
  return clean ? `media:${clean}` : LEGACY_MEDIA_KEY;
}

function makeProjectRecapMediaKey(projectId?: string): string {
  const clean = (projectId || '').trim();
  return clean ? `recap_media:${clean}` : LEGACY_RENDERED_RECAP_MEDIA_KEY;
}

function makeProjectRecapSourceMetaKey(projectId?: string): string {
  const clean = (projectId || '').trim();
  return clean
    ? `${LEGACY_RENDERED_RECAP_SOURCE_META_KEY}_${clean}`
    : LEGACY_RENDERED_RECAP_SOURCE_META_KEY;
}

function makeProjectChunksKey(projectId?: string): string {
  const clean = (projectId || '').trim();
  return clean ? `chunks:${clean}` : LEGACY_AUDIO_CHUNKS_KEY;
}

export async function saveMediaFileToIDB(file: File, projectId?: string): Promise<void> {
  try {
    const db = await openStudioIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_MEDIA, 'readwrite');
      tx.objectStore(STORE_MEDIA).put(file, makeProjectMediaKey(projectId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('Could not save media file to IndexedDB:', err);
  }
}

export async function loadMediaFileFromIDB(projectId?: string): Promise<File | null> {
  try {
    const db = await openStudioIndexedDB();
    const scopedKey = makeProjectMediaKey(projectId);
    const file = await new Promise<File | null>((resolve, reject) => {
      const tx = db.transaction(STORE_MEDIA, 'readonly');
      const store = tx.objectStore(STORE_MEDIA);
      const req = store.get(scopedKey);
      req.onsuccess = () => {
        if (req.result) {
          resolve(req.result as File);
          return;
        }
        const cleanProjectId = (projectId || '').trim();
        const allowLegacyMediaFallback =
          cleanProjectId === '' || cleanProjectId === 'default';
        if (allowLegacyMediaFallback && scopedKey !== LEGACY_MEDIA_KEY) {
          const fallbackReq = store.get(LEGACY_MEDIA_KEY);
          fallbackReq.onsuccess = () => resolve((fallbackReq.result as File) || null);
          fallbackReq.onerror = () => reject(fallbackReq.error);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => reject(req.error);
    });
    db.close();
    return file;
  } catch {
    return null;
  }
}

export async function clearRenderedRecapFileFromIDB(projectId?: string): Promise<void> {
  try {
    localStorage.removeItem(makeProjectRecapSourceMetaKey(projectId));
    if (!projectId) {
      localStorage.removeItem(LEGACY_RENDERED_RECAP_SOURCE_META_KEY);
    }
  } catch {
    // ignore
  }
  try {
    const db = await openStudioIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_MEDIA, 'readwrite');
      const store = tx.objectStore(STORE_MEDIA);
      store.delete(makeProjectRecapMediaKey(projectId));
      if (!projectId) {
        store.delete(LEGACY_RENDERED_RECAP_MEDIA_KEY);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore
  }
}

export async function saveRenderedRecapFileToIDB(
  file: File | null,
  sourceMediaName?: string | null,
  projectId?: string
): Promise<void> {
  if (!file) {
    await clearRenderedRecapFileFromIDB(projectId);
    return;
  }
  try {
    if (sourceMediaName) {
      localStorage.setItem(makeProjectRecapSourceMetaKey(projectId), sourceMediaName);
    }
  } catch {
    // ignore
  }
  try {
    const db = await openStudioIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_MEDIA, 'readwrite');
      tx.objectStore(STORE_MEDIA).put(file, makeProjectRecapMediaKey(projectId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('Could not save rendered recap media file to IndexedDB:', err);
  }
}

export async function loadRenderedRecapFileFromIDB(
  expectedSourceMediaName?: string | null,
  projectId?: string
): Promise<File | null> {
  try {
    const scopedMetaKey = makeProjectRecapSourceMetaKey(projectId);
    const scopedMediaKey = makeProjectRecapMediaKey(projectId);
    const db = await openStudioIndexedDB();

    const readByKey = (mediaKey: string, metaKey: string) =>
      new Promise<File | null>((resolve, reject) => {
        if (expectedSourceMediaName) {
          try {
            const savedSource = localStorage.getItem(metaKey);
            if (savedSource && savedSource !== expectedSourceMediaName) {
              resolve(null);
              return;
            }
          } catch {
            // ignore
          }
        }
        const tx = db.transaction(STORE_MEDIA, 'readonly');
        const req = tx.objectStore(STORE_MEDIA).get(mediaKey);
        req.onsuccess = () => resolve((req.result as File) || null);
        req.onerror = () => reject(req.error);
      });

    let file = await readByKey(scopedMediaKey, scopedMetaKey);
    if (!file && scopedMediaKey !== LEGACY_RENDERED_RECAP_MEDIA_KEY) {
      file = await readByKey(
        LEGACY_RENDERED_RECAP_MEDIA_KEY,
        LEGACY_RENDERED_RECAP_SOURCE_META_KEY
      );
    }
    db.close();
    return file;
  } catch {
    return null;
  }
}

export async function saveAudioChunksToIDB(
  chunks: ExtractedAudioChunk[],
  projectId?: string
): Promise<void> {
  try {
    const db = await openStudioIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_CHUNKS, 'readwrite');
      tx.objectStore(STORE_CHUNKS).put(chunks, makeProjectChunksKey(projectId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('Could not save audio chunks to IndexedDB:', err);
  }
}

export async function loadAudioChunksFromIDB(
  projectId?: string
): Promise<ExtractedAudioChunk[]> {
  try {
    const db = await openStudioIndexedDB();
    const scopedKey = makeProjectChunksKey(projectId);
    const cleanProjectId = (projectId || '').trim();
    const allowLegacyChunksFallback =
      cleanProjectId === '' || cleanProjectId === 'default';
    const chunks = await new Promise<ExtractedAudioChunk[]>((resolve, reject) => {
      const tx = db.transaction(STORE_CHUNKS, 'readonly');
      const store = tx.objectStore(STORE_CHUNKS);
      const req = store.get(scopedKey);
      req.onsuccess = () => {
        if (Array.isArray(req.result) && req.result.length > 0) {
          resolve(req.result as ExtractedAudioChunk[]);
          return;
        }
        if (allowLegacyChunksFallback && scopedKey !== LEGACY_AUDIO_CHUNKS_KEY) {
          const fallbackReq = store.get(LEGACY_AUDIO_CHUNKS_KEY);
          fallbackReq.onsuccess = () =>
            resolve((fallbackReq.result as ExtractedAudioChunk[]) || []);
          fallbackReq.onerror = () => reject(fallbackReq.error);
        } else {
          resolve((req.result as ExtractedAudioChunk[]) || []);
        }
      };
      req.onerror = () => reject(req.error);
    });
    db.close();
    return chunks;
  } catch {
    return [];
  }
}

export async function clearProjectMediaAndChunksFromIDB(projectId: string): Promise<void> {
  const cleanId = (projectId || '').trim();
  if (!cleanId) return;
  try {
    localStorage.removeItem(makeProjectRecapSourceMetaKey(cleanId));
  } catch {
    // ignore
  }
  try {
    const db = await openStudioIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_MEDIA, STORE_CHUNKS, STORE_WORKSPACE], 'readwrite');
      const mediaStore = tx.objectStore(STORE_MEDIA);
      mediaStore.delete(makeProjectMediaKey(cleanId));
      mediaStore.delete(makeProjectRecapMediaKey(cleanId));
      tx.objectStore(STORE_CHUNKS).delete(makeProjectChunksKey(cleanId));
      tx.objectStore(STORE_WORKSPACE).delete(cleanId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore
  }
}

/**
 * Clears temporary binary session caches and workspace store (explicit "Reset All" only).
 * Intentionally preserves saved entries inside the `projects` store.
 */
export async function clearAllIDBStorage(): Promise<void> {
  try {
    const db = await openStudioIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_MEDIA, STORE_CHUNKS, STORE_WORKSPACE], 'readwrite');
      tx.objectStore(STORE_MEDIA).clear();
      tx.objectStore(STORE_CHUNKS).clear();
      tx.objectStore(STORE_WORKSPACE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore
  }
}

// ============================================================================
// Multi-Project / Episode Store (IndexedDB v2 `projects` Object Store)
// ============================================================================

function sanitizeSegmentsForProject(segments: SubtitleSegment[]): SubtitleSegment[] {
  return filterOutDemoSegments(segments).map((seg, idx) => {
    const validPosition =
      seg.position &&
      typeof seg.position.xPct === 'number' &&
      Number.isFinite(seg.position.xPct) &&
      typeof seg.position.yPct === 'number' &&
      Number.isFinite(seg.position.yPct)
        ? {
            xPct: Number(Math.max(2, Math.min(98, seg.position.xPct)).toFixed(1)),
            yPct: Number(Math.max(4, Math.min(96, seg.position.yPct)).toFixed(1)),
            ...(seg.position.nearResolved ? { nearResolved: true } : {}),
          }
        : undefined;

    return {
      id: typeof seg.id === 'number' && Number.isFinite(seg.id) ? seg.id : idx + 1,
      startTime: typeof seg.startTime === 'number' && Number.isFinite(seg.startTime) ? Math.max(0, seg.startTime) : 0,
      endTime: typeof seg.endTime === 'number' && Number.isFinite(seg.endTime) ? Math.max(0, seg.endTime) : 0,
      originalText: typeof seg.originalText === 'string' ? seg.originalText : '',
      burmeseText: typeof seg.burmeseText === 'string' ? seg.burmeseText : '',
      ...(typeof seg.perfectBurmeseText === 'string' ? { perfectBurmeseText: seg.perfectBurmeseText } : {}),
      ...(typeof seg.slangBurmeseText === 'string' ? { slangBurmeseText: seg.slangBurmeseText } : {}),
      ...(typeof seg.englishText === 'string' ? { englishText: seg.englishText } : {}),
      ...(typeof seg.chineseText === 'string' ? { chineseText: seg.chineseText } : {}),
      ...(seg.source === 'audio' || seg.source === 'visual_ocr' ? { source: seg.source } : {}),
      ...(typeof seg.isVisualOcr === 'boolean' ? { isVisualOcr: seg.isVisualOcr } : {}),
      ...(validPosition ? { position: validPosition } : {}),
      ...(typeof seg.speakerHint === 'string' && seg.speakerHint.trim()
        ? { speakerHint: seg.speakerHint.trim() }
        : {}),
      ...(seg.speakerGender === 'female' ||
      seg.speakerGender === 'male' ||
      seg.speakerGender === 'child' ||
      seg.speakerGender === 'unknown'
        ? { speakerGender: seg.speakerGender }
        : {}),
      ...(typeof seg.sceneSpeakerHint === 'string' && seg.sceneSpeakerHint.trim()
        ? { sceneSpeakerHint: seg.sceneSpeakerHint.trim() }
        : {}),
      isRetranslating: false,
    };
  });
}

export function sanitizeMasterAnalysisCache(
  raw: unknown
): MasterAnalysisCache | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const videoFingerprint =
    typeof obj.videoFingerprint === 'string' ? obj.videoFingerprint.trim() : '';
  if (!videoFingerprint) return undefined;

  const videoName =
    typeof obj.videoName === 'string' && obj.videoName.trim()
      ? obj.videoName.trim()
      : 'video';
  const durationSec =
    typeof obj.durationSec === 'number' && Number.isFinite(obj.durationSec) && obj.durationSec >= 0
      ? Number(obj.durationSec.toFixed(2))
      : 0;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)
      ? obj.updatedAt
      : Date.now();

  const audioSegments = Array.isArray(obj.audioSegments)
    ? sanitizeSegmentsForProject(obj.audioSegments as SubtitleSegment[])
    : undefined;
  const visualOcrSegments = Array.isArray(obj.visualOcrSegments)
    ? sanitizeSegmentsForProject(obj.visualOcrSegments as SubtitleSegment[]).map((seg) => ({
        ...seg,
        source: 'visual_ocr' as const,
        isVisualOcr: true,
      }))
    : undefined;
  const visualOcrScanned =
    typeof obj.visualOcrScanned === 'boolean'
      ? obj.visualOcrScanned
      : Boolean(visualOcrSegments && visualOcrSegments.length > 0);
  const visualSceneLog =
    typeof obj.visualSceneLog === 'string' && obj.visualSceneLog.trim()
      ? obj.visualSceneLog.trim()
      : undefined;
  const visualSceneLogMode =
    typeof obj.visualSceneLogMode === 'string' && obj.visualSceneLogMode.trim()
      ? obj.visualSceneLogMode.trim()
      : undefined;

  return {
    videoFingerprint,
    videoName,
    durationSec,
    updatedAt,
    ...(audioSegments && audioSegments.length > 0 ? { audioSegments } : {}),
    ...(visualOcrSegments ? { visualOcrSegments } : {}),
    ...(visualOcrScanned ? { visualOcrScanned: true } : {}),
    ...(visualSceneLog ? { visualSceneLog } : {}),
    ...(visualSceneLogMode ? { visualSceneLogMode } : {}),
  };
}

export function createNewProject(
  name: string,
  partialSnapshot?: Partial<SavedProject>
): SavedProject {
  const cleanName = name.trim() || 'Untitled Episode';
  const cleanSegments = sanitizeSegmentsForProject(partialSnapshot?.segments || []);
  const cleanRecapSyncedSegments = Array.isArray(partialSnapshot?.recapSyncedSegments)
    ? sanitizeSegmentsForProject(partialSnapshot.recapSyncedSegments)
    : undefined;
  const cleanRecapRemappedOriginalSegments = Array.isArray(
    partialSnapshot?.recapRemappedOriginalSegments
  )
    ? sanitizeSegmentsForProject(partialSnapshot.recapRemappedOriginalSegments)
    : undefined;
  const cleanRecapScriptSegments = Array.isArray(partialSnapshot?.recapScriptSegments)
    ? partialSnapshot.recapScriptSegments
    : undefined;
  const cleanMasterAnalysisCache = sanitizeMasterAnalysisCache(
    partialSnapshot?.masterAnalysisCache
  );
  const now = Date.now();
  const inferredSourceLang: ProjectSourceLanguage =
    partialSnapshot?.sourceLang ||
    (cleanSegments.length > 0 ? detectTranscriptSourceLanguage(cleanSegments) : 'other');

  return {
    id: partialSnapshot?.id?.trim() || generateProjectId(),
    name: cleanName,
    updatedAt: typeof partialSnapshot?.updatedAt === 'number' ? partialSnapshot.updatedAt : now,
    segmentCount: cleanSegments.length,
    mediaFileName:
      partialSnapshot?.mediaFileName ||
      partialSnapshot?.checkpoint?.mediaFileName ||
      undefined,
    baseFileName:
      partialSnapshot?.baseFileName?.trim() ||
      cleanName
        .replace(/[\\/:*?"<>|]+/g, '_')
        .replace(/\s+/g, '_')
        .slice(0, 64) ||
      'subtitles',
    segments: cleanSegments,
    ...(cleanRecapSyncedSegments && cleanRecapSyncedSegments.length > 0
      ? { recapSyncedSegments: cleanRecapSyncedSegments }
      : {}),
    ...(cleanRecapRemappedOriginalSegments && cleanRecapRemappedOriginalSegments.length > 0
      ? { recapRemappedOriginalSegments: cleanRecapRemappedOriginalSegments }
      : {}),
    ...(typeof partialSnapshot?.recapBurnedInSubtitles === 'boolean'
      ? { recapBurnedInSubtitles: partialSnapshot.recapBurnedInSubtitles }
      : {}),
    ...(cleanRecapScriptSegments && cleanRecapScriptSegments.length > 0
      ? { recapScriptSegments: cleanRecapScriptSegments }
      : {}),
    ...(cleanMasterAnalysisCache ? { masterAnalysisCache: cleanMasterAnalysisCache } : {}),
    checkpoint: partialSnapshot?.checkpoint
      ? {
          ...DEFAULT_CHECKPOINT,
          ...partialSnapshot.checkpoint,
        }
      : {
          ...DEFAULT_CHECKPOINT,
          lastUpdatedAt: new Date(now).toISOString(),
        },
    activeGlossaryId: partialSnapshot?.activeGlossaryId || 'profile-default',
    blurBand: partialSnapshot?.blurBand
      ? { ...DEFAULT_OVERLAY_STYLE, ...partialSnapshot.blurBand }
      : loadSavedOverlayStyle(),
    stylingRules: partialSnapshot?.stylingRules
      ? { ...DEFAULT_SRT_STYLING_CONFIG, ...partialSnapshot.stylingRules }
      : loadSrtStylingConfig(),
    sourceLang: inferredSourceLang,
    targetGenre: partialSnapshot?.targetGenre || 'Movie / Drama (Natural Spoken)',
    targetLanguage: partialSnapshot?.targetLanguage || 'myanmar',
    slangMode: Boolean(partialSnapshot?.slangMode),
    timingOffsetSeconds:
      typeof partialSnapshot?.timingOffsetSeconds === 'number' &&
      Number.isFinite(partialSnapshot.timingOffsetSeconds)
        ? Number(partialSnapshot.timingOffsetSeconds.toFixed(3))
        : 0,
    ...(partialSnapshot?.promoKit
      ? {
          promoKit: partialSnapshot.promoKit,
        }
      : {}),
    ...(sanitizeSourceMetadata(partialSnapshot?.sourceMetadata)
      ? { sourceMetadata: sanitizeSourceMetadata(partialSnapshot?.sourceMetadata) }
      : {}),
    ...(sanitizeMasterPromoLock(partialSnapshot?.masterPromoLock)
      ? { masterPromoLock: sanitizeMasterPromoLock(partialSnapshot?.masterPromoLock) }
      : {}),
  };
}

export async function listProjects(): Promise<ProjectSummary[]> {
  try {
    const db = await openStudioIndexedDB();
    const rawProjects = await new Promise<SavedProject[]>((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, 'readonly');
      const req = tx.objectStore(STORE_PROJECTS).getAll();
      req.onsuccess = () => resolve((req.result as SavedProject[]) || []);
      req.onerror = () => reject(req.error);
    });
    db.close();

    return rawProjects
      .filter((p): p is SavedProject => Boolean(p && typeof p.id === 'string'))
      .map((p) => ({
        id: p.id,
        name: p.name || 'Untitled Episode',
        updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : Date.now(),
        segmentCount:
          typeof p.segmentCount === 'number'
            ? p.segmentCount
            : Array.isArray(p.segments)
            ? p.segments.length
            : 0,
        mediaFileName: p.mediaFileName || p.checkpoint?.mediaFileName || undefined,
        sourceLang: p.sourceLang || 'other',
        targetGenre: p.targetGenre || 'Movie / Drama (Natural Spoken)',
        activeGlossaryId: p.activeGlossaryId || 'profile-default',
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch (err) {
    console.warn('Could not list projects from IndexedDB:', err);
    return [];
  }
}

export async function saveProjectSnapshot(project: SavedProject): Promise<void> {
  try {
    const cleanSegments = sanitizeSegmentsForProject(project.segments || []);
    const cleanRecapSyncedSegments = Array.isArray(project.recapSyncedSegments)
      ? sanitizeSegmentsForProject(project.recapSyncedSegments)
      : undefined;
    const cleanRecapRemappedOriginalSegments = Array.isArray(
      project.recapRemappedOriginalSegments
    )
      ? sanitizeSegmentsForProject(project.recapRemappedOriginalSegments)
      : undefined;
    const cleanMasterAnalysisCache = sanitizeMasterAnalysisCache(project.masterAnalysisCache);
    const normalized: SavedProject = {
      ...project,
      name: project.name.trim() || 'Untitled Episode',
      segments: cleanSegments,
      ...(cleanRecapSyncedSegments && cleanRecapSyncedSegments.length > 0
        ? { recapSyncedSegments: cleanRecapSyncedSegments }
        : { recapSyncedSegments: undefined }),
      ...(cleanRecapRemappedOriginalSegments && cleanRecapRemappedOriginalSegments.length > 0
        ? { recapRemappedOriginalSegments: cleanRecapRemappedOriginalSegments }
        : { recapRemappedOriginalSegments: undefined }),
      ...(typeof project.recapBurnedInSubtitles === 'boolean'
        ? { recapBurnedInSubtitles: project.recapBurnedInSubtitles }
        : {}),
      ...(cleanMasterAnalysisCache
        ? { masterAnalysisCache: cleanMasterAnalysisCache }
        : { masterAnalysisCache: undefined }),
      segmentCount: cleanSegments.length,
      updatedAt: typeof project.updatedAt === 'number' ? project.updatedAt : Date.now(),
      mediaFileName: project.mediaFileName || project.checkpoint?.mediaFileName || undefined,
      blurBand: { ...DEFAULT_OVERLAY_STYLE, ...(project.blurBand || {}) },
      stylingRules: { ...DEFAULT_SRT_STYLING_CONFIG, ...(project.stylingRules || {}) },
      timingOffsetSeconds: Number.isFinite(project.timingOffsetSeconds)
        ? Number(project.timingOffsetSeconds.toFixed(3))
        : 0,
      ...(project.promoKit ? { promoKit: project.promoKit } : {}),
      ...(project.recapScriptSegments?.length
        ? { recapScriptSegments: project.recapScriptSegments }
        : {}),
    };

    const db = await openStudioIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, 'readwrite');
      tx.objectStore(STORE_PROJECTS).put(normalized);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('Could not save project snapshot to IndexedDB:', err);
  }
}

export async function loadProjectSnapshot(id: string): Promise<SavedProject | null> {
  try {
    const db = await openStudioIndexedDB();
    const record = await new Promise<SavedProject | null>((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, 'readonly');
      const req = tx.objectStore(STORE_PROJECTS).get(id);
      req.onsuccess = () => resolve((req.result as SavedProject) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (!record) return null;
    return createNewProject(record.name, record);
  } catch (err) {
    console.warn('Could not load project snapshot from IndexedDB:', err);
    return null;
  }
}

export async function deleteProject(id: string): Promise<void> {
  const cleanId = (id || '').trim();
  if (!cleanId) return;

  // Clean up any Smart Part Mode episode outputs linked to this project's session
  try {
    const episodeSessionKey = `${LOCAL_STORAGE_EPISODE_SESSION_PREFIX}${cleanId}`;
    const rawEpisode = localStorage.getItem(episodeSessionKey);
    if (rawEpisode) {
      const parsed = JSON.parse(rawEpisode) as { sessionId?: string };
      if (parsed?.sessionId) {
        await deleteEpisodeSessionOutputsFromIDB(parsed.sessionId);
      }
    }
    localStorage.removeItem(episodeSessionKey);
    localStorage.removeItem(`${LOCAL_STORAGE_RECAP_STUDIO_PREFIX}${cleanId}`);
    localStorage.removeItem(makeProjectRecapSourceMetaKey(cleanId));
  } catch {
    // ignore localStorage cleanup errors
  }

  try {
    const db = await openStudioIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(
        [STORE_PROJECTS, STORE_WORKSPACE, STORE_MEDIA, STORE_CHUNKS],
        'readwrite'
      );
      tx.objectStore(STORE_PROJECTS).delete(cleanId);
      tx.objectStore(STORE_WORKSPACE).delete(cleanId);
      const mediaStore = tx.objectStore(STORE_MEDIA);
      mediaStore.delete(makeProjectMediaKey(cleanId));
      mediaStore.delete(makeProjectRecapMediaKey(cleanId));
      tx.objectStore(STORE_CHUNKS).delete(makeProjectChunksKey(cleanId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch (err) {
    console.warn('Could not delete project and orphan caches from IndexedDB:', err);
  }
}

// ============================================================================
// Portable `.mmproj` JSON Export & Import
// ============================================================================

const VALID_GENRES: TranslationGenre[] = [
  'Movie / Drama (Natural Spoken)',
  'Myanmar Slang / Street & Youth (မြန်မာဗန်းစကား)',
  'Anime / Donghua',
  'Documentary / Formal',
];

const VALID_TARGET_LANGS: TargetLanguageMode[] = ['myanmar', 'english', 'bilingual'];

function clampPromoTimestamp(sec: number, durationSec: number): number {
  const maxSec = Math.max(2, durationSec - 1);
  const minSec = 1;
  if (!Number.isFinite(sec)) return minSec;
  return Math.min(maxSec, Math.max(minSec, Math.round(sec * 10) / 10));
}

const MAX_SOURCE_METADATA_TEXT = 8000;
const MAX_CUSTOM_COVER_DATA_URL_CHARS = 4 * 1024 * 1024;

export function sanitizeSourceMetadata(
  raw: unknown,
  existingCustomCover?: string
): ProjectSourceMetadata | undefined {
  if (!raw || typeof raw !== 'object') {
    const custom = (existingCustomCover || '').trim();
    return custom ? { customCoverDataUrl: custom.slice(0, MAX_CUSTOM_COVER_DATA_URL_CHARS) } : undefined;
  }
  const o = raw as Record<string, unknown>;
  const sourceUrl = String(o.sourceUrl ?? '').trim().slice(0, 2048);
  const originalTitle = String(o.originalTitle ?? '').trim().slice(0, 512);
  const originalDescription = String(o.originalDescription ?? '')
    .trim()
    .slice(0, MAX_SOURCE_METADATA_TEXT);
  const originalThumbnailUrl = String(o.originalThumbnailUrl ?? '').trim().slice(0, 2048);
  let customCoverDataUrl = String(o.customCoverDataUrl ?? existingCustomCover ?? '').trim();
  if (customCoverDataUrl.length > MAX_CUSTOM_COVER_DATA_URL_CHARS) {
    customCoverDataUrl = '';
  }
  const merged: ProjectSourceMetadata = {
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(originalTitle ? { originalTitle } : {}),
    ...(originalDescription ? { originalDescription } : {}),
    ...(originalThumbnailUrl ? { originalThumbnailUrl } : {}),
    ...(customCoverDataUrl ? { customCoverDataUrl } : {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function sanitizeMasterPromoLock(raw: unknown): MasterPromoLock | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const masterBurmeseTitle = String(o.masterBurmeseTitle ?? o.master_burmese_title ?? '').trim().slice(0, 200);
  const coverHeadline = String(o.coverHeadline ?? o.cover_headline ?? '').trim().slice(0, 120);
  if (!masterBurmeseTitle && !coverHeadline) return undefined;
  const directTranslatedTitle = String(o.directTranslatedTitle ?? '').trim().slice(0, 300);
  const directTranslatedDescription = String(o.directTranslatedDescription ?? '')
    .trim()
    .slice(0, 2000);
  return {
    masterBurmeseTitle: masterBurmeseTitle || coverHeadline || 'ဇာတ်လမ်း',
    coverHeadline: coverHeadline || masterBurmeseTitle || 'မင်းမကျမှန်မယ်နဲ့',
    ...(directTranslatedTitle ? { directTranslatedTitle } : {}),
    ...(directTranslatedDescription ? { directTranslatedDescription } : {}),
  };
}

function defaultPromoCoverTimestamps(durationSec: number): number[] {
  const d = Math.max(3, durationSec);
  const t1 = clampPromoTimestamp(d * 0.35, d);
  const t2 = clampPromoTimestamp(d * 0.55, d);
  const t3 = clampPromoTimestamp(d * 0.75, d);
  return [t1, t2, t3];
}

export function sanitizePromoKitResult(
  raw: unknown,
  durationSec: number,
  fallbackSourceMode: 'subtitle' | 'recap' = 'subtitle'
): PromoKitResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const d = Math.max(3, Number.isFinite(durationSec) ? durationSec : 120);

  const hookTitles = (Array.isArray(o.hookTitles) ? o.hookTitles : [])
    .map((t) => String(t ?? '').trim())
    .filter(Boolean)
    .slice(0, 3);
  while (hookTitles.length < 3) {
    hookTitles.push(`ဇာတ်လမ်းအနှစ်ချုပ် — အပိုင်း ${hookTitles.length + 1}`);
  }

  const coverHeadline = String(o.coverHeadline ?? o.cover_headline ?? '').trim() || 'မင်းမကျမှန်မယ်နဲ့';
  const facebookSynopsis = String(o.facebookSynopsis ?? o.facebook_synopsis ?? '').trim();
  const tiktokCaption = String(o.tiktokCaption ?? o.tiktok_caption ?? '').trim();

  const hashtags = (Array.isArray(o.hashtags) ? o.hashtags : [])
    .map((t) => {
      const tag = String(t ?? '').trim();
      if (!tag) return '';
      return tag.startsWith('#') ? tag : `#${tag}`;
    })
    .filter(Boolean)
    .slice(0, 8);
  while (hashtags.length < 5) {
    hashtags.push(hashtags.length % 2 === 0 ? '#MovieRecap' : '#မြန်မာ');
  }

  const rawTs = Array.isArray(o.bestCoverTimestampsSec)
    ? o.bestCoverTimestampsSec
    : Array.isArray(o.best_cover_timestamps_sec)
    ? o.best_cover_timestamps_sec
    : [];
  const seen = new Set<number>();
  const bestCoverTimestampsSec: number[] = [];
  for (const item of rawTs) {
    const v = clampPromoTimestamp(Number(item), d);
    if (!seen.has(v)) {
      seen.add(v);
      bestCoverTimestampsSec.push(v);
    }
    if (bestCoverTimestampsSec.length >= 3) break;
  }
  const defaults = defaultPromoCoverTimestamps(d);
  for (const fallback of defaults) {
    if (bestCoverTimestampsSec.length >= 3) break;
    if (!seen.has(fallback)) {
      seen.add(fallback);
      bestCoverTimestampsSec.push(fallback);
    }
  }
  bestCoverTimestampsSec.sort((a, b) => a - b);

  const sourceRaw = String(o.sourceMode ?? o.source_mode ?? '').toLowerCase();
  const sourceMode: 'subtitle' | 'recap' =
    sourceRaw === 'recap' || sourceRaw === 'subtitle' ? sourceRaw : fallbackSourceMode;

  const directRaw = (o.directTranslation ?? o.direct_translation) as Record<string, unknown> | undefined;
  const directTranslation =
    directRaw && typeof directRaw === 'object'
      ? {
          title: String(directRaw.title ?? '').trim().slice(0, 300),
          description: String(directRaw.description ?? '').trim().slice(0, 2000),
        }
      : undefined;

  const viralRaw = (o.viralStyle ?? o.viral_style) as Record<string, unknown> | undefined;
  let viralStyle: PromoKitResult['viralStyle'] | undefined;
  if (viralRaw && typeof viralRaw === 'object') {
    const vHashtags = (Array.isArray(viralRaw.hashtags) ? viralRaw.hashtags : hashtags)
      .map((t) => {
        const tag = String(t ?? '').trim();
        if (!tag) return '';
        return tag.startsWith('#') ? tag : `#${tag}`;
      })
      .filter(Boolean)
      .slice(0, 8);
    viralStyle = {
      masterTitle: String(viralRaw.masterTitle ?? viralRaw.master_title ?? hookTitles[0] ?? '').trim().slice(0, 200),
      coverHeadline: String(viralRaw.coverHeadline ?? viralRaw.cover_headline ?? coverHeadline).trim().slice(0, 120),
      partTitle: String(viralRaw.partTitle ?? viralRaw.part_title ?? hookTitles[0] ?? '').trim().slice(0, 240),
      facebookPost: String(viralRaw.facebookPost ?? viralRaw.facebook_post ?? facebookSynopsis).trim(),
      tiktokCaption: String(viralRaw.tiktokCaption ?? viralRaw.tiktok_caption ?? tiktokCaption).trim(),
      hashtags: vHashtags.length > 0 ? vHashtags : hashtags,
    };
  }

  if (
    !facebookSynopsis &&
    !tiktokCaption &&
    hookTitles.every((h) => h.includes('အပိုင်း')) &&
    !directTranslation?.title &&
    !viralStyle?.masterTitle
  ) {
    return null;
  }

  const syncedCoverHeadline = viralStyle?.coverHeadline || coverHeadline;
  const syncedFacebook = viralStyle?.facebookPost || facebookSynopsis;
  const syncedTiktok = viralStyle?.tiktokCaption || tiktokCaption;
  const syncedHashtags = viralStyle?.hashtags?.length ? viralStyle.hashtags : hashtags;
  const syncedHooks = viralStyle?.partTitle
    ? [viralStyle.partTitle, ...hookTitles.slice(0, 2)]
    : hookTitles;

  return {
    hookTitles: syncedHooks.slice(0, 3),
    coverHeadline: syncedCoverHeadline,
    facebookSynopsis:
      syncedFacebook || 'ဒီဇာတ်လမ်းရဲ့ အစပိုင်းကို မရေးချင်ပေမဲ့ နောက်ဆက်တွဲက တကယ်ကို မဲထိုးစရာပါ…',
    tiktokCaption: syncedTiktok || 'ဒီဇာတ်က ဒီလောက်တောင် ပြင်းထန်လို့လား? 🔥\nလက်မခါးရင်မှ မကြည့်နဲ့နော်။',
    hashtags: syncedHashtags,
    bestCoverTimestampsSec,
    generatedAt:
      typeof o.generatedAt === 'number' && Number.isFinite(o.generatedAt)
        ? o.generatedAt
        : Date.now(),
    sourceMode,
    ...(directTranslation?.title || directTranslation?.description
      ? { directTranslation }
      : {}),
    ...(viralStyle?.masterTitle || viralStyle?.coverHeadline ? { viralStyle } : {}),
  };
}

/**
 * `.mmproj` has no video blob — normalize checkpoint so import never advertises
 * mid-pipeline Whisper/FFmpeg resume without local media/chunks.
 */
export function normalizeMmprojImportedCheckpoint(
  segments: SubtitleSegment[],
  checkpoint: PipelineCheckpoint
): PipelineCheckpoint {
  if (segments.length === 0) {
    return {
      ...DEFAULT_CHECKPOINT,
      ...checkpoint,
      lastUpdatedAt: new Date().toISOString(),
    };
  }

  const allLocalized = segments.every(
    (s) => Boolean(s.burmeseText?.trim()) || Boolean(s.perfectBurmeseText?.trim())
  );
  const hasOcrSegments = segments.some(
    (s) => s.source === 'visual_ocr' || Boolean(s.isVisualOcr)
  );

  return {
    ...checkpoint,
    mediaFileSize: null,
    totalAudioChunks: 0,
    completedWhisperChunks: 0,
    stage1Completed: false,
    stage2Completed: true,
    stage3Completed: allLocalized,
    visualOcrCompleted: Boolean(checkpoint.visualOcrCompleted && hasOcrSegments),
    lastUpdatedAt: new Date().toISOString(),
  };
}

export function buildMmprojPayload(
  project: SavedProject,
  glossaryProfile?: SeriesProfile
): MmprojFilePayload {
  const cleanSegments = sanitizeSegmentsForProject(project.segments || []);
  const cleanRecapSyncedSegments = Array.isArray(project.recapSyncedSegments)
    ? sanitizeSegmentsForProject(project.recapSyncedSegments)
    : undefined;
  const cleanRecapRemappedOriginalSegments = Array.isArray(
    project.recapRemappedOriginalSegments
  )
    ? sanitizeSegmentsForProject(project.recapRemappedOriginalSegments)
    : undefined;
  const cleanMasterAnalysisCache = sanitizeMasterAnalysisCache(project.masterAnalysisCache);
  const normalizedProject: SavedProject = {
    ...project,
    segments: cleanSegments,
    ...(cleanRecapSyncedSegments && cleanRecapSyncedSegments.length > 0
      ? { recapSyncedSegments: cleanRecapSyncedSegments }
      : { recapSyncedSegments: undefined }),
    ...(cleanRecapRemappedOriginalSegments && cleanRecapRemappedOriginalSegments.length > 0
      ? { recapRemappedOriginalSegments: cleanRecapRemappedOriginalSegments }
      : { recapRemappedOriginalSegments: undefined }),
    ...(typeof project.recapBurnedInSubtitles === 'boolean'
      ? { recapBurnedInSubtitles: project.recapBurnedInSubtitles }
      : {}),
    ...(cleanMasterAnalysisCache
      ? { masterAnalysisCache: cleanMasterAnalysisCache }
      : { masterAnalysisCache: undefined }),
    ...(project.promoKit ? { promoKit: project.promoKit } : { promoKit: undefined }),
    ...(project.sourceMetadata ? { sourceMetadata: project.sourceMetadata } : {}),
    ...(project.masterPromoLock ? { masterPromoLock: project.masterPromoLock } : {}),
    segmentCount: cleanSegments.length,
    updatedAt: Date.now(),
  };

  return {
    version: MMPROJ_SCHEMA_VERSION,
    app: MMPROJ_APP_ID,
    exportedAt: new Date().toISOString(),
    project: normalizedProject,
    ...(glossaryProfile ? { glossaryProfile } : {}),
  };
}

export function downloadMmprojFile(
  project: SavedProject,
  glossaryProfile?: SeriesProfile
): string {
  const payload = buildMmprojPayload(project, glossaryProfile);
  const safeBase =
    (project.name || project.baseFileName || 'episode')
      .trim()
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, '_')
      .slice(0, 72) || 'episode';
  const filename = `${safeBase}.mmproj`;

  const jsonString = JSON.stringify(payload, null, 2);
  const blob = new Blob([jsonString], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  return filename;
}

export function parseMmprojFile(rawText: string): {
  project: SavedProject;
  glossaryProfile?: SeriesProfile;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('Invalid .mmproj file: JSON syntax could not be parsed.');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid .mmproj file: expected a JSON object.');
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.app !== MMPROJ_APP_ID) {
    throw new Error(
      `Unsupported project file: expected app "${MMPROJ_APP_ID}".`
    );
  }

  if (obj.version !== MMPROJ_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported .mmproj schema version (${String(obj.version)}). Expected version ${MMPROJ_SCHEMA_VERSION}.`
    );
  }

  const rawProj = obj.project;
  if (!rawProj || typeof rawProj !== 'object') {
    throw new Error('Invalid .mmproj file: missing "project" payload.');
  }

  const p = rawProj as Record<string, unknown>;
  if (!Array.isArray(p.segments)) {
    throw new Error('Invalid .mmproj file: "project.segments" must be an array.');
  }

  const sanitizedSegments = sanitizeSegmentsForProject(p.segments as SubtitleSegment[]);

  const rawGenre = p.targetGenre as TranslationGenre;
  const targetGenre: TranslationGenre = VALID_GENRES.includes(rawGenre)
    ? rawGenre
    : 'Movie / Drama (Natural Spoken)';

  const rawTargetLang = p.targetLanguage as TargetLanguageMode;
  const targetLanguage: TargetLanguageMode = VALID_TARGET_LANGS.includes(rawTargetLang)
    ? rawTargetLang
    : 'myanmar';

  const rawSourceLang = p.sourceLang as ProjectSourceLanguage;
  const sourceLang: ProjectSourceLanguage =
    rawSourceLang === 'zh' || rawSourceLang === 'en' || rawSourceLang === 'other'
      ? rawSourceLang
      : sanitizedSegments.length > 0
      ? detectTranscriptSourceLanguage(sanitizedSegments)
      : 'other';

  const rawBlur =
    p.blurBand && typeof p.blurBand === 'object'
      ? ({ ...DEFAULT_OVERLAY_STYLE, ...(p.blurBand as Partial<OverlayStyleConfig>) } as OverlayStyleConfig)
      : { ...DEFAULT_OVERLAY_STYLE };

  const rawStyling =
    p.stylingRules && typeof p.stylingRules === 'object'
      ? ({
          ...DEFAULT_SRT_STYLING_CONFIG,
          ...(p.stylingRules as Partial<SrtStylingConfig>),
          rules: Array.isArray((p.stylingRules as Partial<SrtStylingConfig>).rules)
            ? (p.stylingRules as SrtStylingConfig).rules
            : DEFAULT_SRT_STYLING_CONFIG.rules,
        } as SrtStylingConfig)
      : { ...DEFAULT_SRT_STYLING_CONFIG };

  const rawCheckpoint =
    p.checkpoint && typeof p.checkpoint === 'object'
      ? ({
          ...DEFAULT_CHECKPOINT,
          ...(p.checkpoint as Partial<PipelineCheckpoint>),
        } as PipelineCheckpoint)
      : {
          ...DEFAULT_CHECKPOINT,
          mediaFileName: typeof p.mediaFileName === 'string' ? p.mediaFileName : null,
          lastUpdatedAt: new Date().toISOString(),
        };

  const normalizedCheckpoint = normalizeMmprojImportedCheckpoint(
    sanitizedSegments,
    rawCheckpoint
  );

  const projectName =
    typeof p.name === 'string' && p.name.trim() ? p.name.trim() : 'Imported Episode';

  const sanitizedRecapSyncedSegments = Array.isArray(p.recapSyncedSegments)
    ? sanitizeSegmentsForProject(p.recapSyncedSegments as SubtitleSegment[])
    : undefined;
  const sanitizedRecapRemappedOriginalSegments = Array.isArray(
    p.recapRemappedOriginalSegments
  )
    ? sanitizeSegmentsForProject(p.recapRemappedOriginalSegments as SubtitleSegment[])
    : undefined;
  const sanitizedRecapScriptSegments = Array.isArray(p.recapScriptSegments)
    ? (p.recapScriptSegments as RecapSegment[])
    : undefined;
  const sanitizedMasterAnalysisCache = sanitizeMasterAnalysisCache(p.masterAnalysisCache);
  const importDurationHint =
    sanitizedMasterAnalysisCache?.durationSec ??
    Math.max(
      3,
      ...sanitizedSegments.map((s) => (Number.isFinite(s.endTime) ? s.endTime : 0))
    );
  const sanitizedPromoKit =
    p.promoKit != null
      ? sanitizePromoKitResult(p.promoKit, importDurationHint, 'subtitle')
      : undefined;

  const project: SavedProject = createNewProject(projectName, {
    id: typeof p.id === 'string' && p.id.trim() ? p.id.trim() : generateProjectId(),
    name: projectName,
    updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : Date.now(),
    mediaFileName:
      typeof p.mediaFileName === 'string' && p.mediaFileName.trim()
        ? p.mediaFileName.trim()
        : rawCheckpoint.mediaFileName || undefined,
    baseFileName:
      typeof p.baseFileName === 'string' && p.baseFileName.trim()
        ? p.baseFileName.trim()
        : projectName.replace(/[\\/:*?"<>|]+/g, '_'),
    segments: sanitizedSegments,
    recapSyncedSegments: sanitizedRecapSyncedSegments,
    recapRemappedOriginalSegments: sanitizedRecapRemappedOriginalSegments,
    recapBurnedInSubtitles: Boolean(p.recapBurnedInSubtitles),
    recapScriptSegments: sanitizedRecapScriptSegments,
    masterAnalysisCache: sanitizedMasterAnalysisCache,
    checkpoint: normalizedCheckpoint,
    activeGlossaryId:
      typeof p.activeGlossaryId === 'string' && p.activeGlossaryId.trim()
        ? p.activeGlossaryId.trim()
        : 'profile-default',
    blurBand: rawBlur,
    stylingRules: rawStyling,
    sourceLang,
    targetGenre,
    targetLanguage,
    slangMode: Boolean(p.slangMode),
    timingOffsetSeconds:
      typeof p.timingOffsetSeconds === 'number' && Number.isFinite(p.timingOffsetSeconds)
        ? Number(p.timingOffsetSeconds.toFixed(3))
        : 0,
    ...(sanitizedPromoKit ? { promoKit: sanitizedPromoKit } : {}),
  });

  let glossaryProfile: SeriesProfile | undefined;
  if (obj.glossaryProfile && typeof obj.glossaryProfile === 'object') {
    const gp = obj.glossaryProfile as Record<string, unknown>;
    if (typeof gp.name === 'string' && gp.name.trim() && Array.isArray(gp.entries)) {
      const validEntries: GlossaryEntry[] = (gp.entries as unknown[])
        .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
        .map((e, i) => ({
          id:
            typeof e.id === 'string' && e.id.trim()
              ? e.id.trim()
              : `imp-term-${Date.now()}-${i}`,
          originalTerm: typeof e.originalTerm === 'string' ? e.originalTerm.trim() : '',
          myanmarTranslation:
            typeof e.myanmarTranslation === 'string' ? e.myanmarTranslation.trim() : '',
          pronounNote: typeof e.pronounNote === 'string' ? e.pronounNote.trim() : '',
        }))
        .filter((e) => Boolean(e.originalTerm));

      glossaryProfile = {
        id:
          typeof gp.id === 'string' && gp.id.trim()
            ? gp.id.trim()
            : `profile-imp-${Date.now()}`,
        name: gp.name.trim(),
        entries: validEntries,
        updatedAt:
          typeof gp.updatedAt === 'string' ? gp.updatedAt : new Date().toISOString(),
      };
    }
  }

  return { project, glossaryProfile };
}

