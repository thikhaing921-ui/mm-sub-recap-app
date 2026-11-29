import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, ImageIcon, Loader2, RefreshCw, Scan } from 'lucide-react';
import type {
  MasterPromoLock,
  PromoKitResult,
  ProjectSourceMetadata,
  UILanguage,
} from '../types/subtitle';
import {
  COVER_ACCENT_HEX,
  type CoverAccentPreset,
  type CoverAspectRatio,
  type ExtractedCoverFrame,
  type VerticalFramingMode,
  buildCoverDownloadFilename,
  buildThumbnailProxyUrl,
  downloadCoverPng,
  extractVideoFramesAtTimestamps,
  loadImageFromDataUrl,
  loadProxiedCoverImage,
  renderCoverPhotoCanvas,
} from '../utils/coverCanvasRenderer';

type CoverSourceMode = 'link' | 'custom' | 'frame';

type FrameSlot = ExtractedCoverFrame & { slot: 'a' | 'b' | 'c' | 'custom' };

interface CoverPhotoStudioProps {
  uiLanguage: UILanguage;
  projectTitle: string;
  /** Stable scope key (e.g. active project id) — resets local cover UI on switch */
  projectScopeKey: string;
  mediaFile: File | null;
  promoKit: PromoKitResult | null;
  sourceMetadata?: ProjectSourceMetadata;
  masterPromoLock?: MasterPromoLock;
  partNumber?: number;
  onUpdateSourceMetadata?: (patch: Partial<ProjectSourceMetadata>) => void;
  getPreviewCurrentTime?: () => number;
  onSeekPreview?: (sec: number) => void;
}

