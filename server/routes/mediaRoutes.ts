import crypto from 'crypto';
import express, { Router, Request, Response } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  generateStandaloneCompanionScriptMjs,
  mapYtDlpWindowsCookieLockError,
  runNativeFfmpegHardsub,
  sanitizeBrowserCookieSource,
} from '../../companion-template.ts';
import {
  TEMP_MEDIA_ROOT,
  createTempJobDir,
  detectNativeFfmpegCapabilities,
  ensurePadaukFontDir,
  ensureYtDlpBinary,
  execFileAsync,
  formatFfmpegStderrError,
} from '../shared.ts';
import {
  NATIVE_UPLOAD_CHUNK_BYTES,
  clearNativeAudioJobTracker,
  createNativeUploadSession,
  extractNativeVisionKeyframes,
  findNativeUploadSource,
  markNativeAudioChunkDownloaded,
  resolveNativeTempSubdir,
  runNativeAudioExtractionJob,
  safeRemoveNativeTempDir,
  writeNativeUploadChunkPart,
} from '../services/nativeMediaHelper.ts';
import {
  buildChannelBrandingAssScript,
  computeChannelBrandingMetrics,
  resolveChannelBranding,
} from '../../src/utils/channelBranding.ts';

function isYouTubeUrl(rawUrl: string): boolean {
  return /(?:youtube\.com|youtu\.be|youtube-nocookie\.com)/i.test(rawUrl);
}

/**
 * Validates user-supplied remote media URLs: allows ONLY public http(s) URLs and blocks
 * loopback, RFC1918 private networks, link-local metadata endpoints, and internal hostnames.
 */
function validateSafeRemoteMediaUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return null;
    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === 'metadata.google.internal' ||
      host === 'metadata' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd')
    ) {
      return null;
    }
    const m172 = host.match(/^172\.(\d{1,3})\./);
    if (m172) {
      const oct2 = Number(m172[1]);
      if (oct2 >= 16 && oct2 <= 31) return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function formatYtDlpSectionTime(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(
    secs
  ).padStart(2, '0')}`;
}

function extractYouTubeVideoId(rawUrl: string): string | null {
  const match = rawUrl
    .trim()
    .match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([0-9A-Za-z_-]{11})/);
  return match ? match[1] : null;
}

async function fetchYouTubeOEmbedMeta(rawUrl: string): Promise<{
  videoId: string;
  title: string;
  authorName: string;
  thumbnail: string;
} | null> {
  const videoId = extractYouTubeVideoId(rawUrl);
  const canonicalUrl = videoId
    ? `https://www.youtube.com/watch?v=${videoId}`
    : rawUrl.trim();
  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(
      canonicalUrl
    )}&format=json`;
    const resp = await fetch(oembedUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
    });
    if (!resp.ok) return null;
    const data = await readPlatformJson<{
      title?: string;
      author_name?: string;
      thumbnail_url?: string;
    }>(resp, 'youtube-oembed');
    return {
      videoId: videoId || '',
      title: data.title || (videoId ? `YouTube_${videoId}` : 'YouTube Video'),
      authorName: data.author_name || '',
      thumbnail:
        data.thumbnail_url ||
        (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : ''),
    };
  } catch {
    if (videoId) {
      return {
        videoId,
        title: `YouTube_${videoId}`,
        authorName: '',
        thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      };
    }
    return null;
  }
}

function getYtDlpJsArgs(): string[] {
  return [
    '--js-runtimes',
    `node:${process.execPath}`,
    '--remote-components',
    'ejs:github',
  ];
}

/**
 * Builds a temporary Netscape HTTP Cookie file from user-supplied `cookies.txt` content,
 * raw `Cookie: key=value; ...` header string, and/or Bilibili `SESSDATA` token.
 * When `targetUrl` is a YouTube link, skips writing Bilibili-only SESSDATA/bilibili.com cookies
 * so unrelated cookies never interfere with YouTube format negotiation.
 */
function writeNetscapeCookiesFile(
  jobDir: string,
  cookiesText?: string,
  bilibiliSessdata?: string,
  targetUrl?: string
): string | null {
  const rawCookies = (cookiesText || '').trim();
  const rawSessdata = (bilibiliSessdata || '').trim();
  const targetIsYouTube = targetUrl ? isYouTubeUrl(targetUrl) : false;

  if (!rawCookies && (!rawSessdata || targetIsYouTube)) return null;

  const lines: string[] = ['# Netscape HTTP Cookie File', '# Generated by AI Subtitle Pro'];

  if (rawCookies) {
    const inputLines = rawCookies.split(/\r?\n/);
    const looksLikeNetscape = inputLines.some(
      (l) => l.includes('\t') && l.trim().split('\t').length >= 6
    );

    if (looksLikeNetscape) {
      for (const line of inputLines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        if (targetIsYouTube) {
          const domain = trimmed.split('\t')[0].toLowerCase();
          if (domain.includes('bilibili') || domain.includes('bilivideo')) {
            continue;
          }
        }
        lines.push(trimmed);
      }
    } else {
      // Convert raw "key=value; key2=value2" header format into Netscape lines
      const pairs = rawCookies
        .replace(/^Cookie:\s*/i, '')
        .split(';')
        .map((p) => p.trim())
        .filter(Boolean);

      for (const pair of pairs) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx <= 0) continue;
        const name = pair.slice(0, eqIdx).trim();
        const val = pair.slice(eqIdx + 1).trim();
        if (!name || !val) continue;
        if (!targetIsYouTube) {
          lines.push(`.bilibili.com\tTRUE\t/\tTRUE\t2147483647\t${name}\t${val}`);
        }
        if (targetIsYouTube || !rawSessdata) {
          lines.push(`.youtube.com\tTRUE\t/\tTRUE\t2147483647\t${name}\t${val}`);
        }
      }
    }
  }

  if (rawSessdata && !targetIsYouTube) {
    const cleanSess = rawSessdata.replace(/^SESSDATA=/i, '').split(';')[0].trim();
    if (cleanSess) {
      lines.push(`.bilibili.com\tTRUE\t/\tTRUE\t2147483647\tSESSDATA\t${cleanSess}`);
    }
  }

  if (lines.length <= 2) return null;

  const cookieFilePath = path.join(jobDir, 'cookies.txt');
  fs.writeFileSync(cookieFilePath, lines.join('\n') + '\n', 'utf-8');
  return cookieFilePath;
}

function formatSecToSrtTime(sec: number): string {
  const safe = Math.max(0, sec);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.round((safe - Math.floor(safe)) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(
    secs
  ).padStart(2, '0')},${String(Math.min(999, ms)).padStart(3, '0')}`;
}

function parseVttTimestampToSec(ts: string): number {
  const clean = ts.trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 3) {
    return (
      parseInt(parts[0], 10) * 3600 +
      parseInt(parts[1], 10) * 60 +
      parseFloat(parts[2])
    );
  }
  if (parts.length === 2) {
    return parseInt(parts[0], 10) * 60 + parseFloat(parts[1]);
  }
  return parseFloat(clean) || 0;
}

/**
 * Converts any downloaded subtitle format (.srt, .vtt, Bilibili .bcc/.json, YouTube .json3)
 * into clean, deduplicated standard `.srt` content.
 */
function normalizeSubtitleToSrt(rawContent: string, fileName: string): string {
  const trimmed = rawContent.trim();
  if (!trimmed) return '';

  const lower = fileName.toLowerCase();

  // 1. Handle Bilibili BCC / JSON or YouTube JSON3 format
  if (lower.endsWith('.bcc') || lower.endsWith('.json') || lower.endsWith('.json3') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        body?: Array<{ from?: number; to?: number; content?: string }>;
        events?: Array<{
          tStartMs?: number;
          dDurationMs?: number;
          segs?: Array<{ utf8?: string }>;
        }>;
      };

      // Bilibili .bcc format: { body: [{ from: 1.2, to: 3.4, content: "..." }] }
      if (Array.isArray(parsed.body) && parsed.body.length > 0) {
        const blocks: string[] = [];
        let idx = 1;
        for (const item of parsed.body) {
          const text = (item.content || '').trim();
          if (!text) continue;
          const start = typeof item.from === 'number' ? item.from : 0;
          const end = typeof item.to === 'number' ? item.to : start + 2;
          blocks.push(
            `${idx}\n${formatSecToSrtTime(start)} --> ${formatSecToSrtTime(end)}\n${text}`
          );
          idx++;
        }
        return blocks.join('\n\n');
      }

      // YouTube .json3 format: { events: [{ tStartMs, dDurationMs, segs: [{ utf8 }] }] }
      if (Array.isArray(parsed.events) && parsed.events.length > 0) {
        const blocks: string[] = [];
        let idx = 1;
        for (const ev of parsed.events) {
          if (!Array.isArray(ev.segs)) continue;
          const text = ev.segs
            .map((s) => s.utf8 || '')
            .join('')
            .replace(/\n+/g, ' ')
            .trim();
          if (!text) continue;
          const start = (ev.tStartMs || 0) / 1000;
          const dur = Math.min(8, Math.max(0.8, (ev.dDurationMs || 2500) / 1000));
          blocks.push(
            `${idx}\n${formatSecToSrtTime(start)} --> ${formatSecToSrtTime(start + dur)}\n${text}`
          );
          idx++;
        }
        return blocks.join('\n\n');
      }
    } catch {
      // fall through to VTT/SRT text parser
    }
  }

  // 2. If already valid SRT without WEBVTT header and without <c> tags, return cleaned
  if (!trimmed.startsWith('WEBVTT') && !lower.endsWith('.vtt') && !trimmed.includes('-->')) {
    return '';
  }

  // 3. Parse VTT or SRT cues, stripping <c> tags, speaker tags, and deduplicating YouTube rolling auto-captions
  const lines = trimmed.replace(/\r\n/g, '\n').split('\n');
  const cues: Array<{ start: number; end: number; text: string }> = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (line.includes('-->')) {
      const arrowParts = line.split('-->');
      const startStr = arrowParts[0].trim();
      const endStr = arrowParts[1].trim().split(/\s+/)[0];
      const start = parseVttTimestampToSec(startStr);
      const end = parseVttTimestampToSec(endStr);

      i++;
      const textLines: string[] = [];
      while (i < lines.length && lines[i].trim() !== '') {
        const cleanLine = lines[i]
          .replace(/<[^>]+>/g, '') // strip <00:00:01.200><c> VTT tags
          .replace(/&nbsp;/g, ' ')
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .trim();
        if (cleanLine && !/^\d+$/.test(cleanLine)) {
          textLines.push(cleanLine);
        }
        i++;
      }

      // Deduplicate identical consecutive lines inside a rolling VTT cue
      const uniqueTextLines: string[] = [];
      for (const tl of textLines) {
        if (uniqueTextLines[uniqueTextLines.length - 1] !== tl) {
          uniqueTextLines.push(tl);
        }
      }
      const joined = uniqueTextLines.join(' ').trim();
      if (joined && end > start + 0.05) {
        const prev = cues[cues.length - 1];
        if (prev && prev.text === joined && Math.abs(prev.end - start) < 0.5) {
          prev.end = Math.max(prev.end, end);
        } else {
          cues.push({ start, end, text: joined });
        }
      }
    } else {
      i++;
    }
  }

  if (cues.length === 0) return trimmed;

  return cues
    .map(
      (c, idx) =>
        `${idx + 1}\n${formatSecToSrtTime(c.start)} --> ${formatSecToSrtTime(c.end)}\n${c.text}`
    )
    .join('\n\n');
}

// ============================================================================
// Method 1 + Method 3 Combined: yt-dlp + Cookie Support + Auto CC / Video Fetcher
// Includes Native Bilibili Akamai CDN Bypass for HTTP Error 567 (mirrorcosov block)
// ============================================================================

const BILIBILI_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** Stable anonymous buvid3. Used only when the user supplied no cookies.txt and no SESSDATA. */
const BILIBILI_DEFAULT_BUVID3 = '8F3A1C2E-6B47-4D9A-9E15-2C7B0A4F6D81infoc';

const BILIBILI_412_USER_MESSAGE =
  'Bilibili anti-bot စစ်ဆေးမှု (HTTP 412) က အကောင့်မ၀င်ဘဲ ဝင်ရောက်မှုကို ပိတ်ထားပါသည်။ Link Tools တွင် Bilibili cookies.txt သို့မဟုတ် SESSDATA ကို ထည့်ပါ။';

function mapBilibiliHttp412Error(rawMsg: string): string | null {
  if (/HTTP Error 412|Precondition Failed/i.test(rawMsg)) {
    return BILIBILI_412_USER_MESSAGE;
  }
  return null;
}

function bilibiliYtDlpHeaderArgs(anonymousCookie: boolean): string[] {
  const args = [
    '--add-header',
    'Referer:https://www.bilibili.com/',
    '--add-header',
    `User-Agent:${BILIBILI_UA}`,
  ];
  if (anonymousCookie) {
    args.push('--add-header', `Cookie:buvid3=${BILIBILI_DEFAULT_BUVID3}`);
  }
  return args;
}

async function readPlatformJson<T>(resp: globalThis.Response, label: string): Promise<T> {
  const text = await resp.text();
  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  const trimmed = text.trimStart();
  const looksHtml =
    /^<!doctype/i.test(trimmed) ||
    /^<html/i.test(trimmed) ||
    (trimmed.startsWith('<') && !contentType.includes('json'));
  if (resp.status === 412) {
    throw new Error(`HTTP Error 412: Precondition Failed (${label})`);
  }
  if (resp.status === 403 || looksHtml) {
    throw new Error(
      `HTTP ${resp.status} at ${label} — remote platform returned HTML instead of JSON`
    );
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`HTTP ${resp.status} at ${label} — response was not JSON`);
  }
}

function isBilibiliUrl(rawUrl: string): boolean {
  return /(?:bilibili\.com\/video\/|b23\.tv\/)/i.test(rawUrl);
}

