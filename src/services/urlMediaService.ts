export type UrlFetchMode = 'smart_auto' | 'subtitles_only' | 'audio_only' | 'full_video';
export type UrlPreferredResolution = '1080p' | '720p' | '480p';

export interface UrlInspectSubtitleTrack {
  lang: string;
  label: string;
  isAuto: boolean;
}

export interface UrlInspectResult {
  title: string;
  duration: number;
  thumbnail?: string;
  extractor: string;
  isDirectMedia: boolean;
  availableSubtitles: UrlInspectSubtitleTrack[];
  youtubeVideoId?: string;
  requiresHybridDeviceIp?: boolean;
}

export interface YouTubeBrowserMeta {
  videoId: string;
  canonicalUrl: string;
  title: string;
  authorName: string;
  thumbnail: string;
}

export function extractYouTubeVideoId(rawUrl: string): string | null {
  const match = rawUrl
    .trim()
    .match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([0-9A-Za-z_-]{11})/);
  return match ? match[1] : null;
}

export function sanitizeTitleForFileName(rawTitle: string): string {
  const clean = rawTitle
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
  return clean || 'youtube_video';
}

/**
 * Resolves YouTube video Title, Channel, and Thumbnail directly from the user's browser IP
 * via YouTube's public CORS-friendly oEmbed endpoint (`youtube.com/oembed`).
 */
