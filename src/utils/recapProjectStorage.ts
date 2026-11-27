import type { RecapSegment, RecapVisualAnalysisMode } from '../types/recap';

export const LEGACY_RECAP_STORAGE_KEY = 'mm_sub_recap_studio_v1';
export const RECAP_PROJECT_STORAGE_PREFIX = 'mm_sub_recap_studio_v2_';

export function getRecapStorageKey(projectId?: string): string {
  const cleanId = (projectId || '').trim();
  return cleanId ? `${RECAP_PROJECT_STORAGE_PREFIX}${cleanId}` : LEGACY_RECAP_STORAGE_KEY;
}

interface PersistedRecapState {
  segments: RecapSegment[];
  visualAnalysisMode?: RecapVisualAnalysisMode;
}

function loadPersistedRecapState(projectId?: string): PersistedRecapState | null {
  try {
    const projectKey = getRecapStorageKey(projectId);
    let raw = localStorage.getItem(projectKey);
    if (!raw && projectId) {
      const hasAnyV2Key = Object.keys(localStorage).some((k) =>
        k.startsWith(RECAP_PROJECT_STORAGE_PREFIX)
      );
      if (!hasAnyV2Key) {
        raw = localStorage.getItem(LEGACY_RECAP_STORAGE_KEY);
      }
    }
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && Array.isArray(parsed.segments)) {
      return {
        segments: parsed.segments as RecapSegment[],
        visualAnalysisMode:
          parsed.visualAnalysisMode === 'srt_only' ? 'srt_only' : 'dense_storyboard',
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function loadRecapScriptSegmentsForProject(projectId?: string): RecapSegment[] {
  const saved = loadPersistedRecapState(projectId);
  if (!saved?.segments?.length) return [];
  return saved.segments.filter((s) => Boolean(String(s.text ?? '').trim()));
}