function buildBilibiliCookieHeader(cookiesText?: string, bilibiliSessdata?: string): string {
  const cookieMap = new Map<string, string>();
  const rawCookies = (cookiesText || '').trim();
  const rawSess = (bilibiliSessdata || '').trim();

  if (rawCookies) {
    const lines = rawCookies.split(/\r?\n/);
    const isNetscape = lines.some((l) => l.includes('\t') && l.trim().split('\t').length >= 6);
    if (isNetscape) {
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const parts = trimmed.split('\t');
        if (parts.length >= 7) {
          const domain = parts[0].toLowerCase();
          if (domain.includes('bilibili') || !domain.includes('.')) {
            cookieMap.set(parts[5].trim(), parts[6].trim());
          }
        }
      }
    } else {
      const pairs = rawCookies
        .replace(/^Cookie:\s*/i, '')
        .split(';')
        .map((p) => p.trim())
        .filter(Boolean);
      for (const pair of pairs) {
        const eq = pair.indexOf('=');
        if (eq > 0) {
          cookieMap.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
        }
      }
    }
  }

  if (rawSess) {
    const cleanSess = rawSess.replace(/^SESSDATA=/i, '').split(';')[0].trim();
    if (cleanSess) {
      cookieMap.set('SESSDATA', cleanSess);
    }
  }

  if (!rawCookies && !rawSess) {
    cookieMap.set('buvid3', BILIBILI_DEFAULT_BUVID3);
  }

  return Array.from(cookieMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

interface BilibiliSubtitleItem {
  lan?: string;
  lan_doc?: string;
  subtitle_url?: string;
  ai_type?: number;
}

interface BilibiliResolvedMeta {
  bvid: string;
  aid: number;
  cid: number;
  title: string;
  safeTitle: string;
  duration: number;
  thumbnail: string;
  description: string;
  subtitles: BilibiliSubtitleItem[];
}

function buildOriginalSourceFields(params: {
  title?: string;
  description?: string;
  thumbnail?: string;
}): {
  originalTitle: string;
  originalDescription: string;
  originalThumbnailUrl: string;
} {
  const originalTitle = String(params.title ?? '').trim() || 'Remote Video';
  const originalDescription = String(params.description ?? '').trim();
  const originalThumbnailUrl = String(params.thumbnail ?? '').trim();
  return { originalTitle, originalDescription, originalThumbnailUrl };
}

function resolveThumbnailProxyReferer(
  imageUrl: string,
  sourceUrl?: string
): string | undefined {
  const host = (() => {
    try {
      return new URL(imageUrl).hostname.toLowerCase();
    } catch {
      return '';
    }
  })();
  if (/bilibili\.com|hdslb\.com/i.test(host)) {
    return 'https://www.bilibili.com/';
  }
  const safeSource = sourceUrl ? validateSafeRemoteMediaUrl(sourceUrl) : null;
  if (safeSource) {
    try {
      return new URL(safeSource).origin;
    } catch {
      // ignore
    }
  }
  return undefined;
}

const THUMBNAIL_PROXY_MAX_BYTES = 8 * 1024 * 1024;

async function resolveBilibiliMetadata(
  inputUrl: string,
  cookieHeader: string
): Promise<BilibiliResolvedMeta> {
  let workingUrl = inputUrl.trim();
  const headers: Record<string, string> = {
    'User-Agent': BILIBILI_UA,
    Referer: 'https://www.bilibili.com/',
  };
  if (cookieHeader) {
    headers.Cookie = cookieHeader;
  }

  // Resolve b23.tv short URLs if needed
  if (/b23\.tv\//i.test(workingUrl)) {
    const resp = await fetch(workingUrl, { method: 'GET', redirect: 'follow', headers });
    workingUrl = resp.url || workingUrl;
  }

  const bvMatch = workingUrl.match(/(BV[0-9A-Za-z]{10})/i);
  const avMatch = workingUrl.match(/av(\d+)/i);
  const pageMatch = workingUrl.match(/[?&]p=(\d+)/i);
  const pageNum = pageMatch ? Math.max(1, parseInt(pageMatch[1], 10)) : 1;

  let queryParam = '';
  if (bvMatch) {
    queryParam = `bvid=${encodeURIComponent(bvMatch[1])}`;
  } else if (avMatch) {
    queryParam = `aid=${encodeURIComponent(avMatch[1])}`;
  } else {
    throw new Error('Could not find BVID (BV...) or AID (av...) in Bilibili URL.');
  }

  const viewResp = await fetch(`https://api.bilibili.com/x/web-interface/view?${queryParam}`, {
    headers,
  });
  const viewJson = await readPlatformJson<{
    code?: number;
    message?: string;
    data?: {
      bvid?: string;
      aid?: number;
      cid?: number;
      title?: string;
      desc?: string;
      duration?: number;
      pic?: string;
      pages?: Array<{ page?: number; cid?: number; part?: string; duration?: number }>;
      subtitle?: { list?: BilibiliSubtitleItem[] };
    };
  }>(viewResp, 'bilibili-view');

  if (viewJson.code !== 0 || !viewJson.data) {
    throw new Error(`Bilibili API error: ${viewJson.message || 'Video not found'}`);
  }

  const vData = viewJson.data;
  const bvid = vData.bvid || (bvMatch ? bvMatch[1] : '');
  const aid = vData.aid || 0;
  let cid = vData.cid || 0;
  let duration = vData.duration || 0;

  if (Array.isArray(vData.pages) && vData.pages.length > 0) {
    const selectedPage =
      vData.pages.find((p) => p.page === pageNum) || vData.pages[0];
    if (selectedPage?.cid) cid = selectedPage.cid;
    if (selectedPage?.duration) duration = selectedPage.duration;
  }

  const rawTitle = vData.title || bvid || 'bilibili_video';
  const safeTitle = rawTitle
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 80);

  // Merge subtitles from view API and player/wbi/v2 API
  const subMap = new Map<string, BilibiliSubtitleItem>();
  for (const s of vData.subtitle?.list || []) {
    if (s.lan && s.subtitle_url) subMap.set(s.lan, s);
  }

  try {
    const playerResp = await fetch(
      `https://api.bilibili.com/x/player/wbi/v2?bvid=${encodeURIComponent(bvid)}&cid=${cid}`,
      { headers }
    );
    const playerJson = await readPlatformJson<{
      data?: { subtitle?: { subtitles?: BilibiliSubtitleItem[] } };
    }>(playerResp, 'bilibili-player');
    for (const s of playerJson.data?.subtitle?.subtitles || []) {
      if (s.lan && s.subtitle_url) subMap.set(s.lan, s);
    }
  } catch {
    // ignore player subtitle lookup failure
  }

  return {
    bvid,
    aid,
    cid,
    title: rawTitle,
    safeTitle,
    duration,
    thumbnail: vData.pic || '',
    description: String(vData.desc ?? '').trim(),
    subtitles: Array.from(subMap.values()),
  };
}

/**
 * Orders Bilibili stream URLs so Akamai Global CDN (`upos-hz-mirrorakam.akamaized.net`)
 * or healthy mirrors come first, avoiding Tencent Cloud Overseas (`mirrorcosov`) which
 * rejects cloud server IPs with `HTTP Error 567: Unknown Status`.
 */
function getOrderedBilibiliStreamUrls(track: {
  baseUrl?: string;
  base_url?: string;
  backupUrl?: string[];
  backup_url?: string[];
}): string[] {
  const rawList: string[] = [];
  if (track.baseUrl) rawList.push(track.baseUrl);
  if (track.base_url) rawList.push(track.base_url);
  if (Array.isArray(track.backupUrl)) rawList.push(...track.backupUrl);
  if (Array.isArray(track.backup_url)) rawList.push(...track.backup_url);

  const unique = Array.from(new Set(rawList.filter(Boolean)));
  const healthy = unique.filter((u) => !/mirrorcosov/i.test(u));
  const cosov = unique.filter((u) => /mirrorcosov/i.test(u));

  // Also synthesize an Akamai mirror fallback if only mirrorcosov was returned
  const rewrittenAkamai: string[] = [];
  if (healthy.length === 0 && cosov.length > 0) {
    rewrittenAkamai.push(
      cosov[0].replace(
        /https?:\/\/[^/]+\.bilivideo\.com\//i,
        'https://upos-hz-mirrorakam.akamaized.net/'
      )
    );
  }

  return [...healthy, ...rewrittenAkamai, ...cosov];
}

async function downloadBilibiliStreamWithFallback(
  candidateUrls: string[],
  destPath: string,
  cookieHeader: string
): Promise<void> {
  let lastError: Error | null = null;

  for (const streamUrl of candidateUrls) {
    try {
      const curlArgs = [
        '-L',
        '--fail',
        '-sS',
        '--retry',
        '2',
        '--retry-delay',
        '1',
        '--connect-timeout',
        '15',
        '-H',
        'Referer: https://www.bilibili.com/',
        '-H',
        'Origin: https://www.bilibili.com',
        '-A',
        BILIBILI_UA,
        ...(cookieHeader ? ['-H', `Cookie: ${cookieHeader}`] : []),
        streamUrl,
        '-o',
        destPath,
      ];
      await execFileAsync('curl', curlArgs, { timeout: 300000 });
      if (fs.existsSync(destPath) && fs.statSync(destPath).size > 1024) {
        return;
      }
    } catch (err: unknown) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw (
    lastError ||
    new Error('Failed to download Bilibili stream from all available CDN mirrors.')
  );
}

const FFMPEG_HTTP_RECONNECT_ARGS = [
  '-reconnect',
  '1',
  '-reconnect_streamed',
  '1',
  '-reconnect_at_eof',
  '1',
  '-reconnect_delay_max',
  '5',
  '-rw_timeout',
  '15000000',
] as const;

type BilibiliPlayurlData = {
  dash?: {
    video?: Array<{
      height?: number;
      codecs?: string;
      bandwidth?: number;
      baseUrl?: string;
      base_url?: string;
      backupUrl?: string[];
      backup_url?: string[];
    }>;
    audio?: Array<{
      bandwidth?: number;
      baseUrl?: string;
      base_url?: string;
      backupUrl?: string[];
      backup_url?: string[];
    }>;
  };
  durl?: Array<{ url?: string; backup_url?: string[]; length?: number; size?: number }>;
};

async function probeMediaDurationSec(filePath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 }
    );
    const val = parseFloat(String(stdout || '').trim());
    return Number.isFinite(val) && val > 0 ? val : 0;
  } catch {
    return 0;
  }
}

async function fetchBilibiliPlayurlData(
  bvid: string,
  cid: number,
  desiredQn: number,
  cookieHeader: string
): Promise<BilibiliPlayurlData> {
  const playHeaders: Record<string, string> = {
    'User-Agent': BILIBILI_UA,
    Referer: 'https://www.bilibili.com/',
    ...(cookieHeader ? { Cookie: cookieHeader } : {}),
  };
  const playResp = await fetch(
    `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(
      bvid
    )}&cid=${cid}&qn=${desiredQn}&fnval=16&fourk=1`,
    { headers: playHeaders }
  );
  const playJson = await readPlatformJson<{
    code?: number;
    message?: string;
    data?: BilibiliPlayurlData;
  }>(playResp, 'bilibili-playurl-section');

  if (playJson.code !== 0 || !playJson.data) {
    throw new Error(
      `Bilibili PlayURL error: ${playJson.message || 'Unable to resolve video streams'}`
    );
  }
  return playJson.data;
}

const bilibiliCacheDownloadsInFlight = new Map<
  string,
  Promise<
    | { kind: 'dash'; videoPath: string; audioPath: string }
    | { kind: 'durl'; durlPath: string }
    | { kind: 'truncated_durl'; totalDurlSec: number }
    | { kind: 'none' }
  >
>();