export async function fetchYouTubeOEmbedFromBrowser(
  rawUrl: string
): Promise<YouTubeBrowserMeta | null> {
  const videoId = extractYouTubeVideoId(rawUrl);
  if (!videoId) return null;
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;

  try {
    const resp = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`
    );
    if (resp.ok) {
      const data = (await resp.json()) as {
        title?: string;
        author_name?: string;
        thumbnail_url?: string;
      };
      return {
        videoId,
        canonicalUrl,
        title: data.title || `YouTube_${videoId}`,
        authorName: data.author_name || '',
        thumbnail: data.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      };
    }
  } catch {
    // Fallback to server inspect or default videoId metadata
  }

  return {
    videoId,
    canonicalUrl,
    title: `YouTube_${videoId}`,
    authorName: '',
    thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
  };
}

export type BrowserCookieSource =
  | 'none'
  | 'chrome'
  | 'edge'
  | 'brave'
  | 'firefox'
  | 'safari'
  | 'chromium';

export interface LocalCompanionStatus {
  mode: 'local_companion' | 'localhost_server' | 'cloud_server';
  connected: boolean;
  baseUrl: string;
  hasYtDlp: boolean;
  ytDlpVersion?: string;
  hasNativeFfmpeg: boolean;
  ffmpegVersion?: string;
  hardwareEncoder?: string;
}

export interface UrlFetchResult {
  title: string;
  duration: number;
  extractor: string;
  hasSubtitles: boolean;
  srtContent: string | null;
  subtitleLang: string | null;
  mediaFile: File | null;
}

const URL_COOKIE_STORAGE_KEYS = {
  COOKIES_TXT: 'subtitle_ytdlp_cookies_txt_v1',
  BILIBILI_SESSDATA: 'subtitle_bilibili_sessdata_v1',
  COOKIES_FROM_BROWSER: 'subtitle_ytdlp_cookies_from_browser_v1',
  COMPANION_URL: 'subtitle_local_companion_url_v1',
};

export const DEFAULT_COMPANION_URL = 'http://127.0.0.1:48765';

async function parseApiJsonResponse<T>(response: Response, requestUrl: string): Promise<T> {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const text = (await response.text()).trim();
  const looksHtml =
    text.startsWith('<!DOCTYPE') ||
    text.startsWith('<!doctype') ||
    text.startsWith('<html') ||
    (text.startsWith('<') && !contentType.includes('application/json'));

  if (looksHtml) {
    throw new Error(
      `API မှ JSON မရရှိပါ (HTTP ${response.status}) — ${requestUrl} က HTML ပြန်ပို့ခဲ့သည်။ npm run dev ဖြင့် Express+API စတင်ထားပြီး Companion URL သည် port 48765 မှန်ကန်မှုကို စစ်ပါ။`
    );
  }
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(
      `API မှ JSON မရရှိပါ (HTTP ${response.status}) — ${requestUrl}: ${text.slice(0, 160)}`
    );
  }
}

export function loadSavedUrlCookies(): {
  cookiesText: string;
  bilibiliSessdata: string;
  cookiesFromBrowser: BrowserCookieSource;
  companionUrl: string;
} {
  try {
    const rawBrowser = (localStorage.getItem(URL_COOKIE_STORAGE_KEYS.COOKIES_FROM_BROWSER) ||
      'none') as BrowserCookieSource;
    const defaultBrowser: BrowserCookieSource =
      rawBrowser && rawBrowser !== 'none' ? rawBrowser : 'none';

    return {
      cookiesText: localStorage.getItem(URL_COOKIE_STORAGE_KEYS.COOKIES_TXT) || '',
      bilibiliSessdata: localStorage.getItem(URL_COOKIE_STORAGE_KEYS.BILIBILI_SESSDATA) || '',
      cookiesFromBrowser: defaultBrowser,
      companionUrl:
        localStorage.getItem(URL_COOKIE_STORAGE_KEYS.COMPANION_URL) || DEFAULT_COMPANION_URL,
    };
  } catch {
    return {
      cookiesText: '',
      bilibiliSessdata: '',
      cookiesFromBrowser: 'none',
      companionUrl: DEFAULT_COMPANION_URL,
    };
  }
}

export function saveUrlCookiesToStorage(
  cookiesText: string,
  bilibiliSessdata: string,
  cookiesFromBrowser?: BrowserCookieSource,
  companionUrl?: string
): void {
  try {
    localStorage.setItem(URL_COOKIE_STORAGE_KEYS.COOKIES_TXT, cookiesText);
    localStorage.setItem(URL_COOKIE_STORAGE_KEYS.BILIBILI_SESSDATA, bilibiliSessdata);
    if (cookiesFromBrowser) {
      localStorage.setItem(URL_COOKIE_STORAGE_KEYS.COOKIES_FROM_BROWSER, cookiesFromBrowser);
    }
    if (companionUrl !== undefined) {
      localStorage.setItem(
        URL_COOKIE_STORAGE_KEYS.COMPANION_URL,
        companionUrl.trim() || DEFAULT_COMPANION_URL
      );
    }
  } catch {
    // ignore storage errors
  }
}

/**
 * Probes whether the user's PC is running the Local Companion (`http://127.0.0.1:48765`)
 * or if the web app itself is running on `localhost:3000` (`npm run dev`).
 */
export async function detectLocalCompanionStatus(
  customCompanionUrl?: string
): Promise<LocalCompanionStatus> {
  const targetCompanion = (customCompanionUrl || DEFAULT_COMPANION_URL).replace(/\/+$/, '');

  // 1. Try probing Local Companion on 127.0.0.1:48765 first
  const companionCapabilitiesUrl = `${targetCompanion}/api/system/capabilities`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1800);
    const resp = await fetch(companionCapabilitiesUrl, {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (resp.ok) {
      const data = await parseApiJsonResponse<{
        mode?: string;
        status?: string;
        hasYtDlp?: boolean;
        ytDlpVersion?: string;
        hasNativeFfmpeg?: boolean;
        ffmpegVersion?: string;
        hardwareEncoder?: string;
      }>(resp, companionCapabilitiesUrl);
      if (data.mode === 'local_companion') {
        return {
          mode: 'local_companion',
          connected: true,
          baseUrl: targetCompanion,
          hasYtDlp: Boolean(data.hasYtDlp),
          ytDlpVersion: data.ytDlpVersion,
          hasNativeFfmpeg: Boolean(data.hasNativeFfmpeg),
          ffmpegVersion: data.ffmpegVersion,
          hardwareEncoder: data.hardwareEncoder || 'Native FFmpeg (8x-15x)',
        };
      }
    }
  } catch {
    // Local companion port 48765 not running or non-companion host
  }

  // 2. Check current server capabilities (/api/system/capabilities)
  const isLocalhostOrigin =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

  const serverCapabilitiesUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/api/system/capabilities`
      : '/api/system/capabilities';
  try {
    const resp = await fetch('/api/system/capabilities');
    if (resp.ok) {
      const data = await parseApiJsonResponse<{
        hasYtDlp?: boolean;
        ytDlpVersion?: string;
        hasNativeFfmpeg?: boolean;
        ffmpegVersion?: string;
        hardwareEncoder?: string;
      }>(resp, serverCapabilitiesUrl);
      return {
        mode: isLocalhostOrigin ? 'localhost_server' : 'cloud_server',
        connected: isLocalhostOrigin,
        baseUrl: '',
        hasYtDlp: Boolean(data.hasYtDlp),
        ytDlpVersion: data.ytDlpVersion,
        hasNativeFfmpeg: Boolean(data.hasNativeFfmpeg),
        ffmpegVersion: data.ffmpegVersion,
        hardwareEncoder: data.hardwareEncoder || 'libx264 (Native Fast)',
      };
    }
  } catch {
    // ignore
  }

  return {
    mode: isLocalhostOrigin ? 'localhost_server' : 'cloud_server',
    connected: isLocalhostOrigin,
    baseUrl: '',
    hasYtDlp: true,
    hasNativeFfmpeg: true,
  };
}

export async function inspectRemoteVideoUrl(
  url: string,
  cookiesText?: string,
  bilibiliSessdata?: string,
  cookiesFromBrowser?: BrowserCookieSource
): Promise<UrlInspectResult> {
  const saved = loadSavedUrlCookies();
  const activeBrowserCookie = cookiesFromBrowser ?? saved.cookiesFromBrowser;
  const companion = await detectLocalCompanionStatus(saved.companionUrl);
  const apiBase = companion.mode === 'local_companion' ? companion.baseUrl : '';
  const resolvedCookiesText = cookiesText ?? saved.cookiesText;
  const resolvedBilibiliSessdata = bilibiliSessdata ?? saved.bilibiliSessdata;

  const inspectUrl = `${apiBase}/api/media/inspect-url`;
  const response = await fetch(inspectUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: url.trim(),
      cookiesText: resolvedCookiesText || undefined,
      bilibiliSessdata: resolvedBilibiliSessdata || undefined,
      cookiesFromBrowser:
        activeBrowserCookie && activeBrowserCookie !== 'none'
          ? activeBrowserCookie
          : undefined,
    }),
  });

  const data = await parseApiJsonResponse<Partial<UrlInspectResult> & { error?: string }>(
    response,
    inspectUrl
  );

  if (!response.ok) {
    throw new Error(data.error || `Failed to inspect URL (HTTP ${response.status}).`);
  }

  return {
    title: data.title || 'Remote Video',
    duration: data.duration || 0,
    thumbnail: data.thumbnail || '',
    extractor: data.extractor || 'yt-dlp',
    isDirectMedia: Boolean(data.isDirectMedia),
    availableSubtitles: Array.isArray(data.availableSubtitles) ? data.availableSubtitles : [],
    youtubeVideoId: data.youtubeVideoId,
    requiresHybridDeviceIp: Boolean(data.requiresHybridDeviceIp),
  };
}

export async function fetchRemoteVideoAndSubtitles(
  url: string,
  fetchMode: UrlFetchMode,
  preferredResolution: UrlPreferredResolution,
  cookiesText?: string,
  bilibiliSessdata?: string,
  onProgress?: (statusText: string, percent?: number) => void,
  cookiesFromBrowser?: BrowserCookieSource
): Promise<UrlFetchResult> {
  const saved = loadSavedUrlCookies();
  const activeBrowserCookie = cookiesFromBrowser ?? saved.cookiesFromBrowser;
  const companion = await detectLocalCompanionStatus(saved.companionUrl);
  const apiBase = companion.mode === 'local_companion' ? companion.baseUrl : '';
  const resolvedCookiesText = cookiesText ?? saved.cookiesText;
  const resolvedBilibiliSessdata = bilibiliSessdata ?? saved.bilibiliSessdata;
  const hasCookieFile = Boolean(resolvedCookiesText.trim() || resolvedBilibiliSessdata.trim());
  const companionAuthHint =
    activeBrowserCookie !== 'none'
      ? `--cookies-from-browser ${activeBrowserCookie}`
      : hasCookieFile
      ? 'cookies.txt'
      : 'အမည်မသိ (လက်မှတ်မထည့်)';

  onProgress?.(
    companion.mode === 'local_companion'
      ? `Local Companion (${companion.baseUrl}) မှ ${companionAuthHint} ဖြင့် ဆွဲထုတ်နေပါသည်...`
      : fetchMode === 'subtitles_only'
      ? 'Extracting CC/AI subtitles from video link via yt-dlp...'
      : `Running yt-dlp${
          activeBrowserCookie !== 'none'
            ? ` (--cookies-from-browser ${activeBrowserCookie})`
            : hasCookieFile
            ? ' (--cookies file)'
            : ''
        }: checking CC subtitles & fetching media stream...`,
    15
  );

  const fetchUrl = `${apiBase}/api/media/fetch-url`;
  const response = await fetch(fetchUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: url.trim(),
      fetchMode,
      preferredResolution,
      cookiesText: resolvedCookiesText || undefined,
      bilibiliSessdata: resolvedBilibiliSessdata || undefined,
      cookiesFromBrowser:
        activeBrowserCookie && activeBrowserCookie !== 'none'
          ? activeBrowserCookie
          : undefined,
    }),
  });

  const data = await parseApiJsonResponse<{
    title?: string;
    duration?: number;
    extractor?: string;
    hasSubtitles?: boolean;
    srtContent?: string | null;
    subtitleLang?: string | null;
    mediaDownloadUrl?: string | null;
    mediaFileName?: string | null;
    mediaMimeType?: string | null;
    error?: string;
  }>(response, fetchUrl);

  if (!response.ok) {
    throw new Error(data.error || `Failed to fetch URL (HTTP ${response.status}).`);
  }

  let mediaFile: File | null = null;

  if (data.mediaDownloadUrl && data.mediaFileName) {
    const resolvedDownloadUrl = /^https?:\/\//i.test(data.mediaDownloadUrl)
      ? data.mediaDownloadUrl
      : `${apiBase}${data.mediaDownloadUrl}`;

    onProgress?.(`Downloading "${data.mediaFileName}" into studio memory...`, 55);
    mediaFile = await downloadTempMediaInChunks(
      resolvedDownloadUrl,
      data.mediaFileName,
      data.mediaMimeType || 'video/mp4',
      onProgress
    );
  }

  onProgress?.('URL media & subtitle fetch complete!', 100);

  return {
    title: data.title || 'remote_video',
    duration: data.duration || 0,
    extractor: data.extractor || 'yt-dlp',
    hasSubtitles: Boolean(data.hasSubtitles && data.srtContent),
    srtContent: data.srtContent || null,
    subtitleLang: data.subtitleLang || null,
    mediaFile,
  };
}

const TEMP_DOWNLOAD_CHUNK_BYTES = 12 * 1024 * 1024; // 12 MB slices (< Cloud Run 32 MB response cap)
const TEMP_DOWNLOAD_PARALLEL_WORKERS = 3;

/**
 * Downloads a temporary server media file (`/api/media/download-temp/:jobId/:filename`)
 * using `?meta=1` + 12 MB byte-range slices (3x parallel) so 80–150 MB 10-minute video parts
 * never hit Cloud Run's 32 MB single-response limit.
 */
export async function downloadTempMediaInChunks(
  resolvedDownloadUrl: string,
  fileName: string,
  mimeType: string,
  onProgress?: (statusText: string, percent?: number) => void,
  signal?: AbortSignal
): Promise<File> {
  const sep = resolvedDownloadUrl.includes('?') ? '&' : '?';

  const metaRes = await fetch(`${resolvedDownloadUrl}${sep}meta=1`, { signal });
  if (!metaRes.ok) {
    throw new Error(
      `Failed to read temporary section metadata (HTTP ${metaRes.status}).`
    );
  }
  const meta = (await metaRes.json().catch(() => ({}))) as {
    ok?: boolean;
    size?: number;
    fileName?: string;
    mimeType?: string;
  };
  const totalBytes = Number(meta.size) || 0;
  const effectiveMime = mimeType || meta.mimeType || 'video/mp4';

  if (totalBytes <= 0) {
    throw new Error('Fetched video section is empty (0 bytes).');
  }

  // Fast single-shot download for small files (< 20 MB)
  if (totalBytes <= 20 * 1024 * 1024) {
    const resp = await fetch(`${resolvedDownloadUrl}${sep}cleanup=1`, { signal });
    if (!resp.ok) {
      throw new Error(`Failed to download section file (HTTP ${resp.status}).`);
    }
    const blob = await resp.blob();
    onProgress?.(`Loaded ${(totalBytes / (1024 * 1024)).toFixed(1)} MB section`, 98);
    return new File([blob], fileName, { type: effectiveMime });
  }

  const totalChunks = Math.max(1, Math.ceil(totalBytes / TEMP_DOWNLOAD_CHUNK_BYTES));
  const chunkBlobs: Blob[] = new Array(totalChunks);
  let downloadedBytes = 0;

  const fetchSlice = async (chunkIndex: number, isFinalCleanup: boolean): Promise<void> => {
    const start = chunkIndex * TEMP_DOWNLOAD_CHUNK_BYTES;
    const end = Math.min(totalBytes - 1, start + TEMP_DOWNLOAD_CHUNK_BYTES - 1);
    const cleanupParam = isFinalCleanup ? '&cleanup=1' : '';
    let lastStatus = 0;

    for (let attempt = 1; attempt <= 3; attempt++) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const res = await fetch(
        `${resolvedDownloadUrl}${sep}start=${start}&end=${end}${cleanupParam}`,
        { signal }
      );
      lastStatus = res.status;
      if (res.ok) {
        const blob = await res.blob();
        chunkBlobs[chunkIndex] = blob;
        downloadedBytes += blob.size;
        const pct = Math.min(
          98,
          Math.round(55 + (downloadedBytes / totalBytes) * 43)
        );
        onProgress?.(
          `Downloading section (${(downloadedBytes / (1024 * 1024)).toFixed(1)} / ${(
            totalBytes /
            (1024 * 1024)
          ).toFixed(1)} MB)...`,
          pct
        );
        return;
      }
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 1200 * attempt));
      }
    }
    throw new Error(
      `Failed to download section slice ${chunkIndex + 1}/${totalChunks} (HTTP ${lastStatus}).`
    );
  };

  // Download chunks 0..(totalChunks - 2) with 3x parallel workers
  const parallelCount = Math.max(0, totalChunks - 1);
  if (parallelCount > 0) {
    let cursor = 0;
    const workers = Math.min(TEMP_DOWNLOAD_PARALLEL_WORKERS, parallelCount);
    const runWorker = async () => {
      while (cursor < parallelCount) {
        const idx = cursor++;
        await fetchSlice(idx, false);
      }
    };
    await Promise.all(Array.from({ length: workers }, () => runWorker()));
  }

  // Download final chunk last with `cleanup=1` so server temp folder is removed cleanly after transfer
  await fetchSlice(totalChunks - 1, true);

  const assembled = new Blob(chunkBlobs, { type: effectiveMime });
  return new File([assembled], fileName, { type: effectiveMime });
}

export interface FetchRemoteVideoSectionParams {
  url: string;
  startSec: number;
  durationSec: number;
  partNumber: number;
  preferredResolution?: UrlPreferredResolution;
  cookiesText?: string;
  bilibiliSessdata?: string;
  cookiesFromBrowser?: BrowserCookieSource;
  onProgress?: (statusText: string, percent?: number) => void;
  signal?: AbortSignal;
}

/**
 * Fetches ONLY a single `[startSec .. startSec + durationSec]` window of a remote video URL
 * via `POST /api/media/fetch-section` (never downloads the entire 2-hour video).
 */
export async function fetchRemoteVideoSection(
  params: FetchRemoteVideoSectionParams
): Promise<{
  mediaFile: File;
  sizeBytes: number;
  actualDurationSec: number;
  strategy: string;
}> {
  const saved = loadSavedUrlCookies();
  const activeBrowserCookie = params.cookiesFromBrowser ?? saved.cookiesFromBrowser;
  const companion = await detectLocalCompanionStatus(saved.companionUrl);
  const sectionApiBase = '';

  params.onProgress?.(
    `Part ${params.partNumber}: Server မှ ${Math.floor(params.startSec / 60)}m–${Math.ceil(
      (params.startSec + params.durationSec) / 60
    )}m အပိုင်းကိုသာ သီးသန့်ဆွဲထုတ်နေသည်...`,
    15
  );

  const sectionUrl = `${sectionApiBase}/api/media/fetch-section`;
  const response = await fetch(sectionUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: params.signal,
    body: JSON.stringify({
      url: params.url.trim(),
      startSec: Math.max(0, params.startSec),
      durationSec: Math.max(10, params.durationSec),
      partNumber: params.partNumber,
      preferredResolution: params.preferredResolution || '720p',
      cookiesText: params.cookiesText || undefined,
      bilibiliSessdata: params.bilibiliSessdata || undefined,
      cookiesFromBrowser:
        activeBrowserCookie && activeBrowserCookie !== 'none'
          ? activeBrowserCookie
          : undefined,
    }),
  });

  const data = await parseApiJsonResponse<{
    ok?: boolean;
    mediaDownloadUrl?: string;
    mediaFileName?: string;
    mediaMimeType?: string;
    sizeBytes?: number;
    actualDurationSec?: number;
    strategy?: string;
    error?: string;
  }>(response, sectionUrl);

  if (!response.ok || !data.mediaDownloadUrl || !data.mediaFileName) {
    throw new Error(
      data.error || `Failed to fetch Part ${params.partNumber} section (HTTP ${response.status}).`
    );
  }

  const resolvedDownloadUrl = /^https?:\/\//i.test(data.mediaDownloadUrl)
    ? data.mediaDownloadUrl
    : `${sectionApiBase}${data.mediaDownloadUrl}`;

  params.onProgress?.(
    `Part ${params.partNumber}: Section MP4 (${(
      (data.sizeBytes || 0) /
      (1024 * 1024)
    ).toFixed(1)} MB) ကို Studio ထဲသို့ ဆွဲယူနေသည်...`,
    52
  );

  const mediaFile = await downloadTempMediaInChunks(
    resolvedDownloadUrl,
    data.mediaFileName,
    data.mediaMimeType || 'video/mp4',
    params.onProgress,
    params.signal
  );

  params.onProgress?.(`Part ${params.partNumber} ready!`, 100);

  return {
    mediaFile,
    sizeBytes: data.sizeBytes || mediaFile.size,
    actualDurationSec: data.actualDurationSec || params.durationSec,
    strategy: data.strategy || 'yt_dlp_section',
  };
}

/**
 * Fallback section slicer for non-MP4 local videos (MKV/WebM/AVI) uploaded via chunked upload.
 */
export async function splitUploadedVideoSection(params: {
  uploadId: string;
  startSec: number;
  durationSec: number;
  partNumber: number;
  onProgress?: (statusText: string, percent?: number) => void;
  signal?: AbortSignal;
}): Promise<{
  mediaFile: File;
  sizeBytes: number;
  actualDurationSec: number;
}> {
  params.onProgress?.(
    `Part ${params.partNumber}: Server FFmpeg ဖြင့် ${Math.floor(
      params.startSec / 60
    )}m–${Math.ceil((params.startSec + params.durationSec) / 60)}m အပိုင်းကို ဖြတ်ထုတ်နေသည်...`,
    25
  );

  const response = await fetch('/api/media/split-section', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: params.signal,
    body: JSON.stringify({
      uploadId: params.uploadId,
      startSec: Math.max(0, params.startSec),
      durationSec: Math.max(10, params.durationSec),
      partNumber: params.partNumber,
    }),
  });

  const data = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    mediaDownloadUrl?: string;
    mediaFileName?: string;
    mediaMimeType?: string;
    sizeBytes?: number;
    actualDurationSec?: number;
    error?: string;
  };

  if (!response.ok || !data.mediaDownloadUrl || !data.mediaFileName) {
    throw new Error(
      data.error || `Failed to split Part ${params.partNumber} on server (HTTP ${response.status}).`
    );
  }

  const mediaFile = await downloadTempMediaInChunks(
    data.mediaDownloadUrl,
    data.mediaFileName,
    data.mediaMimeType || 'video/mp4',
    params.onProgress,
    params.signal
  );

  params.onProgress?.(`Part ${params.partNumber} sliced!`, 100);

  return {
    mediaFile,
    sizeBytes: data.sizeBytes || mediaFile.size,
    actualDurationSec: data.actualDurationSec || params.durationSec,
  };
}


