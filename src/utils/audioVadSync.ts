export type VadSpeakerGender = 'female' | 'male' | 'child' | 'unknown';

export interface RawTranscriptSegment {
  start: number;
  end: number;
  text: string;
  speakerGender?: VadSpeakerGender;
}

export interface VadSnapResult {
  segments: RawTranscriptSegment[];
  totalLines: number;
  snappedLines: number;
  onsetSnapped: number;
  offsetSnapped: number;
  skippedLowContrast: number;
  avgShiftMs: number;
  decodedDurationSec: number | null;
}

export interface VadTimingOptions {
  /** Pre-roll before true speech onset in ms (default: 50ms, range: 0..300) */
  subtitleLeadInMs?: number;
  /** Post-roll hold/linger after speech offset in ms (default: 450ms, range: 100..1200) */
  subtitleLingerMs?: number;
}

const FRAME_DURATION_SEC = 0.01; // 10ms RMS energy frames
// Forward-biased onset search: stops pulling start backward into leading silence/music (-0.12s to +0.90s)
const ONSET_SEARCH_BEFORE_SEC = 0.12;
const ONSET_SEARCH_AFTER_SEC = 0.90;
// Offset search around Whisper end (-0.25s to +0.50s) before applying comfortable linger hold
const OFFSET_SEARCH_BEFORE_SEC = 0.25;
const OFFSET_SEARCH_AFTER_SEC = 0.50;

export const DEFAULT_SUBTITLE_LEAD_IN_MS = 50;
export const DEFAULT_SUBTITLE_LINGER_MS = 450;

const MIN_SEGMENT_GAP_SEC = 0.05; // 50ms overlap guard gap before next spoken subtitle
const MIN_READABLE_DURATION_SEC = 0.70; // minimum readable subtitle duration
const MIN_SPEECH_RMS = 0.0055; // tightened minimum speech RMS to ignore quiet room tone / SFX
const MIN_CONTRAST_RATIO = 1.65; // minimum peak-to-noise-floor ratio to snap safely on noisy/music tracks
const MIN_MEANINGFUL_SHIFT_SEC = 0.02; // 20ms minimum delta to count as a snap

interface AudioContextConstructor {
  new (): AudioContext;
}

function getAudioContextConstructor(): AudioContextConstructor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  return win.AudioContext || win.webkitAudioContext || null;
}

/**
 * Decodes an audio chunk Blob into mono PCM samples and computes smoothed 10ms RMS energy frames.
 */