async function downloadBilibiliStreamAtomic(
  urls: string[],
  destPath: string,
  cookieHeader: string
): Promise<void> {
  const tmpPath = `${destPath}.${process.pid}.${Date.now()}.part`;
  try {
    await downloadBilibiliStreamWithFallback(urls, tmpPath, cookieHeader);
    fs.renameSync(tmpPath, destPath);
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

async function ensureCachedBilibiliSectionSource(params: {
  bvid: string;
  cid: number;
  preferredResolution: '480p' | '720p' | '1080p';
  cookieHeader: string;
  endSec: number;
}): Promise<{
  playData: BilibiliPlayurlData;
  source:
    | { kind: 'dash'; videoPath: string; audioPath: string }
    | { kind: 'durl'; durlPath: string }
    | { kind: 'truncated_durl'; totalDurlSec: number }
    | { kind: 'none' };
}> {
  const { bvid, cid, preferredResolution, cookieHeader, endSec } = params;
  const desiredQn =
    preferredResolution === '1080p' ? 80 : preferredResolution === '480p' ? 32 : 64;
  const maxH =
    preferredResolution === '1080p' ? 1080 : preferredResolution === '480p' ? 480 : 720;

  let playData = await fetchBilibiliPlayurlData(bvid, cid, desiredQn, cookieHeader);

  const pickDashUrls = (data: BilibiliPlayurlData) => {
    const dash = data.dash;
    if (!dash?.video?.length || !dash?.audio?.length) return null;
    const avcVideos = dash.video.filter(
      (v) => (v.height || 0) <= maxH && /avc1/i.test(v.codecs || '')
    );
    const cappedVideos = dash.video.filter((v) => (v.height || 0) <= maxH);
    const pool =
      avcVideos.length > 0
        ? avcVideos
        : cappedVideos.length > 0
        ? cappedVideos
        : dash.video;
    const chosenVideo = [...pool].sort(
      (a, b) => (b.height || 0) - (a.height || 0) || (b.bandwidth || 0) - (a.bandwidth || 0)
    )[0];
    const chosenAudio = [...dash.audio].sort(
      (a, b) => (a.bandwidth || 0) - (b.bandwidth || 0)
    )[Math.min(1, dash.audio.length - 1)];
    return {
      vUrls: getOrderedBilibiliStreamUrls(chosenVideo),
      aUrls: getOrderedBilibiliStreamUrls(chosenAudio),
    };
  };

  // Guardrail #1: If playurl returned truncated durl (e.g., anonymous 575s cap on a 41m video),
  // skip downloading it immediately and hand off straight to yt-dlp --download-sections.
  if (!playData.dash?.video?.length && playData.durl?.length) {
    const firstDurlSec = (Number(playData.durl[0]?.length) || 0) / 1000;
    if (firstDurlSec > 0 && firstDurlSec < endSec - 5) {
      return {
        playData,
        source: { kind: 'truncated_durl', totalDurlSec: firstDurlSec },
      };
    }
  }

  const cacheHash = crypto
    .createHash('sha1')
    .update(`${bvid}|${cid}|${preferredResolution}|${cookieHeader ? 'auth' : 'anon'}`)
    .digest('hex')
    .slice(0, 16);
  const cacheDir = path.join(TEMP_MEDIA_ROOT, `bili_cache_${cacheHash}`);
  fs.mkdirSync(cacheDir, { recursive: true });

  const existingTask = bilibiliCacheDownloadsInFlight.get(cacheHash);
  if (existingTask) {
    return { playData, source: await existingTask };
  }

  const task = (async (): Promise<
    | { kind: 'dash'; videoPath: string; audioPath: string }
    | { kind: 'durl'; durlPath: string }
    | { kind: 'truncated_durl'; totalDurlSec: number }
    | { kind: 'none' }
  > => {
    const videoPath = path.join(cacheDir, 'video.m4s');
    const audioPath = path.join(cacheDir, 'audio.m4s');
    const durlPath = path.join(cacheDir, 'durl.mp4');

    const touch = (p: string) => {
      try {
        const now = new Date();
        fs.utimesSync(p, now, now);
      } catch {
        // ignore
      }
    };

    const dashPicked = pickDashUrls(playData);
    if (dashPicked) {
      if (
        fs.existsSync(videoPath) &&
        fs.statSync(videoPath).size > 1024 &&
        fs.existsSync(audioPath) &&
        fs.statSync(audioPath).size > 1024
      ) {
        touch(videoPath);
        touch(audioPath);
        touch(cacheDir);
        return { kind: 'dash', videoPath, audioPath };
      }

      try {
        await Promise.all([
          downloadBilibiliStreamAtomic(dashPicked.vUrls, videoPath, cookieHeader),
          downloadBilibiliStreamAtomic(dashPicked.aUrls, audioPath, cookieHeader),
        ]);
      } catch {
        // Auto-refresh expired CDN URLs once and retry curl download
        playData = await fetchBilibiliPlayurlData(bvid, cid, desiredQn, cookieHeader);
        const refreshed = pickDashUrls(playData);
        if (!refreshed) return { kind: 'none' };
        await Promise.all([
          downloadBilibiliStreamAtomic(refreshed.vUrls, videoPath, cookieHeader),
          downloadBilibiliStreamAtomic(refreshed.aUrls, audioPath, cookieHeader),
        ]);
      }
      touch(cacheDir);
      return { kind: 'dash', videoPath, audioPath };
    }

    const firstDurl = playData.durl?.[0];
    if (firstDurl?.url) {
      if (fs.existsSync(durlPath) && fs.statSync(durlPath).size > 1024) {
        touch(durlPath);
        touch(cacheDir);
        return { kind: 'durl', durlPath };
      }
      const durlMirrors = [firstDurl.url, ...(firstDurl.backup_url || [])].filter(Boolean);
      try {
        await downloadBilibiliStreamAtomic(durlMirrors, durlPath, cookieHeader);
      } catch {
        playData = await fetchBilibiliPlayurlData(bvid, cid, desiredQn, cookieHeader);
        const refDurl = playData.durl?.[0];
        if (!refDurl?.url) return { kind: 'none' };
        await downloadBilibiliStreamAtomic(
          [refDurl.url, ...(refDurl.backup_url || [])].filter(Boolean),
          durlPath,
          cookieHeader
        );
      }
      touch(cacheDir);
      return { kind: 'durl', durlPath };
    }

    return { kind: 'none' };
  })();

  bilibiliCacheDownloadsInFlight.set(cacheHash, task);
  try {
    const source = await task;
    return { playData, source };
  } finally {
    bilibiliCacheDownloadsInFlight.delete(cacheHash);
  }
}

export function createMediaRouter(port: number): Router {
  const router = Router();

  const buildCapabilitiesPayload = async () => {
    const [ytDlpPath, ffmpegCaps] = await Promise.all([
      ensureYtDlpBinary().catch(() => ''),
      detectNativeFfmpegCapabilities(),
    ]);
    return {
      status: 'ok',
      ok: true,
      mode: 'server',
      port,
      platform: os.platform(),
      hasYtDlp: Boolean(ytDlpPath),
      hasNativeFfmpeg: ffmpegCaps.hasNativeFfmpeg,
      ffmpegVersion: ffmpegCaps.ffmpegVersion,
      hardwareEncoder: ffmpegCaps.hardwareEncoder,
      supportsCookiesFromBrowser: true,
      maxUploadChunkBytes: NATIVE_UPLOAD_CHUNK_BYTES,
    };
  };

  router.get('/api/system/capabilities', async (_req: Request, res: Response) => {
    try {
      res.json(await buildCapabilitiesPayload());
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/api/media/capabilities', async (_req: Request, res: Response) => {
    try {
      res.json(await buildCapabilitiesPayload());
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/api/companion/download-script', (_req: Request, res: Response) => {
    const scriptContent = generateStandaloneCompanionScriptMjs();
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="mm-subtitle-companion.mjs"'
    );
    res.send(scriptContent);
  });

  router.get('/api/media/thumbnail-proxy', async (req: Request, res: Response) => {
    const rawImageUrl = String(req.query.url ?? '').trim();
    const rawSourceUrl = String(req.query.sourceUrl ?? '').trim();
    const wantDownload = String(req.query.download ?? '') === '1';

    const safeImageUrl = validateSafeRemoteMediaUrl(rawImageUrl);
    if (!safeImageUrl) {
      res.status(400).json({ error: 'Invalid or blocked thumbnail URL.' });
      return;
    }

    const isBilibiliCdnHost = (imageUrl: string): boolean => {
      try {
        const host = new URL(imageUrl).hostname.toLowerCase();
        return (
          host === 'bilibili.com' ||
          host.endsWith('.bilibili.com') ||
          host === 'hdslb.com' ||
          host.endsWith('.hdslb.com')
        );
      } catch {
        return false;
      }
    };

    try {
      const headers: Record<string, string> = {
        'User-Agent': BILIBILI_UA,
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      };
      const referer = resolveThumbnailProxyReferer(safeImageUrl, rawSourceUrl);
      if (referer) {
        headers.Referer = referer;
      }
      if (isBilibiliCdnHost(safeImageUrl)) {
        headers.Referer = 'https://www.bilibili.com/';
        headers['User-Agent'] = BILIBILI_UA;
      }

      const originalHttp =
        safeImageUrl.startsWith('http://') && isBilibiliCdnHost(safeImageUrl)
          ? safeImageUrl
          : null;
      let fetchUrl = originalHttp ? safeImageUrl.replace(/^http:/i, 'https:') : safeImageUrl;

      const pullThumbnail = (url: string) =>
        fetch(url, {
          headers,
          redirect: 'follow',
          signal: AbortSignal.timeout(10_000),
        });

      let upstream: globalThis.Response;
      try {
        upstream = await pullThumbnail(fetchUrl);
        if (!upstream.ok && originalHttp && fetchUrl !== originalHttp) {
          console.error(
            `[thumbnail-proxy] HTTPS upstream HTTP ${upstream.status} ${fetchUrl} — retrying original http URL`
          );
          fetchUrl = originalHttp;
          upstream = await pullThumbnail(fetchUrl);
        }
      } catch (httpsErr: unknown) {
        if (!originalHttp || fetchUrl === originalHttp) {
          throw httpsErr;
        }
        const httpsMsg = httpsErr instanceof Error ? httpsErr.message : String(httpsErr);
        console.error(
          `[thumbnail-proxy] HTTPS fetch failed for ${fetchUrl}: ${httpsMsg} — retrying original http URL`
        );
        fetchUrl = originalHttp;
        upstream = await pullThumbnail(fetchUrl);
      }

      if (!upstream.ok) {
        console.error(
          `[thumbnail-proxy] upstream HTTP ${upstream.status} url=${fetchUrl}`
        );
        res.status(502).json({
          error: `Thumbnail fetch failed (HTTP ${upstream.status}).`,
          upstreamStatus: upstream.status,
        });
        return;
      }

      const contentType = (upstream.headers.get('content-type') || 'image/jpeg')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (!contentType.startsWith('image/')) {
        res.status(400).json({ error: 'Remote URL did not return an image.' });
        return;
      }

      const buf = Buffer.from(await upstream.arrayBuffer());
      if (buf.length === 0 || buf.length > THUMBNAIL_PROXY_MAX_BYTES) {
        res.status(400).json({ error: 'Thumbnail image is empty or too large.' });
        return;
      }

      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (wantDownload) {
        const ext = contentType.includes('png')
          ? 'png'
          : contentType.includes('webp')
          ? 'webp'
          : 'jpg';
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="original_cover.${ext}"`
        );
      }
      res.send(buf);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Thumbnail proxy failed.';
      console.error(`[thumbnail-proxy] ${message}`);
      res.status(500).json({
        error: message,
      });
    }
  });

  router.post('/api/media/inspect-url', async (req: Request, res: Response) => {
    const { jobDir } = createTempJobDir('inspect');
    const { url, cookiesText, bilibiliSessdata, cookiesFromBrowser } = req.body as {
      url?: string;
      cookiesText?: string;
      bilibiliSessdata?: string;
      cookiesFromBrowser?: string;
    };

    const safeUrl = validateSafeRemoteMediaUrl(url || '');
    if (!safeUrl) {
      try {
        fs.rmSync(jobDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
      res.status(400).json({
        error: 'Please enter a valid public HTTP/HTTPS media URL.',
      });
      return;
    }

    try {
      // Check if direct .mp4/.webm/.mp3/.srt link
      if (/\.(mp4|mov|webm|mkv|mp3|wav|m4a|srt)(\?.*)?$/i.test(safeUrl)) {
        const cleanName = decodeURIComponent(
          safeUrl.split('?')[0].split('/').pop() || 'remote_media.mp4'
        );
        res.json({
          title: cleanName,
          duration: 0,
          extractor: 'direct',
          isDirectMedia: true,
          availableSubtitles: [],
          ...buildOriginalSourceFields({ title: cleanName }),
        });
        return;
      }

      // Fast-path for Bilibili URLs via official Bilibili API
      if (isBilibiliUrl(safeUrl)) {
        try {
          const cookieHeader = buildBilibiliCookieHeader(cookiesText, bilibiliSessdata);
          const biliMeta = await resolveBilibiliMetadata(safeUrl, cookieHeader);
          const availableSubtitles = biliMeta.subtitles.map((s) => ({
            lang: s.lan || 'zh',
            label: `${s.lan_doc || s.lan || 'Subtitle'} (${
              s.ai_type || String(s.lan || '').startsWith('ai-') ? 'AI/Auto CC' : 'Manual CC'
            })`,
            isAuto: Boolean(s.ai_type || String(s.lan || '').startsWith('ai-')),
          }));

          res.json({
            title: biliMeta.title,
            duration: biliMeta.duration,
            thumbnail: biliMeta.thumbnail,
            extractor: 'BiliBili (Akamai CDN Ready)',
            isDirectMedia: false,
            availableSubtitles,
            ...buildOriginalSourceFields({
              title: biliMeta.title,
              description: biliMeta.description,
              thumbnail: biliMeta.thumbnail,
            }),
          });
          return;
        } catch {
          // Fall back to yt-dlp inspection if direct API fails
        }
      }

      const cookieFile = writeNetscapeCookiesFile(jobDir, cookiesText, bilibiliSessdata, safeUrl);
      const validBrowserSource = sanitizeBrowserCookieSource(cookiesFromBrowser);

      // Instant ~150ms fast-path for YouTube URLs in Hybrid Device-IP Mode when neither cookies.txt nor --cookies-from-browser is provided
      if (isYouTubeUrl(safeUrl) && !cookieFile && !validBrowserSource) {
        const ytOembed = await fetchYouTubeOEmbedMeta(safeUrl);
        if (ytOembed) {
          res.json({
            title: ytOembed.title,
            duration: 0,
            thumbnail: ytOembed.thumbnail,
            extractor: 'YouTube (Hybrid Device-IP Mode)',
            isDirectMedia: false,
            availableSubtitles: [],
            youtubeVideoId: ytOembed.videoId || undefined,
            requiresHybridDeviceIp: true,
            ...buildOriginalSourceFields({
              title: ytOembed.title,
              thumbnail: ytOembed.thumbnail,
            }),
          });
          return;
        }
      }

      const ytDlp = await ensureYtDlpBinary();
      const jsArgs = getYtDlpJsArgs();
      const biliInspectHeaders = isBilibiliUrl(safeUrl)
        ? bilibiliYtDlpHeaderArgs(!cookieFile)
        : [];
      const biliInspectBrowserHeaders = isBilibiliUrl(safeUrl)
        ? bilibiliYtDlpHeaderArgs(false)
        : [];

      const baseInspectArgs = [
        '--dump-single-json',
        '--no-playlist',
        '--no-warnings',
        '--socket-timeout',
        '20',
        ...jsArgs,
        ...(isYouTubeUrl(safeUrl)
          ? ['--extractor-args', 'youtube:player_client=web_safari,mweb,tv,web']
          : []),
      ];

      let stdout = '';
      if (validBrowserSource) {
        try {
          const resBrowser = await execFileAsync(
            ytDlp,
            [
              ...baseInspectArgs,
              ...biliInspectBrowserHeaders,
              '--cookies-from-browser',
              validBrowserSource,
              safeUrl,
            ],
            { timeout: 45000, maxBuffer: 25 * 1024 * 1024 }
          );
          stdout = resBrowser.stdout;
        } catch {
          // Fallback to cookieFile or anonymous if local browser profile is unavailable
        }
      }

      if (!stdout) {
        const resFallback = await execFileAsync(
          ytDlp,
          [
            ...baseInspectArgs,
            ...biliInspectHeaders,
            ...(cookieFile ? ['--cookies', cookieFile] : []),
            safeUrl,
          ],
          { timeout: 45000, maxBuffer: 25 * 1024 * 1024 }
        );
        stdout = resFallback.stdout;
      }

      const info = JSON.parse(stdout) as {
        title?: string;
        description?: string;
        duration?: number;
        thumbnail?: string;
        thumbnails?: Array<{ url?: string }>;
        extractor_key?: string;
        extractor?: string;
        subtitles?: Record<string, Array<{ ext?: string; name?: string }>>;
        automatic_captions?: Record<string, Array<{ ext?: string; name?: string }>>;
      };

      const resolvedThumb =
        info.thumbnail ||
        (Array.isArray(info.thumbnails)
          ? info.thumbnails.find((t) => t.url)?.url || ''
          : '');

      const availableSubtitles: Array<{
        lang: string;
        label: string;
        isAuto: boolean;
      }> = [];

      if (info.subtitles && typeof info.subtitles === 'object') {
        for (const lang of Object.keys(info.subtitles)) {
          if (lang === 'danmaku') continue;
          availableSubtitles.push({
            lang,
            label: `${lang} (Manual CC)`,
            isAuto: false,
          });
        }
      }

      if (info.automatic_captions && typeof info.automatic_captions === 'object') {
        const preferredAuto = Object.keys(info.automatic_captions).filter((k) =>
          /^(zh|en|my|ai-zh|ai-en)/i.test(k)
        );
        for (const lang of preferredAuto.slice(0, 8)) {
          availableSubtitles.push({
            lang,
            label: `${lang} (AI/Auto CC)`,
            isAuto: true,
          });
        }
      }

      res.json({
        title: info.title || 'Remote Video',
        duration: info.duration || 0,
        thumbnail: resolvedThumb,
        extractor: info.extractor_key || info.extractor || 'yt-dlp',
        isDirectMedia: false,
        availableSubtitles,
        youtubeVideoId: extractYouTubeVideoId(safeUrl) || undefined,
        requiresHybridDeviceIp: false,
        ...buildOriginalSourceFields({
          title: info.title,
          description: info.description,
          thumbnail: resolvedThumb,
        }),
      });
    } catch (err: unknown) {
      if (isYouTubeUrl(safeUrl)) {
        const ytOembed = await fetchYouTubeOEmbedMeta(safeUrl);
        if (ytOembed) {
          res.json({
            title: ytOembed.title,
            duration: 0,
            thumbnail: ytOembed.thumbnail,
            extractor: 'YouTube (Hybrid Device-IP Mode)',
            isDirectMedia: false,
            availableSubtitles: [],
            youtubeVideoId: ytOembed.videoId || undefined,
            requiresHybridDeviceIp: true,
            ...buildOriginalSourceFields({
              title: ytOembed.title,
              thumbnail: ytOembed.thumbnail,
            }),
          });
          return;
        }
      }
      const rawMsg =
        err instanceof Error
          ? String((err as Error & { stderr?: string }).stderr || err.message)
          : String(err);
      const friendlyMsg =
        mapYtDlpWindowsCookieLockError(rawMsg) ??
        mapBilibiliHttp412Error(rawMsg) ??
        (/Sign in to confirm you.?re not a bot/i.test(rawMsg)
          ? 'Cloud Server IP ကို YouTube Bot-Check ကန့်သတ်ထားပါသည် — အောက်ပါ "⚡ မိမိစက်/ဖုန်း IP Hybrid စနစ်" ဖြင့် 1-Click ဆွဲချပြီး တိုက်ရိုက် ဘာသာပြန်နိုင်ပါသည်။'
          : rawMsg);
      res.status(500).json({
        error: `Failed to inspect URL: ${friendlyMsg}`,
      });
    } finally {
      try {
        fs.rmSync(jobDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  });

  router.post('/api/media/fetch-url', async (req: Request, res: Response) => {
    const { jobId, jobDir } = createTempJobDir('job');
    const {
      url,
      fetchMode = 'smart_auto',
      preferredResolution = '720p',
      cookiesText,
      bilibiliSessdata,
      cookiesFromBrowser,
    } = req.body as {
      url?: string;
      fetchMode?: 'smart_auto' | 'subtitles_only' | 'audio_only' | 'full_video';
      preferredResolution?: '1080p' | '720p' | '480p';
      cookiesText?: string;
      bilibiliSessdata?: string;
      cookiesFromBrowser?: string;
    };

    const safeUrl = validateSafeRemoteMediaUrl(url || '');
    if (!safeUrl) {
      try {
        fs.rmSync(jobDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      res.status(400).json({
        error: 'Please enter a valid public HTTP/HTTPS media URL.',
      });
      return;
    }

    try {
      // ======================================================================
      // Bilibili Native Akamai CDN Pipeline (Bypasses HTTP Error 567 completely)
      // ======================================================================
      if (isBilibiliUrl(safeUrl)) {
        const cookieHeader = buildBilibiliCookieHeader(cookiesText, bilibiliSessdata);
        const biliMeta = await resolveBilibiliMetadata(safeUrl, cookieHeader);

        let extractedSrtContent = '';
        let extractedSubLang = '';

        // 1. Check and fetch Bilibili Built-in CC / AI Subtitles if available
        if (
          (fetchMode === 'smart_auto' || fetchMode === 'subtitles_only') &&
          biliMeta.subtitles.length > 0
        ) {
          const sortedSubs = [...biliMeta.subtitles].sort((a, b) => {
            const score = (lan: string) => {
              if (/zh-Hans|zh-CN|ai-zh/i.test(lan)) return 10;
              if (/zh/i.test(lan)) return 8;
              if (/en/i.test(lan)) return 6;
              return 1;
            };
            return score(b.lan || '') - score(a.lan || '');
          });

          for (const subItem of sortedSubs) {
            if (!subItem.subtitle_url) continue;
            try {
              const subUrl = subItem.subtitle_url.startsWith('//')
                ? `https:${subItem.subtitle_url}`
                : subItem.subtitle_url;
              const subResp = await fetch(subUrl, {
                headers: {
                  'User-Agent': BILIBILI_UA,
                  Referer: 'https://www.bilibili.com/',
                },
              });
              const rawSubJson = await subResp.text();
              const srt = normalizeSubtitleToSrt(rawSubJson, 'sub.bcc');
              if (srt && srt.includes('-->')) {
                extractedSrtContent = srt;
                extractedSubLang = subItem.lan_doc || subItem.lan || 'zh-CC';
                break;
              }
            } catch {
              // try next subtitle track
            }
          }
        }

        if (fetchMode === 'subtitles_only' && extractedSrtContent) {
          fs.rmSync(jobDir, { recursive: true, force: true });
          res.json({
            title: biliMeta.safeTitle,
            duration: biliMeta.duration,
            extractor: 'BiliBili',
            hasSubtitles: true,
            srtContent: extractedSrtContent,
            subtitleLang: extractedSubLang,
            mediaDownloadUrl: null,
            mediaFileName: null,
            mediaMimeType: null,
          });
          return;
        }

        // 2. Request DASH streams from Bilibili PlayURL API & select Akamai backupUrl
        const desiredQn =
          preferredResolution === '1080p' ? 80 : preferredResolution === '480p' ? 32 : 64;
        const maxH =
          preferredResolution === '1080p' ? 1080 : preferredResolution === '480p' ? 480 : 720;

        const playHeaders: Record<string, string> = {
          'User-Agent': BILIBILI_UA,
          Referer: 'https://www.bilibili.com/',
        };
        if (cookieHeader) {
          playHeaders.Cookie = cookieHeader;
        }

        const playUrl = `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(
          biliMeta.bvid
        )}&cid=${biliMeta.cid}&qn=${desiredQn}&fnval=16&fourk=1`;

        const playResp = await fetch(playUrl, { headers: playHeaders });
        const playJson = await readPlatformJson<{
          code?: number;
          message?: string;
          data?: {
            dash?: {
              video?: Array<{
                id?: number;
                width?: number;
                height?: number;
                codecs?: string;
                bandwidth?: number;
                baseUrl?: string;
                base_url?: string;
                backupUrl?: string[];
                backup_url?: string[];
              }>;
              audio?: Array<{
                id?: number;
                bandwidth?: number;
                baseUrl?: string;
                base_url?: string;
                backupUrl?: string[];
                backup_url?: string[];
              }>;
            };
            durl?: Array<{
              url?: string;
              backup_url?: string[];
            }>;
          };
        }>(playResp, 'bilibili-playurl');

        if (playJson.code !== 0 || !playJson.data) {
          throw new Error(
            `Bilibili PlayURL error: ${playJson.message || 'Unable to fetch video streams'}`
          );
        }

        const dash = playJson.data.dash;
        const wantAudioOnly =
          fetchMode === 'audio_only' || (fetchMode === 'subtitles_only' && !extractedSrtContent);

        if (wantAudioOnly && dash?.audio && dash.audio.length > 0) {
          // Sort audio tracks: medium bitrate (64K-132K) is super fast to download & clear for Whisper/Gemini
          const sortedAudio = [...dash.audio].sort(
            (a, b) => (a.bandwidth || 0) - (b.bandwidth || 0)
          );
          const chosenAudio = sortedAudio[Math.min(1, sortedAudio.length - 1)];
          const audioUrls = getOrderedBilibiliStreamUrls(chosenAudio);

          const rawAudioM4s = path.join(jobDir, 'bili_audio.m4s');
          const finalMp3 = path.join(jobDir, 'media_audio.mp3');

          await downloadBilibiliStreamWithFallback(audioUrls, rawAudioM4s, cookieHeader);
          await execFileAsync(
            'ffmpeg',
            ['-hide_banner', '-y', '-i', rawAudioM4s, '-vn', '-acodec', 'libmp3lame', '-b:a', '64k', finalMp3],
            { timeout: 120000 }
          );

          res.json({
            title: biliMeta.safeTitle,
            duration: biliMeta.duration,
            extractor: 'BiliBili',
            hasSubtitles: Boolean(extractedSrtContent),
            srtContent: extractedSrtContent || null,
            subtitleLang: extractedSubLang || null,
            mediaDownloadUrl: `/api/media/download-temp/${encodeURIComponent(
              jobId
            )}/media_audio.mp3`,
            mediaFileName: `${biliMeta.safeTitle}.mp3`,
            mediaMimeType: 'audio/mpeg',
          });
          return;
        }

        if (dash?.video && dash.video.length > 0) {
          // Filter for H.264 (avc1) tracks so WebCodecs 2.3x hardware render works natively
          const avcVideos = dash.video.filter((v) =>
            String(v.codecs || '').toLowerCase().startsWith('avc')
          );
          const candidatePool = avcVideos.length > 0 ? avcVideos : dash.video;

          // Pick highest resolution <= maxH (or lowest available if all > maxH)
          const withinLimit = candidatePool.filter(
            (v) => Math.min(v.width || 9999, v.height || 9999) <= maxH || (v.height || 0) <= maxH
          );
          const sortedVideos = (withinLimit.length > 0 ? withinLimit : candidatePool).sort(
            (a, b) => (b.height || 0) - (a.height || 0) || (b.bandwidth || 0) - (a.bandwidth || 0)
          );

          const chosenVideo = sortedVideos[0];
          const videoUrls = getOrderedBilibiliStreamUrls(chosenVideo);
          const rawVideoM4s = path.join(jobDir, 'bili_video.m4s');
          const rawAudioM4s = path.join(jobDir, 'bili_audio.m4s');
          const mergedMp4Name = 'media_video.mp4';
          const mergedMp4Path = path.join(jobDir, mergedMp4Name);

          if (dash.audio && dash.audio.length > 0) {
            const sortedAudio = [...dash.audio].sort(
              (a, b) => (b.bandwidth || 0) - (a.bandwidth || 0)
            );
            const audioUrls = getOrderedBilibiliStreamUrls(sortedAudio[0]);

            // Download video and audio in parallel from Akamai CDN
            await Promise.all([
              downloadBilibiliStreamWithFallback(videoUrls, rawVideoM4s, cookieHeader),
              downloadBilibiliStreamWithFallback(audioUrls, rawAudioM4s, cookieHeader),
            ]);

            await execFileAsync(
              'ffmpeg',
              ['-hide_banner', '-y', '-i', rawVideoM4s, '-i', rawAudioM4s, '-c', 'copy', mergedMp4Path],
              { timeout: 120000 }
            );
          } else {
            await downloadBilibiliStreamWithFallback(videoUrls, rawVideoM4s, cookieHeader);
            await execFileAsync(
              'ffmpeg',
              ['-hide_banner', '-y', '-i', rawVideoM4s, '-c', 'copy', mergedMp4Path],
              { timeout: 120000 }
            );
          }

          res.json({
            title: biliMeta.safeTitle,
            duration: biliMeta.duration,
            extractor: 'BiliBili',
            hasSubtitles: Boolean(extractedSrtContent),
            srtContent: extractedSrtContent || null,
            subtitleLang: extractedSubLang || null,
            mediaDownloadUrl: `/api/media/download-temp/${encodeURIComponent(
              jobId
            )}/${encodeURIComponent(mergedMp4Name)}`,
            mediaFileName: `${biliMeta.safeTitle}.mp4`,
            mediaMimeType: 'video/mp4',
          });
          return;
        }

        // Fallback if Bilibili returned single-stream `durl` instead of DASH
        const durlList = playJson.data.durl;
        if (Array.isArray(durlList) && durlList.length > 0 && durlList[0].url) {
          const durlUrls = getOrderedBilibiliStreamUrls({
            baseUrl: durlList[0].url,
            backupUrl: durlList[0].backup_url,
          });
          const rawStream = path.join(jobDir, 'bili_durl.mp4');
          await downloadBilibiliStreamWithFallback(durlUrls, rawStream, cookieHeader);

          if (wantAudioOnly) {
            const finalMp3 = path.join(jobDir, 'media_audio.mp3');
            await execFileAsync(
              'ffmpeg',
              ['-hide_banner', '-y', '-i', rawStream, '-vn', '-acodec', 'libmp3lame', '-b:a', '64k', finalMp3],
              { timeout: 120000 }
            );
            res.json({
              title: biliMeta.safeTitle,
              duration: biliMeta.duration,
              extractor: 'BiliBili',
              hasSubtitles: Boolean(extractedSrtContent),
              srtContent: extractedSrtContent || null,
              subtitleLang: extractedSubLang || null,
              mediaDownloadUrl: `/api/media/download-temp/${encodeURIComponent(
                jobId
              )}/media_audio.mp3`,
              mediaFileName: `${biliMeta.safeTitle}.mp3`,
              mediaMimeType: 'audio/mpeg',
            });
            return;
          }

          res.json({
            title: biliMeta.safeTitle,
            duration: biliMeta.duration,
            extractor: 'BiliBili',
            hasSubtitles: Boolean(extractedSrtContent),
            srtContent: extractedSrtContent || null,
            subtitleLang: extractedSubLang || null,
            mediaDownloadUrl: `/api/media/download-temp/${encodeURIComponent(
              jobId
            )}/bili_durl.mp4`,
            mediaFileName: `${biliMeta.safeTitle}.mp4`,
            mediaMimeType: 'video/mp4',
          });
          return;
        }
      }

      // ======================================================================
      // Standard yt-dlp Pipeline (YouTube, TikTok, Direct MP4, 1000+ sites)
      // ======================================================================
      const ytDlp = await ensureYtDlpBinary();
      const cookieFile = writeNetscapeCookiesFile(jobDir, cookiesText, bilibiliSessdata, safeUrl);
      const validBrowserSource = sanitizeBrowserCookieSource(cookiesFromBrowser);
      const browserCookieArgs = validBrowserSource
        ? ['--cookies-from-browser', validBrowserSource]
        : [];
      const jsArgs = getYtDlpJsArgs();
      const isYt = isYouTubeUrl(safeUrl);
      const isBili = isBilibiliUrl(safeUrl);
      const biliHeaders = (anonymous: boolean) =>
        isBili ? bilibiliYtDlpHeaderArgs(anonymous) : [];

      // 1. Get video title & basic info
      let videoTitle = 'remote_video';
      let durationSec = 0;
      let extractorName = 'yt-dlp';
      try {
        const metaAttempts: string[][] = [];
        if (browserCookieArgs.length > 0) {
          metaAttempts.push([
            '--dump-single-json',
            '--no-playlist',
            '--no-warnings',
            '--socket-timeout',
            '20',
            ...jsArgs,
            ...biliHeaders(false),
            ...browserCookieArgs,
            safeUrl,
          ]);
        }
        metaAttempts.push([
          '--dump-single-json',
          '--no-playlist',
          '--no-warnings',
          '--socket-timeout',
          '20',
          ...jsArgs,
          ...biliHeaders(!cookieFile),
          ...(isYt
            ? ['--extractor-args', 'youtube:player_client=web_safari,mweb,tv,web']
            : []),
          ...(cookieFile ? ['--cookies', cookieFile] : []),
          safeUrl,
        ]);

        for (const mArgs of metaAttempts) {
          try {
            const { stdout } = await execFileAsync(ytDlp, mArgs, {
              timeout: 35000,
              maxBuffer: 25 * 1024 * 1024,
            });
            const info = JSON.parse(stdout) as {
              title?: string;
              duration?: number;
              extractor_key?: string;
            };
            if (info.title) {
              videoTitle = info.title
                .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
                .replace(/\s+/g, '_')
                .slice(0, 80);
            }
            durationSec = info.duration || 0;
            extractorName = info.extractor_key || 'yt-dlp';
            break;
          } catch {
            // try next metadata attempt
          }
        }
      } catch {
        // Proceed even if metadata dump fails (e.g., direct MP4 URL)
      }

      let extractedSrtContent = '';
      let extractedSubLang = '';

      // 2. Method 3: Try extracting Built-in CC / AI Subtitles first when in 'smart_auto' or 'subtitles_only'
      if (fetchMode === 'smart_auto' || fetchMode === 'subtitles_only') {
        const subOutTemplate = path.join(jobDir, 'sub_extract.%(ext)s');
        const subAttempts: string[][] = [];
        if (browserCookieArgs.length > 0) {
          subAttempts.push([
            '--no-playlist',
            '--no-warnings',
            '--skip-download',
            '--write-subs',
            '--write-auto-subs',
            '--sub-langs',
            'zh-Hans,zh-CN,zh-SG,zh-TW,zh-HK,zh,ai-zh,en,en-US,en-GB,ai-en',
            '--sub-format',
            'srt/vtt/json3/best',
            ...jsArgs,
            ...biliHeaders(false),
            ...browserCookieArgs,
            '-o',
            subOutTemplate,
            safeUrl,
          ]);
        }
        subAttempts.push([
          '--no-playlist',
          '--no-warnings',
          '--skip-download',
          '--write-subs',
          '--write-auto-subs',
          '--sub-langs',
          'zh-Hans,zh-CN,zh-SG,zh-TW,zh-HK,zh,ai-zh,en,en-US,en-GB,ai-en',
          '--sub-format',
          'srt/vtt/json3/best',
          ...jsArgs,
          ...biliHeaders(!cookieFile),
          ...(isYt
            ? ['--extractor-args', 'youtube:player_client=web_safari,mweb,tv,web']
            : []),
          ...(cookieFile ? ['--cookies', cookieFile] : []),
          '-o',
          subOutTemplate,
          safeUrl,
        ]);

        for (const sArgs of subAttempts) {
          try {
            await execFileAsync(ytDlp, sArgs, {
              timeout: 45000,
              maxBuffer: 15 * 1024 * 1024,
            });
            break;
          } catch {
            // try next subtitle strategy
          }
        }

        try {
          const files = fs.readdirSync(jobDir);
          const subFiles = files.filter(
            (f) =>
              f.startsWith('sub_extract.') &&
              /\.(srt|vtt|bcc|json|json3)$/i.test(f) &&
              !f.includes('danmaku')
          );

          // Prioritize Chinese or English manual/auto subtitles
          subFiles.sort((a, b) => {
            const score = (name: string) => {
              if (/zh-Hans|zh-CN|zh\.|ai-zh/i.test(name)) return 10;
              if (/zh/i.test(name)) return 8;
              if (/en-US|en-GB|en\./i.test(name)) return 6;
              return 1;
            };
            return score(b) - score(a);
          });

          for (const sf of subFiles) {
            const rawSub = fs.readFileSync(path.join(jobDir, sf), 'utf-8');
            const normalizedSrt = normalizeSubtitleToSrt(rawSub, sf);
            if (normalizedSrt && normalizedSrt.includes('-->')) {
              extractedSrtContent = normalizedSrt;
              const parts = sf.replace(/^sub_extract\./, '').split('.');
              extractedSubLang = parts.slice(0, -1).join('.') || 'cc';
              break;
            }
          }
        } catch {
          // No built-in CC subtitles available or subtitle fetch failed; continue cleanly
        }
      }

      // If user requested ONLY subtitles (`subtitles_only`) and we found built-in CC subtitles, return immediately!
      if (fetchMode === 'subtitles_only' && extractedSrtContent) {
        fs.rmSync(jobDir, { recursive: true, force: true });
        res.json({
          title: videoTitle,
          duration: durationSec,
          extractor: extractorName,
          hasSubtitles: true,
          srtContent: extractedSrtContent,
          subtitleLang: extractedSubLang,
          mediaDownloadUrl: null,
          mediaFileName: null,
          mediaMimeType: null,
        });
        return;
      }

      // 3. Method 1 + Method 2: Download Video (.mp4) or Audio (.mp3) via yt-dlp (--cookies-from-browser / Node EJS / multi-client fallback)
      const wantAudioOnly =
        fetchMode === 'audio_only' || (fetchMode === 'subtitles_only' && !extractedSrtContent);

      if (wantAudioOnly) {
        const audioOutTemplate = path.join(jobDir, 'media_audio.%(ext)s');
        const audioStrategies: Array<{
          extraArgs: string[];
          useCookies: boolean;
          useBrowserCookies?: boolean;
        }> = [
          ...(browserCookieArgs.length > 0
            ? [
                {
                  extraArgs: ['-f', 'bestaudio/best', ...browserCookieArgs],
                  useCookies: false,
                  useBrowserCookies: true,
                },
              ]
            : []),
          {
            extraArgs: [
              '-f',
              'bestaudio/best',
              ...(isYt
                ? ['--extractor-args', 'youtube:player_client=web_safari,mweb,tv,web']
                : []),
            ],
            useCookies: true,
          },
          {
            extraArgs: [
              '-f',
              'ba/b',
              ...(isYt
                ? ['--extractor-args', 'youtube:player_client=android_vr,ios,tv']
                : []),
            ],
            useCookies: false,
          },
        ];

        let lastAudioErr: unknown = null;
        for (const strat of audioStrategies) {
          try {
            await execFileAsync(
              ytDlp,
              [
                '--no-playlist',
                '--no-warnings',
                ...jsArgs,
                ...strat.extraArgs,
                '-x',
                '--audio-format',
                'mp3',
                '--audio-quality',
                '64K',
                ...biliHeaders(
                  !(strat.useBrowserCookies || (strat.useCookies && cookieFile))
                ),
                ...(strat.useCookies && cookieFile ? ['--cookies', cookieFile] : []),
                '-o',
                audioOutTemplate,
                safeUrl,
              ],
              { timeout: 300000, maxBuffer: 25 * 1024 * 1024 }
            );
            lastAudioErr = null;
            break;
          } catch (err) {
            lastAudioErr = err;
          }
        }
        if (lastAudioErr) throw lastAudioErr;

        const downloadedAudio = fs
          .readdirSync(jobDir)
          .find((f) => f.startsWith('media_audio.') && /\.(mp3|m4a|wav|aac|opus)$/i.test(f));

        if (!downloadedAudio) {
          throw new Error('Audio stream could not be extracted from this URL.');
        }

        const safeFileName = `${videoTitle}.mp3`;
        res.json({
          title: videoTitle,
          duration: durationSec,
          extractor: extractorName,
          hasSubtitles: Boolean(extractedSrtContent),
          srtContent: extractedSrtContent || null,
          subtitleLang: extractedSubLang || null,
          mediaDownloadUrl: `/api/media/download-temp/${encodeURIComponent(
            jobId
          )}/${encodeURIComponent(downloadedAudio)}`,
          mediaFileName: safeFileName,
          mediaMimeType: 'audio/mpeg',
        });
        return;
      }

      // Download H.264 + AAC .mp4 video for Video Preview & Hardsub MP4 Rendering
      const maxH =
        preferredResolution === '1080p' ? 1080 : preferredResolution === '480p' ? 480 : 720;
      const videoOutTemplate = path.join(jobDir, 'media_video.%(ext)s');
      const strictFormatSelector = `bestvideo[height<=${maxH}][vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo[height<=${maxH}][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=${maxH}]+bestaudio/best[height<=${maxH}]/best`;

      const videoStrategies: Array<{ extraArgs: string[]; useCookies: boolean }> = [
        // Strategy 0 (Method 2 Local Mode): --cookies-from-browser chrome/edge/brave/firefox/safari
        ...(browserCookieArgs.length > 0
          ? [
              {
                extraArgs: [
                  '-f',
                  strictFormatSelector,
                  '--merge-output-format',
                  'mp4',
                  ...browserCookieArgs,
                ],
                useCookies: false,
              },
            ]
          : []),
        // Strategy 1: Node EJS + preferred H.264/MP4 + web_safari/mweb/web clients
        {
          extraArgs: [
            '-f',
            strictFormatSelector,
            '--merge-output-format',
            'mp4',
            ...(isYt
              ? ['--extractor-args', 'youtube:player_client=web_safari,mweb,web,tv']
              : []),
          ],
          useCookies: true,
        },
        // Strategy 2: Universal bv*+ba/b with format sorting (-S) to pick <=maxH MP4/H.264
        {
          extraArgs: [
            '-f',
            'bv*+ba/b',
            '-S',
            `res:${maxH},vcodec:h264,ext:mp4:m4a`,
            '--merge-output-format',
            'mp4',
            ...(isYt
              ? ['--extractor-args', 'youtube:player_client=tv,mweb,web_safari,web']
              : []),
          ],
          useCookies: true,
        },
        // Strategy 3: Broadest fallback (android_vr + tv + ios, allows any playable format)
        {
          extraArgs: [
            '-f',
            'bv*+ba/b/best',
            '-S',
            `res:${maxH}`,
            '--merge-output-format',
            'mp4',
            ...(isYt
              ? ['--extractor-args', 'youtube:player_client=android_vr,tv,ios,web_safari']
              : []),
          ],
          useCookies: false,
        },
      ];

      let lastVideoErr: unknown = null;
      for (const strat of videoStrategies) {
        try {
          await execFileAsync(
            ytDlp,
            [
              '--no-playlist',
              '--no-warnings',
              ...jsArgs,
              ...strat.extraArgs,
              ...biliHeaders(
                !(
                  strat.extraArgs.includes('--cookies-from-browser') ||
                  (strat.useCookies && cookieFile)
                )
              ),
              ...(strat.useCookies && cookieFile ? ['--cookies', cookieFile] : []),
              '-o',
              videoOutTemplate,
              safeUrl,
            ],
            { timeout: 600000, maxBuffer: 50 * 1024 * 1024 }
          );
          lastVideoErr = null;
          break;
        } catch (err) {
          lastVideoErr = err;
        }
      }

      if (lastVideoErr) {
        throw lastVideoErr;
      }

      const downloadedVideo = fs
        .readdirSync(jobDir)
        .find((f) => f.startsWith('media_video.') && /\.(mp4|mkv|webm|mov)$/i.test(f));

      if (!downloadedVideo) {
        throw new Error('Video file could not be downloaded from this URL.');
      }

      const ext = path.extname(downloadedVideo) || '.mp4';
      const safeFileName = `${videoTitle}${ext}`;

      res.json({
        title: videoTitle,
        duration: durationSec,
        extractor: extractorName,
        hasSubtitles: Boolean(extractedSrtContent),
        srtContent: extractedSrtContent || null,
        subtitleLang: extractedSubLang || null,
        mediaDownloadUrl: `/api/media/download-temp/${encodeURIComponent(
          jobId
        )}/${encodeURIComponent(downloadedVideo)}`,
        mediaFileName: safeFileName,
        mediaMimeType: ext === '.webm' ? 'video/webm' : 'video/mp4',
      });
    } catch (err: unknown) {
      try {
        fs.rmSync(jobDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      const rawMsg =
        err instanceof Error
          ? String((err as Error & { stderr?: string }).stderr || err.message)
          : String(err);
      const friendlyMsg =
        mapYtDlpWindowsCookieLockError(rawMsg) ??
        mapBilibiliHttp412Error(rawMsg) ??
        (/Sign in to confirm you.?re not a bot|Requested format is not available/i.test(rawMsg)
          ? 'Cloud Server IP ကို YouTube Bot-Check ကန့်သတ်ထားပါသည် — အောက်ပါ "⚡ မိမိစက်/ဖုန်း IP Hybrid စနစ်" ခလုတ်များဖြင့် မိမိဖုန်း/စက်မှ .srt သို့မဟုတ် .mp4 ကို 1-Click ဆွဲချပြီး တိုက်ရိုက် အလိုအလျောက် ဘာသာပြန်နိုင်ပါသည်။'
          : rawMsg);
      res.status(500).json({
        error: friendlyMsg,
      });
    }
  });

  /**
   * Smart 10-Minute Part-by-Part Section Fetcher (`POST /api/media/fetch-section`)
   * Downloads ONLY the requested `[startSec, startSec + durationSec]` slice (~10.5 min) from a
   * long remote URL (YouTube / Direct MP4 / 1000+ sites) so 2–3 hour videos never exhaust 4 GB RAM.
   */
  router.post('/api/media/fetch-section', async (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      url?: string;
      startSec?: number;
      durationSec?: number;
      preferredResolution?: '1080p' | '720p' | '480p';
      cookiesText?: string;
      bilibiliSessdata?: string;
      cookiesFromBrowser?: string;
      title?: string;
      partNumber?: number;
    };

    const safeUrl = validateSafeRemoteMediaUrl(body.url || '');
    if (!safeUrl) {
      res.status(400).json({
        error: 'Please enter a valid public HTTP/HTTPS media URL.',
      });
      return;
    }

    const startSec = Number.isFinite(Number(body.startSec))
      ? Math.max(0, Math.min(43200, Number(body.startSec)))
      : 0;
    const durationSec = Number.isFinite(Number(body.durationSec))
      ? Math.max(10, Math.min(1200, Number(body.durationSec)))
      : 630;
    const endSec = startSec + durationSec;
    const partNumber = Math.max(1, Math.min(200, Math.floor(Number(body.partNumber) || 1)));
    const preferredResolution =
      body.preferredResolution === '1080p' || body.preferredResolution === '480p'
        ? body.preferredResolution
        : '720p';

    const { jobId, jobDir } = createTempJobDir('section');
    const resolvedBase = path.resolve(TEMP_MEDIA_ROOT);
    const resolvedJobDir = path.resolve(jobDir);
    if (!resolvedJobDir.startsWith(resolvedBase + path.sep)) {
      res.status(400).json({ error: 'Invalid temporary workspace path.' });
      return;
    }

    try {
      const safeTitle = String(body.title || 'remote_video')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
        .replace(/\s+/g, '_')
        .trim()
        .slice(0, 64) || 'remote_video';
      const outFileName = `part_${String(partNumber).padStart(2, '0')}.mp4`;
      const outFilePath = path.resolve(resolvedJobDir, outFileName);
      if (!outFilePath.startsWith(resolvedJobDir + path.sep)) {
        throw new Error('Invalid output path.');
      }

      const isDirectMedia = /\.(mp4|mkv|webm|mov|m4v)(\?.*)?$/i.test(safeUrl);
      const isBilibili = isBilibiliUrl(safeUrl);
      let useYtDlpFallback = !isDirectMedia && !isBilibili;
      let bilibiliHasUserCookies = false;

      if (isDirectMedia) {
        try {
          await execFileAsync(
            'ffmpeg',
            [
              '-hide_banner',
              '-y',
              '-threads',
              '2',
              ...FFMPEG_HTTP_RECONNECT_ARGS,
              '-ss',
              String(startSec),
              '-t',
              String(durationSec),
              '-i',
              safeUrl,
              '-c',
              'copy',
              '-movflags',
              '+faststart',
              outFilePath,
            ],
            { timeout: 240_000, maxBuffer: 20 * 1024 * 1024 }
          );
        } catch {
          // Fallback: ultrafast transcode if direct stream copy fails on non-MP4 codec
          await execFileAsync(
            'ffmpeg',
            [
              '-hide_banner',
              '-y',
              '-threads',
              '2',
              ...FFMPEG_HTTP_RECONNECT_ARGS,
              '-ss',
              String(startSec),
              '-t',
              String(durationSec),
              '-i',
              safeUrl,
              '-c:v',
              'libx264',
              '-preset',
              'ultrafast',
              '-crf',
              '23',
              '-c:a',
              'aac',
              '-b:a',
              '128k',
              '-movflags',
              '+faststart',
              outFilePath,
            ],
            { timeout: 300_000, maxBuffer: 20 * 1024 * 1024 }
          );
        }
      } else if (isBilibili) {
        // Local temp cache + FFmpeg reconnect hardening for Bilibili DASH/durl,
        // with immediate yt-dlp fallback when durl is trial-truncated (< endSec - 5).
        bilibiliHasUserCookies = Boolean(
          (body.cookiesText || '').trim() || (body.bilibiliSessdata || '').trim()
        );
        const cookieHeader = buildBilibiliCookieHeader(
          body.cookiesText,
          body.bilibiliSessdata
        );
        const biliMeta = await resolveBilibiliMetadata(safeUrl, cookieHeader);
        const ffmpegHeaderStr = `Referer: https://www.bilibili.com/\r\nOrigin: https://www.bilibili.com\r\nUser-Agent: ${BILIBILI_UA}\r\n${
          cookieHeader ? `Cookie: ${cookieHeader}\r\n` : ''
        }`;

        try {
          const { playData, source } = await ensureCachedBilibiliSectionSource({
            bvid: biliMeta.bvid,
            cid: biliMeta.cid,
            preferredResolution,
            cookieHeader,
            endSec,
          });

          if (source.kind === 'dash') {
            await execFileAsync(
              'ffmpeg',
              [
                '-hide_banner',
                '-y',
                '-threads',
                '2',
                '-ss',
                String(startSec),
                '-t',
                String(durationSec),
                '-i',
                source.videoPath,
                '-ss',
                String(startSec),
                '-t',
                String(durationSec),
                '-i',
                source.audioPath,
                '-c',
                'copy',
                '-movflags',
                '+faststart',
                outFilePath,
              ],
              { timeout: 240_000, maxBuffer: 20 * 1024 * 1024 }
            );
          } else if (source.kind === 'durl') {
            await execFileAsync(
              'ffmpeg',
              [
                '-hide_banner',
                '-y',
                '-threads',
                '2',
                '-ss',
                String(startSec),
                '-t',
                String(durationSec),
                '-i',
                source.durlPath,
                '-c',
                'copy',
                '-movflags',
                '+faststart',
                outFilePath,
              ],
              { timeout: 240_000, maxBuffer: 20 * 1024 * 1024 }
            );
          } else if (source.kind === 'truncated_durl' || source.kind === 'none') {
            useYtDlpFallback = true;
          }

          if (!useYtDlpFallback && fs.existsSync(outFilePath)) {
            const localDur = await probeMediaDurationSec(outFilePath);
            if (durationSec >= 30 && localDur > 0 && localDur < Math.min(durationSec * 0.25, 10)) {
              try {
                fs.rmSync(outFilePath, { force: true });
              } catch {
                // ignore
              }
              useYtDlpFallback = true;
            }
          }

          // Extra direct remote fallback with reconnect flags if local file still missing and playData has DASH/full durl
          if (!useYtDlpFallback && !fs.existsSync(outFilePath) && playData.dash?.video?.length && playData.dash?.audio?.length) {
            const vUrls = getOrderedBilibiliStreamUrls(playData.dash.video[0]);
            const aUrls = getOrderedBilibiliStreamUrls(playData.dash.audio[0]);
            let biliOk = false;
            for (const vUrl of vUrls) {
              if (biliOk) break;
              for (const aUrl of aUrls) {
                try {
                  await execFileAsync(
                    'ffmpeg',
                    [
                      '-hide_banner',
                      '-y',
                      '-threads',
                      '2',
                      ...FFMPEG_HTTP_RECONNECT_ARGS,
                      '-headers',
                      ffmpegHeaderStr,
                      '-ss',
                      String(startSec),
                      '-t',
                      String(durationSec),
                      '-i',
                      vUrl,
                      ...FFMPEG_HTTP_RECONNECT_ARGS,
                      '-headers',
                      ffmpegHeaderStr,
                      '-ss',
                      String(startSec),
                      '-t',
                      String(durationSec),
                      '-i',
                      aUrl,
                      '-c',
                      'copy',
                      '-movflags',
                      '+faststart',
                      outFilePath,
                    ],
                    { timeout: 240_000, maxBuffer: 20 * 1024 * 1024 }
                  );
                  biliOk = true;
                  break;
                } catch {
                  // try next CDN mirror
                }
              }
            }
            if (!biliOk) {
              useYtDlpFallback = true;
            }
          }
        } catch (biliErr) {
          useYtDlpFallback = true;
          if (!fs.existsSync(outFilePath)) {
            console.warn(
              `[Bilibili Section] Cached/FFmpeg extraction fell back to yt-dlp (${
                biliErr instanceof Error ? biliErr.message : String(biliErr)
              })`
            );
          }
        }
      }

      if (useYtDlpFallback) {
        const ytDlp = await ensureYtDlpBinary();
        const jsArgs = getYtDlpJsArgs();
        const isYt = isYouTubeUrl(safeUrl);
        const cookieFile = writeNetscapeCookiesFile(
          resolvedJobDir,
          body.cookiesText,
          body.bilibiliSessdata,
          safeUrl
        );
        const safeBrowser = sanitizeBrowserCookieSource(body.cookiesFromBrowser);
        const browserCookieArgs =
          safeBrowser && safeBrowser !== 'none'
            ? ['--cookies-from-browser', safeBrowser]
            : [];

        const maxH =
          preferredResolution === '1080p'
            ? 1080
            : preferredResolution === '480p'
            ? 480
            : 720;
        const sectionSpec = `*${formatYtDlpSectionTime(startSec)}-${formatYtDlpSectionTime(
          endSec
        )}`;
        const videoOutTemplate = path.join(resolvedJobDir, 'section_video.%(ext)s');
        const strictFormatSelector = `bestvideo[height<=${maxH}][vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo[height<=${maxH}][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=${maxH}]+bestaudio/best[height<=${maxH}]/best`;
        const biliHeaderArgs = isBilibili
          ? bilibiliYtDlpHeaderArgs(!cookieFile && browserCookieArgs.length === 0)
          : [];

        const sectionStrategies: Array<{ extraArgs: string[]; useCookies: boolean }> = [
          ...(browserCookieArgs.length > 0
            ? [
                {
                  extraArgs: [
                    '-f',
                    strictFormatSelector,
                    '--merge-output-format',
                    'mp4',
                    ...browserCookieArgs,
                  ],
                  useCookies: false,
                },
              ]
            : []),
          {
            extraArgs: [
              '-f',
              strictFormatSelector,
              '--merge-output-format',
              'mp4',
              ...(isYt
                ? ['--extractor-args', 'youtube:player_client=web_safari,mweb,web,tv']
                : []),
            ],
            useCookies: true,
          },
          {
            extraArgs: [
              '-f',
              'bv*+ba/b/best',
              '-S',
              `res:${maxH}`,
              '--merge-output-format',
              'mp4',
              ...(isYt
                ? ['--extractor-args', 'youtube:player_client=android_vr,tv,ios,web_safari']
                : []),
            ],
            useCookies: false,
          },
        ];

        // Fast stream-copy keyframe section download (NO --force-keyframes-at-cuts CPU re-encode,
        // preventing 3–6 minute Cloud Run 504 timeouts; our 30s safety overlap absorbs ±2s keyframe alignment!)
        let lastErr: unknown = null;
        for (const strat of sectionStrategies) {
          try {
            await execFileAsync(
              ytDlp,
              [
                '--no-playlist',
                '--no-warnings',
                ...jsArgs,
                ...biliHeaderArgs,
                '--download-sections',
                sectionSpec,
                ...strat.extraArgs,
                ...(strat.useCookies && cookieFile ? ['--cookies', cookieFile] : []),
                '-o',
                videoOutTemplate,
                safeUrl,
              ],
              { timeout: 300_000, maxBuffer: 50 * 1024 * 1024 }
            );
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
          }
        }

        if (lastErr) {
          if (isBilibili && !bilibiliHasUserCookies) {
            throw new Error(
              'Bilibili သည် Guest/Anonymous အနေဖြင့် ~9:35 မိနစ်အထက် အပိုင်းများကို ကန့်သတ်ထားပါသည်။ Link Tools တွင် Bilibili cookies.txt သို့မဟုတ် SESSDATA ထည့်သွင်းပြီး ပြန်စမ်းပါ။'
            );
          }
          throw lastErr;
        }

        const downloadedFile = fs
          .readdirSync(resolvedJobDir)
          .find((f) => f.startsWith('section_video.') && /\.(mp4|mkv|webm|mov)$/i.test(f));

        if (!downloadedFile) {
          throw new Error('Could not extract the requested video section from this URL.');
        }

        const downloadedPath = path.resolve(resolvedJobDir, downloadedFile);
        if (!downloadedPath.startsWith(resolvedJobDir + path.sep)) {
          throw new Error('Invalid downloaded file path.');
        }

        if (path.extname(downloadedFile).toLowerCase() === '.mp4') {
          fs.renameSync(downloadedPath, outFilePath);
        } else {
          await execFileAsync(
            'ffmpeg',
            [
              '-hide_banner',
              '-y',
              '-threads',
              '2',
              '-i',
              downloadedPath,
              '-c',
              'copy',
              '-movflags',
              '+faststart',
              outFilePath,
            ],
            { timeout: 120_000, maxBuffer: 20 * 1024 * 1024 }
          );
          fs.rmSync(downloadedPath, { force: true });
        }
      }

      if (!fs.existsSync(outFilePath)) {
        throw new Error('Section video file was not generated.');
      }
      const actualDurationSec = await probeMediaDurationSec(outFilePath);
      if (durationSec >= 30 && actualDurationSec > 0 && actualDurationSec < Math.min(durationSec * 0.2, 8)) {
        throw new Error(
          isBilibili && !bilibiliHasUserCookies
            ? `Bilibili Stream သည် ${Math.round(
                actualDurationSec
              )}s သာ ရရှိခဲ့ပါသည် (Guest playback limit ကြောင့် ဖြစ်နိုင်ပါသည်)။ Link Tools တွင် Bilibili cookies.txt သို့မဟုတ် SESSDATA ထည့်သွင်းပြီး ပြန်စမ်းပါ။`
            : `Extracted section was truncated (${actualDurationSec.toFixed(1)}s out of ${durationSec}s requested).`
        );
      }
      const stat = fs.statSync(outFilePath);
      const clientFileName = `${safeTitle}_Part${String(partNumber).padStart(2, '0')}.mp4`;

      res.json({
        ok: true,
        jobId,
        title: safeTitle,
        partNumber,
        startSec,
        durationSec,
        actualDurationSec: actualDurationSec > 0 ? actualDurationSec : undefined,
        sizeBytes: stat.size,
        mediaDownloadUrl: `/api/media/download-temp/${encodeURIComponent(
          jobId
        )}/${encodeURIComponent(outFileName)}`,
        mediaFileName: clientFileName,
        mediaMimeType: 'video/mp4',
      });
    } catch (err: unknown) {
      try {
        fs.rmSync(resolvedJobDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      const rawMsg = formatFfmpegStderrError(err);
      const friendlyMsg =
        mapYtDlpWindowsCookieLockError(rawMsg) ??
        mapBilibiliHttp412Error(rawMsg) ??
        (/Sign in to confirm you.?re not a bot|Requested format is not available/i.test(rawMsg)
          ? 'Cloud Server IP ကို YouTube Bot-Check ကန့်သတ်ထားပါသည် — Cookies ထည့်သွင်းပါ သို့မဟုတ် Local MP4 ဖိုင်ဖြင့် Part-by-Part သုံးစွဲပါ။'
          : rawMsg);
      res.status(500).json({ error: friendlyMsg });
    }
  });

  /**
   * Server-Side Section Splitter (`POST /api/media/split-section`)
   * Fallback for local non-MP4 files (`.mkv` / `.webm` / `.avi`, <= 1.3 GB) uploaded via
   * `/api/recap/upload-chunk`. Slices `[startSec, startSec + durationSec]` into a clean `.mp4`.
   */
  router.post('/api/media/split-section', async (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      uploadId?: string;
      startSec?: number;
      durationSec?: number;
      partNumber?: number;
      title?: string;
    };

    const uploadId = String(body.uploadId || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,64}$/.test(uploadId)) {
      res.status(400).json({ error: 'Invalid uploadId format.' });
      return;
    }

    const uploadsBaseDir = path.resolve(os.tmpdir(), 'recap_uploads');
    const uploadDir = path.resolve(uploadsBaseDir, uploadId);
    if (!uploadDir.startsWith(uploadsBaseDir + path.sep) || !fs.existsSync(uploadDir)) {
      res.status(404).json({
        error: 'Uploaded source video not found on server. Please re-upload.',
      });
      return;
    }

    const files = fs.readdirSync(uploadDir);
    const sourceName = files.find((f) => f.startsWith('source_video.'));
    if (!sourceName) {
      res.status(404).json({ error: 'Source video file missing in upload folder.' });
      return;
    }
    const sourcePath = path.resolve(uploadDir, sourceName);
    if (!sourcePath.startsWith(uploadDir + path.sep)) {
      res.status(400).json({ error: 'Invalid source video path.' });
      return;
    }

    const startSec = Number.isFinite(Number(body.startSec))
      ? Math.max(0, Math.min(43200, Number(body.startSec)))
      : 0;
    const durationSec = Number.isFinite(Number(body.durationSec))
      ? Math.max(10, Math.min(1200, Number(body.durationSec)))
      : 630;
    const partNumber = Math.max(1, Math.min(200, Math.floor(Number(body.partNumber) || 1)));

    const { jobId, jobDir } = createTempJobDir('mkvslice');
    const resolvedBase = path.resolve(TEMP_MEDIA_ROOT);
    const resolvedJobDir = path.resolve(jobDir);
    if (!resolvedJobDir.startsWith(resolvedBase + path.sep)) {
      res.status(400).json({ error: 'Invalid temporary job directory.' });
      return;
    }

    try {
      const outFileName = `part_${String(partNumber).padStart(2, '0')}.mp4`;
      const outFilePath = path.resolve(resolvedJobDir, outFileName);
      if (!outFilePath.startsWith(resolvedJobDir + path.sep)) {
        throw new Error('Invalid output path.');
      }

      try {
        await execFileAsync(
          'ffmpeg',
          [
            '-hide_banner',
            '-y',
            '-threads',
            '2',
            '-ss',
            String(startSec),
            '-t',
            String(durationSec),
            '-i',
            sourcePath,
            '-c',
            'copy',
            '-movflags',
            '+faststart',
            outFilePath,
          ],
          { timeout: 120_000, maxBuffer: 20 * 1024 * 1024 }
        );
      } catch {
        // Re-encode ultrafast if MKV container codec cannot copy into MP4 directly
        await execFileAsync(
          'ffmpeg',
          [
            '-hide_banner',
            '-y',
            '-threads',
            '2',
            '-ss',
            String(startSec),
            '-t',
            String(durationSec),
            '-i',
            sourcePath,
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-crf',
            '23',
            '-c:a',
            'aac',
            '-b:a',
            '128k',
            '-movflags',
            '+faststart',
            outFilePath,
          ],
          { timeout: 240_000, maxBuffer: 20 * 1024 * 1024 }
        );
      }

      const stat = fs.statSync(outFilePath);
      const safeTitle = String(body.title || 'video')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
        .replace(/\s+/g, '_')
        .trim()
        .slice(0, 64) || 'video';

      res.json({
        ok: true,
        jobId,
        partNumber,
        startSec,
        durationSec,
        sizeBytes: stat.size,
        mediaDownloadUrl: `/api/media/download-temp/${encodeURIComponent(
          jobId
        )}/${encodeURIComponent(outFileName)}`,
        mediaFileName: `${safeTitle}_Part${String(partNumber).padStart(2, '0')}.mp4`,
        mediaMimeType: 'video/mp4',
      });
    } catch (err: unknown) {
      try {
        fs.rmSync(resolvedJobDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      res.status(500).json({
        error: formatFfmpegStderrError(err) || 'Failed to split video section.',
      });
    }
  });

  router.get('/api/media/download-temp/:jobId/:filename', (req: Request, res: Response) => {
    const rawJobId = String(req.params.jobId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const rawFile = path.basename(String(req.params.filename || ''));
    const resolvedBase = path.resolve(TEMP_MEDIA_ROOT);
    const jobDir = path.resolve(resolvedBase, rawJobId);
    const filePath = path.resolve(jobDir, rawFile);

    if (
      !rawJobId ||
      !rawFile ||
      !jobDir.startsWith(resolvedBase + path.sep) ||
      !filePath.startsWith(jobDir + path.sep) ||
      !fs.existsSync(filePath)
    ) {
      res.status(404).json({ error: 'Temporary media file not found or already cleaned up.' });
      return;
    }

    const stat = fs.statSync(filePath);
    const totalSize = stat.size;

    // Mode A: Metadata inquiry for chunked downloads (> 32 MB Cloud Run cap protection)
    if (req.query.meta === '1') {
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ok: true,
        jobId: rawJobId,
        size: totalSize,
        fileName: rawFile,
      });
      return;
    }

    // Mode B: Explicit byte-range chunk (`?start=<n>&end=<m>&cleanup=1`)
    if (req.query.start !== undefined && req.query.end !== undefined) {
      const rawStart = Number(req.query.start);
      const rawEnd = Number(req.query.end);
      if (
        !Number.isFinite(rawStart) ||
        !Number.isFinite(rawEnd) ||
        rawStart < 0 ||
        rawStart >= totalSize ||
        rawEnd < rawStart
      ) {
        res.status(416).json({ error: 'Invalid byte range requested.' });
        return;
      }
      const start = Math.floor(rawStart);
      const end = Math.min(
        totalSize - 1,
        Math.floor(rawEnd),
        start + 16 * 1024 * 1024 - 1
      );
      const chunkLen = end - start + 1;

      res.status(200);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', String(chunkLen));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Total-Size', String(totalSize));

      const readStream = fs.createReadStream(filePath, { start, end });
      readStream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      readStream.pipe(res);

      if (req.query.cleanup === '1') {
        res.on('finish', () => {
          setTimeout(() => {
            try {
              fs.rmSync(jobDir, { recursive: true, force: true });
            } catch {
              // ignore
            }
          }, 4000);
        });
      }
      return;
    }

    const ext = path.extname(rawFile).toLowerCase();
    const contentType =
      ext === '.mp3'
        ? 'audio/mpeg'
        : ext === '.webm'
        ? 'video/webm'
        : 'video/mp4';

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(totalSize));

    const stream = fs.createReadStream(filePath);
    stream.pipe(res);

    const cleanup = () => {
      setTimeout(() => {
        try {
          fs.rmSync(jobDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }, 5000);
    };

    res.on('finish', cleanup);
    res.on('close', cleanup);
  });

  // ============================================================================
  // Phase 4: 12MB Chunked Upload & Local Native FFmpeg Audio Extraction
  // ============================================================================
  router.post('/api/media/chunked-upload/init', (req: Request, res: Response) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        fileName?: string;
        fileSize?: number;
        totalParts?: number;
      };
      const meta = createNativeUploadSession({
        fileName: body.fileName,
        fileSize: body.fileSize,
        totalParts: body.totalParts,
      });
      res.json({
        ok: true,
        uploadId: meta.uploadId,
        chunkSizeBytes: NATIVE_UPLOAD_CHUNK_BYTES,
        inputFileName: meta.inputFileName,
      });
    } catch (err: unknown) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to initialize chunked upload.',
      });
    }
  });

  router.post(
    '/api/media/chunked-upload/part',
    express.raw({ type: '*/*', limit: '20mb' }),
    async (req: Request, res: Response) => {
      try {
        const uploadId = String(req.query.uploadId || req.headers['x-upload-id'] || '').trim();
        const partIndex = Number(
          req.query.partIndex ?? req.query.index ?? req.headers['x-part-index'] ?? 0
        );
        const rawOffset = req.query.offset ?? req.headers['x-chunk-offset'];
        const hasOffset = rawOffset !== undefined && String(rawOffset).trim() !== '';
        const offset = hasOffset ? Number(rawOffset) : null;

        const uploadDir = resolveNativeTempSubdir(uploadId);
        if (!uploadDir) {
          res.status(400).json({ error: 'Invalid uploadId format.' });
          return;
        }
        if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex > 20000) {
          res.status(400).json({ error: 'Invalid partIndex parameter.' });
          return;
        }
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          res.status(400).json({ error: 'Empty binary chunk received.' });
          return;
        }

        const sourceInfo = findNativeUploadSource(uploadDir);
        if (!sourceInfo) {
          res.status(404).json({ error: 'Chunked upload session not found or expired.' });
          return;
        }

        await writeNativeUploadChunkPart({
          sourcePath: sourceInfo.sourcePath,
          chunkBuffer: req.body,
          partIndex,
          offset,
        });

        res.json({
          ok: true,
          uploadId,
          partIndex,
          bytesWritten: req.body.length,
        });
      } catch (err: unknown) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to write media upload part.',
        });
      }
    }
  );

  router.post('/api/media/chunked-upload/complete', (req: Request, res: Response) => {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        uploadId?: string;
        expectedSize?: number;
      };
      const uploadId = String(body.uploadId || '').trim();
      const uploadDir = resolveNativeTempSubdir(uploadId);
      if (!uploadDir) {
        res.status(400).json({ error: 'Invalid uploadId format.' });
        return;
      }
      const sourceInfo = findNativeUploadSource(uploadDir);
      if (!sourceInfo) {
        res.status(404).json({ error: 'Uploaded source media not found on server.' });
        return;
      }

      const stat = fs.statSync(sourceInfo.sourcePath);
      const updatedMeta = {
        ...(sourceInfo.meta || {}),
        uploadId,
        inputFileName: sourceInfo.inputFileName,
        completed: true,
        actualSize: stat.size,
        completedAt: Date.now(),
      };
      try {
        fs.writeFileSync(path.join(uploadDir, 'meta.json'), JSON.stringify(updatedMeta), 'utf-8');
      } catch {
        // non-fatal
      }

      res.json({
        ok: true,
        uploadId,
        fileName: sourceInfo.meta?.fileName || sourceInfo.inputFileName,
        inputFileName: sourceInfo.inputFileName,
        sizeBytes: stat.size,
      });
    } catch (err: unknown) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to finalize chunked upload.',
      });
    }
  });

  router.post('/api/media/extract-audio-chunks', async (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      uploadId?: string;
      chunkMinutes?: number;
      chunkDurationSeconds?: number;
    };

    const uploadId = String(body.uploadId || '').trim();
    const uploadDir = resolveNativeTempSubdir(uploadId);
    if (!uploadDir) {
      res.status(400).json({ error: 'Invalid uploadId format.' });
      return;
    }

    const sourceInfo = findNativeUploadSource(uploadDir);
    if (!sourceInfo) {
      res.status(404).json({ error: 'Uploaded media file not found. Please re-upload.' });
      return;
    }

    const rawMinutes = Number(body.chunkMinutes);
    const rawSec = Number(body.chunkDurationSeconds);
    const chunkSeconds =
      Number.isFinite(rawMinutes) && rawMinutes >= 1
        ? Math.max(1, Math.min(15, Math.round(rawMinutes))) * 60
        : Number.isFinite(rawSec) && rawSec >= 60
        ? Math.max(60, Math.min(900, Math.round(rawSec)))
        : 300;

    try {
      const { jobId, chunks } = await runNativeAudioExtractionJob({
        sourcePath: sourceInfo.sourcePath,
        chunkSeconds,
      });

      // Uploaded source video is no longer needed once MP3 chunks have been written
      safeRemoveNativeTempDir(uploadDir);

      res.json({
        ok: true,
        jobId,
        uploadId,
        chunkDurationSeconds: chunkSeconds,
        chunks,
      });
    } catch (err: unknown) {
      safeRemoveNativeTempDir(uploadDir);
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Native FFmpeg audio extraction failed.',
      });
    }
  });

  router.get('/api/media/extract-audio-chunks/:jobId/:index', (req: Request, res: Response) => {
    const jobId = String(req.params.jobId || '').trim();
    const index = Number(req.params.index);
    const jobDir = resolveNativeTempSubdir(jobId);

    if (!jobDir || !Number.isInteger(index) || index < 0 || index > 20000) {
      res.status(400).json({ error: 'Invalid audio chunk request parameters.' });
      return;
    }

    const chunkName = `chunk_${String(index).padStart(3, '0')}.mp3`;
    const chunkPath = path.resolve(jobDir, chunkName);
    if (!chunkPath.startsWith(jobDir + path.sep) || !fs.existsSync(chunkPath)) {
      res.status(404).json({ error: 'Extracted audio chunk not found or already cleaned up.' });
      return;
    }

    const stat = fs.statSync(chunkPath);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Cache-Control', 'no-store');

    const stream = fs.createReadStream(chunkPath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    stream.pipe(res);

    res.on('finish', () => {
      // Keep extracted MP3 files on disk until Groq STT finishes (client DELETE). Early cleanup
      // caused native_disk transcribe to miss chunks → false "quota_paused" after key rotation.
      markNativeAudioChunkDownloaded(jobId, index);
      if (req.query.cleanup === '1') {
        setTimeout(() => safeRemoveNativeTempDir(jobDir), 3000);
      }
    });
  });

  router.delete('/api/media/extract-audio-chunks/:jobId', (req: Request, res: Response) => {
    const jobId = String(req.params.jobId || '').trim();
    const jobDir = resolveNativeTempSubdir(jobId);
    if (jobDir) {
      clearNativeAudioJobTracker(jobId);
      safeRemoveNativeTempDir(jobDir);
    }
    res.json({ ok: true });
  });

  // ============================================================================
  // Method 2: Native FFmpeg (8x–15x Ultra-Fast) Hardsub Video Burn-in Endpoints
  // ============================================================================
  router.post('/api/media/upload-render-source', (req: Request, res: Response) => {
    const { jobId, jobDir } = createTempJobDir('render');

    const rawExt = path.extname(String(req.headers['x-file-name'] || 'input.mp4')) || '.mp4';
    const safeExt = /^\.(mp4|mkv|mov|webm|avi)$/i.test(rawExt) ? rawExt : '.mp4';
    const inputPath = path.join(jobDir, `source_video${safeExt}`);

    const writeStream = fs.createWriteStream(inputPath);
    req.pipe(writeStream);

    writeStream.on('finish', () => {
      res.json({ jobId, inputFileName: `source_video${safeExt}` });
    });

    writeStream.on('error', (err) => {
      res.status(500).json({ error: err.message });
    });
  });

  router.post('/api/media/render-hardsub', async (req: Request, res: Response) => {
    let cleanupUploadDir: string | null = null;
    let renderJobDir: string | null = null;
    let tempBrandingLogoPath: string | null = null;
    let renderSucceeded = false;
    const abortController = new AbortController();
    const handleClientDisconnect = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    req.on('close', handleClientDisconnect);
    req.on('aborted', handleClientDisconnect);
    try {
      const {
        jobId,
        uploadId,
        inputFileName = 'source_video.mp4',
        assContent,
        targetWidth = 1280,
        targetHeight = 720,
        fps = 30,
        crf = 22,
        includeAudio = true,
        startTimeSeconds,
        maxDurationSeconds,
        blurBand,
        mirrorVideo = false,
        videoZoom = 1.0,
        channelBranding,
      } = req.body as {
        jobId?: string;
        uploadId?: string;
        inputFileName?: string;
        assContent?: string;
        targetWidth?: number;
        targetHeight?: number;
        fps?: number;
        crf?: number;
        includeAudio?: boolean;
        startTimeSeconds?: number;
        maxDurationSeconds?: number;
        activeSubtitleIntervals?: Array<{ start: number; end: number }>;
        mirrorVideo?: boolean;
        videoZoom?: number;
        channelBranding?: {
          enableChannelBranding?: boolean;
          channelHandle?: string;
          logoDataUrl?: string | null;
          logoPosition?: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
          logoScalePct?: number;
          logoOpacity?: number;
        };
        blurBand?: {
          enabled: boolean;
          x: number;
          y: number;
          w: number;
          h: number;
          lumaRadius: number;
          bgOpacity?: number;
          maskMode?: 'frosted_blur' | 'solid_bar';
        };
      };

      let cleanJobId = String(jobId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      let jobDir = '';
      let inputVideoPath = '';

      const cleanUploadId = String(uploadId || '').trim();
      if (cleanUploadId) {
        const uploadDir = resolveNativeTempSubdir(cleanUploadId);
        const sourceInfo = uploadDir ? findNativeUploadSource(uploadDir) : null;
        if (!uploadDir || !sourceInfo) {
          res.status(400).json({ error: 'Chunked upload source video not found for Native FFmpeg render.' });
          return;
        }
        const renderJob = createTempJobDir('render');
        cleanJobId = renderJob.jobId;
        jobDir = renderJob.jobId ? renderJob.jobDir : '';
        inputVideoPath = sourceInfo.sourcePath;
        cleanupUploadDir = uploadDir;
      } else {
        jobDir = path.join(TEMP_MEDIA_ROOT, cleanJobId);
        inputVideoPath = path.join(jobDir, path.basename(inputFileName));
        if (!cleanJobId || !fs.existsSync(inputVideoPath)) {
          res.status(400).json({ error: 'Uploaded source video not found for Native FFmpeg render.' });
          return;
        }
      }

      if (typeof assContent !== 'string') {
        res.status(400).json({ error: 'ASS subtitle content must be a string.' });
        return;
      }

      renderJobDir = jobDir;

      const fontsDir = await ensurePadaukFontDir(TEMP_MEDIA_ROOT);
      const outputFileName = 'rendered_hardsub.mp4';
      const outputVideoPath = path.join(jobDir, outputFileName);
      const evenTargetW = Math.max(320, Math.round((Number(targetWidth) || 1280) / 2) * 2);
      const evenTargetH = Math.max(240, Math.round((Number(targetHeight) || 720) / 2) * 2);

      const resolvedBranding = resolveChannelBranding(channelBranding);
      let ffmpegBranding:
        | {
            logoPath?: string;
            logoWidthPx: number;
            logoXExpr: string;
            logoYExpr: string;
            logoOpacity: number;
            brandingAssContent?: string;
          }
        | undefined;

      if (resolvedBranding.isActive) {
        const metrics = computeChannelBrandingMetrics(evenTargetW, evenTargetH, resolvedBranding);
        if (resolvedBranding.logoDataUrl) {
          const match = /^data:image\/(png|webp);base64,([A-Za-z0-9+/=]+)$/i.exec(
            resolvedBranding.logoDataUrl
          );
          if (match) {
            const ext = match[1].toLowerCase() === 'webp' ? 'webp' : 'png';
            const logoBuf = Buffer.from(match[2], 'base64');
            if (logoBuf.length > 0 && logoBuf.length <= 1024 * 1024) {
              tempBrandingLogoPath = path.join(jobDir, `branding_logo.${ext}`);
              fs.writeFileSync(tempBrandingLogoPath, logoBuf);
            }
          }
        }
        const brandingAssContent = resolvedBranding.hasHandle
          ? buildChannelBrandingAssScript(evenTargetW, evenTargetH, resolvedBranding)
          : undefined;
        if (tempBrandingLogoPath || brandingAssContent) {
          ffmpegBranding = {
            logoPath: tempBrandingLogoPath ?? undefined,
            logoWidthPx: metrics.logoW,
            logoXExpr: metrics.logoXExpr,
            logoYExpr: metrics.logoYExpr,
            logoOpacity: resolvedBranding.logoOpacity,
            brandingAssContent,
          };
        }
      }

      // Permanent always-on blur: ignore activeSubtitleIntervals so blur never flickers on/off
      const renderStats = await runNativeFfmpegHardsub({
        inputVideoPath,
        outputVideoPath,
        assContent,
        fontsDir,
        targetWidth: evenTargetW,
        targetHeight: evenTargetH,
        fps: Number(fps) || 30,
        crf: Number(crf) || 22,
        includeAudio: Boolean(includeAudio),
        startTimeSeconds,
        maxDurationSeconds,
        blurBand,
        mirrorVideo: Boolean(mirrorVideo),
        videoZoom:
          typeof videoZoom === 'number' && Number.isFinite(videoZoom)
            ? Math.max(1.0, Math.min(1.5, videoZoom))
            : 1.0,
        activeSubtitleIntervals: undefined,
        branding: ffmpegBranding,
        abortSignal: abortController.signal,
      });

      renderSucceeded = true;
      res.json({
        downloadUrl: `/api/media/download-temp/${encodeURIComponent(
          cleanJobId
        )}/${encodeURIComponent(outputFileName)}`,
        durationElapsedMs: renderStats.durationElapsedMs,
        encoderUsed: renderStats.encoderUsed,
      });
    } catch (err: unknown) {
      if (abortController.signal.aborted) {
        if (!res.headersSent) {
          res.status(499).json({ error: 'Render cancelled by client.' });
        }
        return;
      }
      const msg =
        err instanceof Error && err.message === 'RENDER_ABORTED'
          ? 'Render cancelled by client.'
          : formatFfmpegStderrError(err);
      if (!res.headersSent) {
        res.status(500).json({ error: `Native FFmpeg Render Error: ${msg}` });
      }
    } finally {
      req.off('close', handleClientDisconnect);
      req.off('aborted', handleClientDisconnect);
      if (tempBrandingLogoPath) {
        try {
          if (fs.existsSync(tempBrandingLogoPath)) fs.unlinkSync(tempBrandingLogoPath);
        } catch {
          // ignore
        }
      }
      safeRemoveNativeTempDir(cleanupUploadDir);
      if (renderJobDir && !renderSucceeded) {
        try {
          fs.rmSync(renderJobDir, { recursive: true, force: true });
        } catch {
          // TTL GC will sweep locked dirs on Windows
        }
      }
    }
  });

  router.post('/api/media/extract-vision-frames', async (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      uploadId?: string;
      intervalSec?: number;
      startAfterSec?: number;
      maxWidth?: number;
      maxFrames?: number;
    };

    const uploadId = String(body.uploadId || '').trim();
    const uploadDir = resolveNativeTempSubdir(uploadId);
    if (!uploadDir) {
      res.status(400).json({ error: 'Invalid uploadId format.' });
      return;
    }

    const sourceInfo = findNativeUploadSource(uploadDir);
    if (!sourceInfo) {
      res.status(404).json({ error: 'Uploaded media file not found for Vision frame extraction.' });
      return;
    }

    try {
      const extracted = await extractNativeVisionKeyframes({
        sourcePath: sourceInfo.sourcePath,
        intervalSec: body.intervalSec,
        startAfterSec: body.startAfterSec,
        maxWidth: body.maxWidth,
        maxFrames: body.maxFrames,
      });
      res.json({
        ok: true,
        ...extracted,
      });
    } catch (err: unknown) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Native FFmpeg vision frame extraction failed.',
      });
    } finally {
      safeRemoveNativeTempDir(uploadDir);
    }
  });

  return router;
}