export const CoverPhotoStudio: React.FC<CoverPhotoStudioProps> = ({
  uiLanguage,
  projectTitle,
  projectScopeKey,
  mediaFile,
  promoKit,
  sourceMetadata,
  masterPromoLock,
  partNumber,
  onUpdateSourceMetadata,
  getPreviewCurrentTime,
  onSeekPreview,
}) => {
  const isMy = uiLanguage === 'my';
  const isVideo = Boolean(mediaFile && mediaFile.type.startsWith('video/'));
  const hasLinkThumb = Boolean(sourceMetadata?.originalThumbnailUrl?.trim());

  const defaultHeadline =
    masterPromoLock?.coverHeadline ||
    promoKit?.viralStyle?.coverHeadline ||
    promoKit?.coverHeadline ||
    '';

  const [frames, setFrames] = useState<FrameSlot[]>([]);
  const [customFrame, setCustomFrame] = useState<ExtractedCoverFrame | null>(null);
  const [selectedKey, setSelectedKey] = useState<string>('a');
  const [isExtracting, setIsExtracting] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [extractError, setExtractError] = useState<string | null>(null);

  const [aspectRatio, setAspectRatio] = useState<CoverAspectRatio>('16:9');
  const [verticalMode, setVerticalMode] = useState<VerticalFramingMode>('blur-backdrop');
  const [coverSourceMode, setCoverSourceMode] = useState<CoverSourceMode>(() =>
    hasLinkThumb ? 'link' : 'frame'
  );
  const [linkImage, setLinkImage] = useState<HTMLImageElement | null>(null);
  const [linkLoadError, setLinkLoadError] = useState<string | null>(null);
  const [customLinkImage, setCustomLinkImage] = useState<HTMLImageElement | null>(null);
  const [headline, setHeadline] = useState(defaultHeadline);
  const [badgeText, setBadgeText] = useState(
    partNumber && partNumber >= 1 ? `အပိုင်း ${partNumber}` : ''
  );
  const [accent, setAccent] = useState<CoverAccentPreset>('gold');

  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewDebounceRef = useRef<number | null>(null);
  const extractGenRef = useRef(0);
  const extractAbortRef = useRef<AbortController | null>(null);

  const mediaScopeKey = mediaFile
    ? `${mediaFile.name}|${mediaFile.size}|${mediaFile.lastModified}`
    : '';

  useEffect(() => {
    extractAbortRef.current?.abort();
    extractAbortRef.current = null;
    extractGenRef.current += 1;
    setFrames([]);
    setCustomFrame(null);
    setSelectedKey('a');
    setExtractError(null);
    setHeadline(
      masterPromoLock?.coverHeadline ||
        promoKit?.viralStyle?.coverHeadline ||
        promoKit?.coverHeadline ||
        ''
    );
    setBadgeText(partNumber && partNumber >= 1 ? `အပိုင်း ${partNumber}` : '');
    setCoverSourceMode(hasLinkThumb ? 'link' : 'frame');
    setLinkImage(null);
    setCustomLinkImage(null);
    setLinkLoadError(null);
    setAspectRatio('16:9');
    setVerticalMode('blur-backdrop');
    setAccent('gold');
  }, [
    projectScopeKey,
    mediaScopeKey,
    promoKit?.generatedAt,
    promoKit?.coverHeadline,
    promoKit?.viralStyle?.coverHeadline,
    masterPromoLock?.coverHeadline,
    partNumber,
    hasLinkThumb,
  ]);

  useEffect(() => {
    const thumb = sourceMetadata?.originalThumbnailUrl?.trim();
    if (!thumb) {
      setLinkImage(null);
      return;
    }
    let cancelled = false;
    const proxyUrl = buildThumbnailProxyUrl(thumb, sourceMetadata?.sourceUrl);
    void loadProxiedCoverImage(proxyUrl)
      .then((img) => {
        if (!cancelled) {
          setLinkImage(img);
          setLinkLoadError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLinkImage(null);
          setLinkLoadError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [sourceMetadata?.originalThumbnailUrl, sourceMetadata?.sourceUrl]);

  useEffect(() => {
    const custom = sourceMetadata?.customCoverDataUrl?.trim();
    if (!custom) {
      setCustomLinkImage(null);
      return;
    }
    let cancelled = false;
    void loadImageFromDataUrl(custom)
      .then((img) => {
        if (!cancelled) setCustomLinkImage(img);
      })
      .catch(() => {
        if (!cancelled) setCustomLinkImage(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sourceMetadata?.customCoverDataUrl]);

  useEffect(() => {
    return () => {
      extractAbortRef.current?.abort();
    };
  }, []);

  const runExtraction = useCallback(async () => {
    if (!mediaFile || !isVideo) return;
    extractAbortRef.current?.abort();
    const controller = new AbortController();
    extractAbortRef.current = controller;
    const gen = ++extractGenRef.current;

    setIsExtracting(true);
    setExtractError(null);
    try {
      const ts = promoKit?.bestCoverTimestampsSec;
      const extracted = await extractVideoFramesAtTimestamps(mediaFile, ts, {
        signal: controller.signal,
      });
      if (gen !== extractGenRef.current) return;
      const slots: FrameSlot[] = extracted.map((f, i) => ({
        ...f,
        slot: (['a', 'b', 'c'] as const)[i] || 'c',
      }));
      setFrames(slots);
      setSelectedKey('a');
    } catch (err) {
      if (gen !== extractGenRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (controller.signal.aborted || msg === 'Aborted') return;
      setExtractError(msg);
    } finally {
      if (gen === extractGenRef.current) {
        setIsExtracting(false);
      }
    }
  }, [isVideo, mediaFile, promoKit?.bestCoverTimestampsSec]);

  useEffect(() => {
    if (!isVideo || !mediaFile) return;
    void runExtraction();
  }, [isVideo, mediaFile, promoKit?.generatedAt, runExtraction]);

  const allFrames = useMemo(() => {
    const list = [...frames];
    if (customFrame) {
      list.push({ ...customFrame, slot: 'custom' });
    }
    return list;
  }, [frames, customFrame]);

  const selectedFrame = useMemo(() => {
    if (selectedKey === 'custom' && customFrame) {
      return { ...customFrame, slot: 'custom' as const };
    }
    const found = frames.find((f) => f.slot === selectedKey);
    return found || frames[0] || customFrame;
  }, [customFrame, frames, selectedKey]);

  const resolveCoverSourceImage = useCallback(async (): Promise<HTMLImageElement | null> => {
    if (coverSourceMode === 'link' && linkImage) return linkImage;
    if (coverSourceMode === 'custom' && customLinkImage) return customLinkImage;
    if (coverSourceMode === 'frame' && selectedFrame?.dataUrl) {
      return loadImageFromDataUrl(selectedFrame.dataUrl);
    }
    return null;
  }, [coverSourceMode, customLinkImage, linkImage, selectedFrame?.dataUrl]);

  const updatePreview = useCallback(async () => {
    if (!previewCanvasRef.current) return;
    try {
      const img = await resolveCoverSourceImage();
      if (!img) return;
      const rendered = renderCoverPhotoCanvas({
        sourceImage: img,
        aspectRatio,
        verticalMode: aspectRatio === '9:16' ? verticalMode : undefined,
        headline:
          headline.trim() ||
          masterPromoLock?.coverHeadline ||
          promoKit?.viralStyle?.coverHeadline ||
          promoKit?.coverHeadline ||
          projectTitle,
        badgeText,
        accentHex: COVER_ACCENT_HEX[accent],
      });
      const preview = previewCanvasRef.current;
      const ctx = preview.getContext('2d');
      if (!ctx) return;
      preview.width = rendered.width;
      preview.height = rendered.height;
      ctx.drawImage(rendered, 0, 0);
    } catch {
      // preview best-effort
    }
  }, [
    accent,
    aspectRatio,
    badgeText,
    headline,
    projectTitle,
    promoKit?.coverHeadline,
    promoKit?.viralStyle?.coverHeadline,
    masterPromoLock?.coverHeadline,
    resolveCoverSourceImage,
    verticalMode,
  ]);

  useEffect(() => {
    if (previewDebounceRef.current) {
      window.clearTimeout(previewDebounceRef.current);
    }
    previewDebounceRef.current = window.setTimeout(() => {
      void updatePreview();
    }, 100);
    return () => {
      if (previewDebounceRef.current) {
        window.clearTimeout(previewDebounceRef.current);
      }
    };
  }, [updatePreview]);

  const handleCaptureCurrent = useCallback(async () => {
    if (!mediaFile || !isVideo) return;
    const t = getPreviewCurrentTime?.() ?? 0;
    extractAbortRef.current?.abort();
    const controller = new AbortController();
    extractAbortRef.current = controller;
    const gen = ++extractGenRef.current;

    setIsExtracting(true);
    setExtractError(null);
    try {
      const extracted = await extractVideoFramesAtTimestamps(mediaFile, [Math.max(0, t)], {
        signal: controller.signal,
      });
      if (gen !== extractGenRef.current) return;
      if (extracted[0]) {
        setCustomFrame(extracted[0]);
        setSelectedKey('custom');
      }
    } catch (err) {
      if (gen !== extractGenRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (controller.signal.aborted || msg === 'Aborted') return;
      setExtractError(msg);
    } finally {
      if (gen === extractGenRef.current) {
        setIsExtracting(false);
      }
    }
  }, [getPreviewCurrentTime, isVideo, mediaFile]);

  const handleDownload = useCallback(async () => {
    setIsDownloading(true);
    try {
      const img = await resolveCoverSourceImage();
      if (!img) return;
      const rendered = renderCoverPhotoCanvas({
        sourceImage: img,
        aspectRatio,
        verticalMode: aspectRatio === '9:16' ? verticalMode : undefined,
        headline:
          headline.trim() ||
          masterPromoLock?.coverHeadline ||
          promoKit?.viralStyle?.coverHeadline ||
          promoKit?.coverHeadline ||
          projectTitle,
        badgeText,
        accentHex: COVER_ACCENT_HEX[accent],
      });
      downloadCoverPng(rendered, buildCoverDownloadFilename(projectTitle, aspectRatio));
    } finally {
      setIsDownloading(false);
    }
  }, [
    accent,
    aspectRatio,
    badgeText,
    headline,
    projectTitle,
    promoKit?.coverHeadline,
    promoKit?.viralStyle?.coverHeadline,
    masterPromoLock?.coverHeadline,
    resolveCoverSourceImage,
    verticalMode,
  ]);

  const rawDownloadUrl =
    sourceMetadata?.originalThumbnailUrl?.trim() && sourceMetadata?.sourceUrl
      ? buildThumbnailProxyUrl(
          sourceMetadata.originalThumbnailUrl,
          sourceMetadata.sourceUrl,
          true
        )
      : sourceMetadata?.originalThumbnailUrl?.trim()
      ? buildThumbnailProxyUrl(sourceMetadata.originalThumbnailUrl, undefined, true)
      : '';

  if (!mediaFile && !hasLinkThumb && !sourceMetadata?.customCoverDataUrl) {
    return null;
  }

  return (
    <div className="rounded-lg border border-indigo-500/30 bg-slate-950/70 p-3 space-y-3 mt-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-bold text-indigo-200 font-myanmar">
          <ImageIcon className="w-3.5 h-3.5" />
          <span>{isMy ? 'Smart Cover Photo Studio' : 'Smart Cover Photo Studio'}</span>
        </div>
        <div className="flex flex-wrap gap-1">
          {hasLinkThumb && (
            <button
              type="button"
              onClick={() => setCoverSourceMode('link')}
              className={`px-2 py-1 rounded-md text-[10px] border font-myanmar cursor-pointer ${
                coverSourceMode === 'link'
                  ? 'bg-indigo-600 text-white border-indigo-500'
                  : 'bg-slate-900 text-slate-300 border-slate-700'
              }`}
            >
              {isMy ? 'မူရင်း Link Cover' : 'Original link cover'}
            </button>
          )}
          <button
            type="button"
            onClick={() => setCoverSourceMode('custom')}
            className={`px-2 py-1 rounded-md text-[10px] border font-myanmar cursor-pointer ${
              coverSourceMode === 'custom'
                ? 'bg-indigo-600 text-white border-indigo-500'
                : 'bg-slate-900 text-slate-300 border-slate-700'
            }`}
          >
            {isMy ? 'ကိုယ်တိုင်ပြင်ထားသောပုံ' : 'Custom upload'}
          </button>
          {isVideo && (
            <button
              type="button"
              onClick={() => setCoverSourceMode('frame')}
              className={`px-2 py-1 rounded-md text-[10px] border font-myanmar cursor-pointer ${
                coverSourceMode === 'frame'
                  ? 'bg-indigo-600 text-white border-indigo-500'
                  : 'bg-slate-900 text-slate-300 border-slate-700'
              }`}
            >
              {isMy ? 'Video Frame' : 'Video frame'}
            </button>
          )}
        </div>
        {isVideo && (
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            disabled={isExtracting}
            onClick={() => void handleCaptureCurrent()}
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-md text-[10px] font-semibold bg-slate-900 border border-slate-700 text-slate-200 hover:bg-slate-800 disabled:opacity-45 cursor-pointer font-myanmar"
          >
            {isExtracting ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Scan className="w-3 h-3" />
            )}
            <span>{isMy ? 'လက်ရှိ Video အချိန်မှ ဖရိမ်ယူမည်' : 'Capture current frame'}</span>
          </button>
          <button
            type="button"
            disabled={isExtracting}
            onClick={() => void runExtraction()}
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-md text-[10px] font-semibold bg-slate-900 border border-slate-700 text-slate-200 hover:bg-slate-800 disabled:opacity-45 cursor-pointer font-myanmar"
          >
            <RefreshCw className={`w-3 h-3 ${isExtracting ? 'animate-spin' : ''}`} />
            <span>{isMy ? 'ဖရိမ်များ ပြန်ထုတ်မည်' : 'Refresh frames'}</span>
          </button>
        </div>
        )}
      </div>

      {coverSourceMode === 'custom' && (
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1 px-2 py-1.5 rounded-md text-[10px] font-semibold bg-slate-900 border border-slate-700 text-slate-200 cursor-pointer font-myanmar">
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = () => {
                  const dataUrl = typeof reader.result === 'string' ? reader.result : '';
                  if (dataUrl) onUpdateSourceMetadata?.({ customCoverDataUrl: dataUrl });
                };
                reader.readAsDataURL(file);
              }}
            />
            <span>{isMy ? '.png / .jpg တင်ရန်' : 'Upload image'}</span>
          </label>
        </div>
      )}

      {coverSourceMode === 'link' && hasLinkThumb && (
        <div className="flex flex-wrap items-center gap-2 text-[10px]">
          {linkLoadError && (
            <span className="text-rose-300 font-myanmar">{linkLoadError}</span>
          )}
          {rawDownloadUrl && (
            <a
              href={rawDownloadUrl}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-slate-900 border border-slate-700 text-emerald-300 hover:text-emerald-200 font-myanmar"
            >
              <Download className="w-3 h-3" />
              {isMy ? '⬇️ မူရင်းပုံအစိမ်း ဒေါင်းမည်' : 'Download raw cover'}
            </a>
          )}
        </div>
      )}

      {extractError && (
        <p className="text-[10px] text-rose-300 font-myanmar">{extractError}</p>
      )}

      {coverSourceMode === 'frame' && isVideo && (
      <div className="grid grid-cols-4 gap-1.5">
        {allFrames.map((frame) => {
          const key = frame.slot;
          const isSelected = selectedKey === key;
          return (
            <button
              key={`${key}-${frame.timestampSec}`}
              type="button"
              onClick={() => {
                setSelectedKey(key);
                onSeekPreview?.(frame.timestampSec);
              }}
              className={`relative rounded-lg overflow-hidden border-2 aspect-video bg-black ${
                isSelected ? 'border-fuchsia-400' : 'border-slate-800'
              } cursor-pointer`}
            >
              <img src={frame.dataUrl} alt="" className="w-full h-full object-cover" />
              <span className="absolute bottom-0.5 right-0.5 text-[9px] px-1 py-0.5 rounded bg-black/70 text-white font-mono">
                {key === 'custom' ? (isMy ? 'စိတ်' : 'Custom') : key.toUpperCase()}
              </span>
            </button>
          );
        })}
        {isExtracting && frames.length === 0 && (
          <div className="col-span-4 flex items-center justify-center py-6 text-slate-400 text-xs gap-2">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span className="font-myanmar">{isMy ? 'ဖရိမ်ထုတ်နေသည်…' : 'Extracting frames…'}</span>
          </div>
        )}
      </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="text-[10px] text-slate-400 font-myanmar block mb-1">
            {isMy ? 'Aspect Ratio' : 'Aspect Ratio'}
          </label>
          <div className="flex gap-1">
            <button
              type="button"
              onClick={() => setAspectRatio('16:9')}
              className={`flex-1 text-[10px] py-1.5 rounded-md border font-myanmar cursor-pointer ${
                aspectRatio === '16:9'
                  ? 'bg-indigo-600 text-white border-indigo-500'
                  : 'bg-slate-900 text-slate-300 border-slate-700'
              }`}
            >
              16:9 (Facebook)
            </button>
            <button
              type="button"
              onClick={() => setAspectRatio('9:16')}
              className={`flex-1 text-[10px] py-1.5 rounded-md border font-myanmar cursor-pointer ${
                aspectRatio === '9:16'
                  ? 'bg-indigo-600 text-white border-indigo-500'
                  : 'bg-slate-900 text-slate-300 border-slate-700'
              }`}
            >
              9:16 (TikTok)
            </button>
          </div>
        </div>
        {aspectRatio === '9:16' && (
          <div>
            <label className="text-[10px] text-slate-400 font-myanmar block mb-1">9:16 framing</label>
            <div className="flex gap-1">
              <button
                type="button"
                onClick={() => setVerticalMode('blur-backdrop')}
                className={`flex-1 text-[10px] py-1.5 rounded-md border font-myanmar cursor-pointer ${
                  verticalMode === 'blur-backdrop'
                    ? 'bg-slate-800 text-white border-slate-600'
                    : 'bg-slate-900 text-slate-300 border-slate-700'
                }`}
              >
                Blur Backdrop
              </button>
              <button
                type="button"
                onClick={() => setVerticalMode('full-crop')}
                className={`flex-1 text-[10px] py-1.5 rounded-md border font-myanmar cursor-pointer ${
                  verticalMode === 'full-crop'
                    ? 'bg-slate-800 text-white border-slate-600'
                    : 'bg-slate-900 text-slate-300 border-slate-700'
                }`}
              >
                Full Crop
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="space-y-2">
        <div>
          <label className="text-[10px] text-slate-400 font-myanmar block mb-1">
            {isMy ? 'Cover ခေါင်းစဉ်စာသား' : 'Cover headline'}
          </label>
          <input
            type="text"
            value={headline}
            onChange={(e) => setHeadline(e.target.value)}
            className="w-full text-xs px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-slate-100 font-myanmar"
          />
        </div>
        <div>
          <label className="text-[10px] text-slate-400 font-myanmar block mb-1">
            {isMy ? 'Episode Badge' : 'Episode badge'}
          </label>
          <input
            type="text"
            value={badgeText}
            onChange={(e) => setBadgeText(e.target.value)}
            placeholder={isMy ? 'အပိုင်း ၁' : 'Episode 1'}
            className="w-full text-xs px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-slate-100 font-myanmar"
          />
        </div>
        <div>
          <span className="text-[10px] text-slate-400 font-myanmar block mb-1">Text color</span>
          <div className="flex gap-2">
            {(['gold', 'white', 'crimson'] as CoverAccentPreset[]).map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setAccent(preset)}
                className={`w-8 h-8 rounded-full border-2 cursor-pointer ${
                  accent === preset ? 'border-white scale-110' : 'border-slate-600'
                }`}
                style={{ backgroundColor: COVER_ACCENT_HEX[preset] }}
                title={preset}
              />
            ))}
          </div>
        </div>
      </div>

      <div className="rounded-lg border border-slate-800 bg-black/40 p-2 flex justify-center">
        <canvas ref={previewCanvasRef} className="max-w-full h-auto rounded-md" />
      </div>

      <button
        type="button"
        disabled={isDownloading}
        onClick={() => void handleDownload()}
        className="w-full inline-flex items-center justify-center gap-2 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold disabled:opacity-45 cursor-pointer font-myanmar"
      >
        {isDownloading ? (
          <Loader2 className="w-4 h-4 animate-spin" />
        ) : (
          <Download className="w-4 h-4" />
        )}
        <span>{isMy ? '📥 Cover Photo ဒေါင်းလုဒ်ဆွဲမည် (HD PNG)' : 'Download HD Cover PNG'}</span>
      </button>
    </div>
  );
};