async function decodeBlobToRmsFrames(
  audioBlob: Blob
): Promise<{ rms: Float32Array; durationSec: number } | null> {
  const AudioCtx = getAudioContextConstructor();
  if (!AudioCtx) return null;

  let ctx: AudioContext | null = null;
  try {
    const arrayBuffer = await audioBlob.arrayBuffer();
    if (arrayBuffer.byteLength === 0) return null;

    ctx = new AudioCtx();
    // Clone buffer because decodeAudioData may detach the underlying ArrayBuffer
    const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    const sampleRate = decoded.sampleRate;
    const totalSamples = decoded.length;
    const numChannels = decoded.numberOfChannels;
    if (sampleRate <= 0 || totalSamples <= 0 || numChannels <= 0) {
      return null;
    }

    const frameSize = Math.max(1, Math.round(sampleRate * FRAME_DURATION_SEC));
    const frameCount = Math.ceil(totalSamples / frameSize);
    const rawRms = new Float32Array(frameCount);

    if (numChannels === 1) {
      const ch0 = decoded.getChannelData(0);
      for (let f = 0; f < frameCount; f++) {
        const startIdx = f * frameSize;
        const endIdx = Math.min(totalSamples, startIdx + frameSize);
        let sumSq = 0;
        for (let i = startIdx; i < endIdx; i++) {
          const s = ch0[i];
          sumSq += s * s;
        }
        rawRms[f] = Math.sqrt(sumSq / Math.max(1, endIdx - startIdx));
      }
    } else {
      const channels: Float32Array[] = [];
      for (let c = 0; c < numChannels; c++) {
        channels.push(decoded.getChannelData(c));
      }
      const invCh = 1 / numChannels;
      for (let f = 0; f < frameCount; f++) {
        const startIdx = f * frameSize;
        const endIdx = Math.min(totalSamples, startIdx + frameSize);
        let sumSq = 0;
        for (let i = startIdx; i < endIdx; i++) {
          let mono = 0;
          for (let c = 0; c < numChannels; c++) {
            mono += channels[c][i];
          }
          mono *= invCh;
          sumSq += mono * mono;
        }
        rawRms[f] = Math.sqrt(sumSq / Math.max(1, endIdx - startIdx));
      }
    }

    // Light 3-frame (30ms) triangular smoothing to suppress clicks while preserving sharp speech onsets
    const smoothed = new Float32Array(frameCount);
    for (let f = 0; f < frameCount; f++) {
      const prev = f > 0 ? rawRms[f - 1] : rawRms[f];
      const curr = rawRms[f];
      const next = f + 1 < frameCount ? rawRms[f + 1] : rawRms[f];
      smoothed[f] = prev * 0.25 + curr * 0.5 + next * 0.25;
    }

    return {
      rms: smoothed,
      durationSec: decoded.duration,
    };
  } catch {
    return null;
  } finally {
    if (ctx) {
      try {
        await ctx.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

function computePercentile(values: Float32Array, startIdx: number, endIdx: number, p: number): number {
  const from = Math.max(0, Math.min(values.length, startIdx));
  const to = Math.max(from, Math.min(values.length, endIdx));
  const len = to - from;
  if (len <= 0) return 0;

  const slice = Array.from(values.subarray(from, to));
  slice.sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(slice.length - 1, Math.floor(p * (slice.length - 1))));
  return slice[idx];
}

function isSustainedSpeechAt(rms: Float32Array, idx: number, threshold: number): boolean {
  const f0 = rms[idx] ?? 0;
  const f1 = rms[Math.min(rms.length - 1, idx + 1)] ?? 0;
  const f2 = rms[Math.min(rms.length - 1, idx + 2)] ?? 0;
  const f3 = rms[Math.min(rms.length - 1, idx + 3)] ?? 0;
  let above = 0;
  if (f0 >= threshold) above++;
  if (f1 >= threshold) above++;
  if (f2 >= threshold) above++;
  if (f3 >= threshold) above++;
  return f0 >= threshold && above >= 3;
}

function isSustainedSilenceBackward(rms: Float32Array, idx: number, threshold: number): boolean {
  const f0 = rms[idx] ?? 0;
  const f1 = rms[Math.max(0, idx - 1)] ?? 0;
  const f2 = rms[Math.max(0, idx - 2)] ?? 0;
  return f0 < threshold && f1 < threshold && f2 < threshold;
}

function isSustainedSilenceForward(rms: Float32Array, idx: number, threshold: number): boolean {
  const f0 = rms[idx] ?? 0;
  const f1 = rms[Math.min(rms.length - 1, idx + 1)] ?? 0;
  const f2 = rms[Math.min(rms.length - 1, idx + 2)] ?? 0;
  const f3 = rms[Math.min(rms.length - 1, idx + 3)] ?? 0;
  return f0 < threshold && f1 < threshold && f2 < threshold && f3 < threshold;
}

/**
 * Pure TypeScript Client-Side VAD (Voice Activity Detection) Waveform Snap Engine.
 *
 * Decodes `audioBlob` to 10ms RMS energy frames, computes an adaptive noise floor
 * (20th percentile RMS), and snaps chunk-local AI timestamps (`segments`) cleanly onto
 * actual speech onset/offset with natural lead-in/tail-out padding and strict overlap/duration guards.
 *
 * Returns segments shifted into the global timeline by `+ chunkOffsetSec`.
 */
export async function snapSegmentsToSpeechVAD(
  audioBlob: Blob,
  segments: RawTranscriptSegment[],
  chunkOffsetSec: number,
  prevGlobalEndSec?: number,
  timingOptions: VadTimingOptions = {}
): Promise<VadSnapResult> {
  const leadInSec =
    Math.max(0, Math.min(300, Math.round(timingOptions.subtitleLeadInMs ?? DEFAULT_SUBTITLE_LEAD_IN_MS))) /
    1000;
  const lingerSec =
    Math.max(100, Math.min(1200, Math.round(timingOptions.subtitleLingerMs ?? DEFAULT_SUBTITLE_LINGER_MS))) /
    1000;

  const cleanSegments: RawTranscriptSegment[] = segments
    .map((s) => {
      const start = Math.max(0, Number(s.start) || 0);
      const end = Math.max(start + 0.15, Number(s.end) || start + 1.5);
      return {
        start,
        end,
        text: (s.text || '').trim(),
        ...(s.speakerGender ? { speakerGender: s.speakerGender } : {}),
      };
    })
    .filter((s) => s.text.length > 0);

  if (cleanSegments.length === 0) {
    return {
      segments: [],
      totalLines: 0,
      snappedLines: 0,
      onsetSnapped: 0,
      offsetSnapped: 0,
      skippedLowContrast: 0,
      avgShiftMs: 0,
      decodedDurationSec: null,
    };
  }

  const fallbackOffsetSegments = (): VadSnapResult => ({
    segments: cleanSegments.map((s, idx) => {
      const nextStart =
        idx + 1 < cleanSegments.length ? cleanSegments[idx + 1].start - MIN_SEGMENT_GAP_SEC : Infinity;
      const heldEnd = Math.min(nextStart, s.end + lingerSec);
      const safeEnd = Math.max(s.start + 0.2, heldEnd);
      return {
        start: Number((s.start + chunkOffsetSec).toFixed(3)),
        end: Number((safeEnd + chunkOffsetSec).toFixed(3)),
        text: s.text,
        ...(s.speakerGender ? { speakerGender: s.speakerGender } : {}),
      };
    }),
    totalLines: cleanSegments.length,
    snappedLines: 0,
    onsetSnapped: 0,
    offsetSnapped: 0,
    skippedLowContrast: 0,
    avgShiftMs: 0,
    decodedDurationSec: null,
  });

  const decoded = await decodeBlobToRmsFrames(audioBlob);
  if (!decoded || decoded.rms.length < 10) {
    return fallbackOffsetSegments();
  }

  const { rms, durationSec } = decoded;
  const maxFrameIdx = rms.length - 1;
  const globalNoiseFloor = computePercentile(rms, 0, rms.length, 0.2);

  const timeToFrame = (sec: number): number =>
    Math.max(0, Math.min(maxFrameIdx, Math.round(sec / FRAME_DURATION_SEC)));
  const frameToTime = (frameIdx: number): number => frameIdx * FRAME_DURATION_SEC;

  const working: Array<{
    start: number;
    end: number;
    origStart: number;
    origEnd: number;
    text: string;
    speakerGender?: VadSpeakerGender;
    onsetAdjusted: boolean;
    offsetAdjusted: boolean;
  }> = cleanSegments.map((s) => ({
    start: s.start,
    end: Math.min(durationSec, s.end),
    origStart: s.start,
    origEnd: Math.min(durationSec, s.end),
    text: s.text,
    ...(s.speakerGender ? { speakerGender: s.speakerGender } : {}),
    onsetAdjusted: false,
    offsetAdjusted: false,
  }));

  let skippedLowContrast = 0;

  // Pass 1: Snap each segment independently within safe local search windows
  for (let i = 0; i < working.length; i++) {
    const seg = working[i];
    const origDur = Math.max(0.2, seg.origEnd - seg.origStart);

    // Local context window (+/- 3.0s) for adaptive noise floor so music swells don't fool onset detection
    const ctxStartFrame = timeToFrame(Math.max(0, seg.origStart - 3.0));
    const ctxEndFrame = timeToFrame(Math.min(durationSec, seg.origEnd + 3.0));
    const localFloor = computePercentile(rms, ctxStartFrame, ctxEndFrame + 1, 0.2);
    const adaptiveFloor = Math.max(1e-6, localFloor * 0.7 + globalNoiseFloor * 0.3);

    // Estimate active speech energy inside the segment (plus slight margin)
    const segStartFrame = timeToFrame(Math.max(0, seg.origStart - 0.2));
    const segEndFrame = timeToFrame(Math.min(durationSec, seg.origEnd + 0.2));
    const localSpeechPeak = computePercentile(rms, segStartFrame, segEndFrame + 1, 0.85);

    const contrastRatio = localSpeechPeak / adaptiveFloor;
    const dynamicRange = localSpeechPeak - adaptiveFloor;

    // Low-contrast / heavy-music / near-silence guard: preserve AI start untouched,
    // but still apply safe linger hold capped before the next spoken subtitle.
    const nextOrigGuard =
      i + 1 < working.length ? working[i + 1].origStart - MIN_SEGMENT_GAP_SEC : durationSec;
    if (localSpeechPeak < MIN_SPEECH_RMS || contrastRatio < MIN_CONTRAST_RATIO || dynamicRange < 0.0028) {
      skippedLowContrast++;
      const gentleLingerEnd = Math.min(durationSec, nextOrigGuard, seg.origEnd + lingerSec);
      if (gentleLingerEnd > seg.end + MIN_MEANINGFUL_SHIFT_SEC) {
        seg.end = gentleLingerEnd;
      }
      continue;
    }

    // Tighter speech-band energy threshold above noise floor so leading room tone / SFX don't trigger early start
    const onsetThreshold = Math.max(
      adaptiveFloor * 1.9,
      adaptiveFloor + dynamicRange * 0.28,
      MIN_SPEECH_RMS * 1.2
    );
    const offsetThreshold = Math.max(
      adaptiveFloor * 1.45,
      adaptiveFloor + dynamicRange * 0.16,
      MIN_SPEECH_RMS * 0.85
    );

    // --- 1. Forward-Biased Speech Onset Trim (-0.12s to +0.90s) ---
    // Whisper frequently includes 0.3–1.0s of leading silence/SFX before the first spoken syllable.
    const prevBound =
      i > 0
        ? working[i - 1].end + MIN_SEGMENT_GAP_SEC
        : typeof prevGlobalEndSec === 'number'
        ? Math.max(0, prevGlobalEndSec - chunkOffsetSec + MIN_SEGMENT_GAP_SEC)
        : 0;
    const onsetMinSec = Math.max(prevBound, seg.origStart - ONSET_SEARCH_BEFORE_SEC);
    const onsetMaxSec = Math.min(seg.origEnd - 0.22, seg.origStart + ONSET_SEARCH_AFTER_SEC);

    if (onsetMaxSec > onsetMinSec) {
      const anchorFrame = timeToFrame(seg.origStart);
      const minFrame = timeToFrame(onsetMinSec);
      const maxFrame = timeToFrame(onsetMaxSec);

      let detectedOnsetFrame: number | null = null;

      if (isSustainedSpeechAt(rms, anchorFrame, onsetThreshold)) {
        // AI start landed inside active voice -> step back at most 0.12s to the clean leading syllable edge
        let f = anchorFrame;
        while (f > minFrame && !isSustainedSilenceBackward(rms, f - 1, offsetThreshold)) {
          f--;
        }
        while (f < anchorFrame && rms[f] < onsetThreshold) {
          f++;
        }
        detectedOnsetFrame = f;
      } else {
        // AI start landed in leading silence/SFX -> scan forward up to +0.90s for true first spoken syllable
        for (let f = anchorFrame; f <= maxFrame; f++) {
          if (isSustainedSpeechAt(rms, f, onsetThreshold)) {
            detectedOnsetFrame = f;
            break;
          }
        }
      }

      if (detectedOnsetFrame !== null) {
        const trueOnsetSec = frameToTime(detectedOnsetFrame);
        const candidateStart = Math.max(prevBound, trueOnsetSec - leadInSec);
        const minAllowedDur = Math.min(MIN_READABLE_DURATION_SEC, origDur);
        // Allow trimming forward as long as speech still has readable span (including linger room)
        const projectedMaxEnd = Math.min(durationSec, nextOrigGuard, seg.origEnd + lingerSec);
        if (projectedMaxEnd - candidateStart >= minAllowedDur) {
          if (Math.abs(candidateStart - seg.origStart) >= MIN_MEANINGFUL_SHIFT_SEC) {
            seg.start = candidateStart;
            seg.onsetAdjusted = true;
          }
        }
      }
    }

    // --- 2. Speech Offset Snap (-0.25s to +0.50s) + Comfortable Linger Hold ---
    const offsetMinSec = Math.max(seg.start + 0.22, seg.origEnd - OFFSET_SEARCH_BEFORE_SEC);
    const offsetSearchMaxSec = Math.min(
      durationSec,
      nextOrigGuard,
      seg.origEnd + OFFSET_SEARCH_AFTER_SEC
    );

    if (offsetSearchMaxSec > offsetMinSec) {
      const anchorFrame = timeToFrame(Math.min(offsetSearchMaxSec, seg.origEnd));
      const minFrame = timeToFrame(offsetMinSec);
      const maxFrame = timeToFrame(offsetSearchMaxSec);

      let detectedOffsetFrame: number | null = null;

      if (rms[anchorFrame] >= offsetThreshold) {
        // Speech is still active at AI end -> walk forward until voice ends
        let f = anchorFrame;
        while (f < maxFrame && !isSustainedSilenceForward(rms, f + 1, offsetThreshold)) {
          f++;
        }
        detectedOffsetFrame = f;
      } else {
        // AI end fell in trailing silence -> walk backward to true last spoken syllable
        for (let f = anchorFrame; f >= minFrame; f--) {
          if (rms[f] >= offsetThreshold) {
            detectedOffsetFrame = f;
            break;
          }
        }
      }

      const trueOffsetSec =
        detectedOffsetFrame !== null ? frameToTime(detectedOffsetFrame) : seg.origEnd;
      const minAllowedDur = Math.min(MIN_READABLE_DURATION_SEC, origDur);
      const maxLingerBound = Math.min(durationSec, nextOrigGuard);
      const candidateEnd = Math.min(
        maxLingerBound,
        Math.max(seg.start + minAllowedDur, trueOffsetSec + lingerSec)
      );
      if (Math.abs(candidateEnd - seg.origEnd) >= MIN_MEANINGFUL_SHIFT_SEC) {
        seg.end = candidateEnd;
        seg.offsetAdjusted = true;
      }
    }
  }

  // Pass 2: Strict 50ms Overlap Guard & Readable Duration Hygiene across neighbors
  // (Ensures linger tails NEVER collide with nextAudioSeg.start - 0.05s)
  for (let i = 0; i < working.length; i++) {
    const curr = working[i];
    const origDur = Math.max(0.2, curr.origEnd - curr.origStart);
    const minDur = Math.min(MIN_READABLE_DURATION_SEC, origDur);

    if (i === 0 && typeof prevGlobalEndSec === 'number') {
      const minStartLocal = Math.max(0, prevGlobalEndSec - chunkOffsetSec + MIN_SEGMENT_GAP_SEC);
      if (curr.start < minStartLocal) {
        curr.start = minStartLocal;
      }
    }

    if (i > 0) {
      const prev = working[i - 1];
      const maxAllowedPrevEnd = curr.start - MIN_SEGMENT_GAP_SEC;
      if (prev.end > maxAllowedPrevEnd) {
        // Trim previous segment's linger tail first so curr's true speech onset stays exact!
        if (maxAllowedPrevEnd >= prev.start + 0.3) {
          prev.end = maxAllowedPrevEnd;
        } else {
          const mid = (prev.end + curr.start) / 2;
          prev.end = Math.max(prev.start + 0.25, mid - MIN_SEGMENT_GAP_SEC / 2);
          curr.start = Math.max(curr.start, prev.end + MIN_SEGMENT_GAP_SEC);
        }
      }
    }

    if (curr.end - curr.start < minDur) {
      const maxAllowableEnd =
        i + 1 < working.length
          ? Math.max(curr.start + 0.25, working[i + 1].start - MIN_SEGMENT_GAP_SEC)
          : durationSec;
      curr.end = Math.min(maxAllowableEnd, curr.start + minDur);
    }

    if (curr.end <= curr.start + 0.1) {
      curr.end = Math.min(durationSec, curr.start + Math.max(0.25, origDur));
    }
  }

  // Compute summary stats and apply exact chunkOffsetSec into global timeline
  let snappedLines = 0;
  let onsetSnapped = 0;
  let offsetSnapped = 0;
  let totalShiftSec = 0;
  let shiftSamples = 0;

  const finalSegments: RawTranscriptSegment[] = working.map((seg) => {
    const startDelta = Math.abs(seg.start - seg.origStart);
    const endDelta = Math.abs(seg.end - seg.origEnd);
    const didOnset = seg.onsetAdjusted && startDelta >= MIN_MEANINGFUL_SHIFT_SEC;
    const didOffset = seg.offsetAdjusted && endDelta >= MIN_MEANINGFUL_SHIFT_SEC;

    if (didOnset) {
      onsetSnapped++;
      totalShiftSec += startDelta;
      shiftSamples++;
    }
    if (didOffset) {
      offsetSnapped++;
      totalShiftSec += endDelta;
      shiftSamples++;
    }
    if (didOnset || didOffset) {
      snappedLines++;
    }

    const globalStart = Number(Math.max(0, seg.start + chunkOffsetSec).toFixed(3));
    const globalEnd = Number(Math.max(globalStart + 0.15, seg.end + chunkOffsetSec).toFixed(3));
    return {
      start: globalStart,
      end: globalEnd,
      text: seg.text,
      ...(seg.speakerGender ? { speakerGender: seg.speakerGender } : {}),
    };
  });

  const avgShiftMs = shiftSamples > 0 ? Math.round((totalShiftSec / shiftSamples) * 1000) : 0;

  return {
    segments: finalSegments,
    totalLines: finalSegments.length,
    snappedLines,
    onsetSnapped,
    offsetSnapped,
    skippedLowContrast,
    avgShiftMs,
    decodedDurationSec: Number(durationSec.toFixed(3)),
  };
}
