/**
 * Core Smart Sync, V2 Full-Coverage Midpoint Boundary, Burmese Numeral,
 * Foreign-Script Sanitizer, and Frame Layout Engine
 * Referenced & upgraded from https://github.com/tharlaimar/recap-en-to-mm
 */

export type OutputRatio = '16:9' | '9:16' | '1:1' | 'Original';
export type FrameFillMode = 'blur' | 'black' | 'crop';
export type EdgeVoiceId = 'my-MM-ThihaNeural' | 'my-MM-NilarNeural';

export interface BlurBox {
  id: string;
  x: number; // 0..1 normalized center X
  y: number; // 0..1 normalized center Y
  w: number; // 0..1 normalized width
  h: number; // 0..1 normalized height
  label?: string;
}

export type ExportResolution = '1080p' | '720p';
export type SubtitleSize = 'S' | 'M' | 'L';
export type SubtitleStyle = 'outline' | 'box';
export type LogoCorner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | 'custom';
export type StoryShotType = 'wide' | 'medium' | 'close-up';
export type StoryCameraMotion = 'zoom-in' | 'zoom-out' | 'pan-left' | 'pan-right';

export interface StoryBibleCharacter {
  id: string;
  name: string;
  age: string;
  visualDescription: string; // face, hair, clothes, colours
}

export interface StoryBible {
  characters: StoryBibleCharacter[];
  locations: string[];
  era: string;
  globalStyleLine: string;
  summary?: string;
}

export interface ProductionOverlays {
  zoomFactor: number; // 1.00 .. 1.25
  mirrorVideo: boolean; // Horizontal flip left <-> right
  voiceVolumePercent: number; // 50 .. 300%
  shortPauses: boolean; // ~0.25s between lines instead of ~1.0s
  outputRatio: OutputRatio;
  frameFill: FrameFillMode;
  blurStrength: number; // default 18
  blurBoxes: BlurBox[];
  titleText: string;
  titleSize: number; // 24 .. 96
  titlePos: [number, number]; // [x, y] in 0..1
  logoEnabled: boolean;
  logoTextOrUrl: string;
  logoPos: [number, number]; // [x, y] in 0..1
  logoWidthFrac: number; // 0.06 .. 0.35
  logoOpacity: number; // 0.10 .. 1.00
  logoImageDataUrl?: string; // Uploaded transparent PNG channel logo
  logoCorner?: LogoCorner;
  extraText: string;
  extraTextSize: number; // 18 .. 84
  extraTextOpacity: number; // 0.10 .. 1.00
  extraTextPos: [number, number]; // [x, y] in 0..1
  episodeSplitMinutes: number; // 0 = single video, or e.g. 12 min per episode
  currentEpisodeIndex: number; // 1-indexed
  exportResolution?: ExportResolution; // default '1080p'
  subtitleSize?: SubtitleSize; // 'S' | 'M' | 'L' (default 'M')
  subtitleStyle?: SubtitleStyle; // 'outline' | 'box' (default 'outline')
  introCardEnabled?: boolean; // Optional 3-second intro title card
  outroCardEnabled?: boolean; // Optional 2-second outro card
  outroSubscribeText?: string; // Editable Subscribe CTA text on outro card
  duckOriginalAudio?: boolean; // Duck source video audio to ~10% under narration
  bgmVolumePercent?: number; // Background music volume (0..100)
  bgmFadeEnabled?: boolean; // Smooth BGM fade in/out
}

export interface StoryContextMemory {
  characters: string[];
  relationships: string[];
  places: string[];
  terms: string[];
  plot_state: string[];
  name_consistency: string[];
  unresolved: string[];
}

export interface AtomicSyncUnit {
  id: number;
  start: number; // raw speech start (seconds)
  end: number; // raw speech end (seconds)
  video_start: number; // V2 midpoint-assigned video window start
  video_end: number; // V2 midpoint-assigned video window end
  source_text: string; // English narrator line or story excerpt
  translation: string; // Spoken Burmese narrator translation / story narration
  ttsDuration: number; // Effective Burmese voice clip duration after any rate boost (seconds)
  rawTtsDuration?: number; // Unboosted measured WAV duration (seconds)
  ttsRatePercent?: number; // Per-line TTS rate boost (0..25%)
  fitStatus?: 'OK' | 'LONG'; // Fit badge: OK when ttsDuration <= clipWindow * 1.10
  speedFactor: number; // Clamped video playback speed (e.g., 0.95x .. 1.10x in Recap mode)
  frameCount30fps: number; // Exact cumulative 30fps frame count for zero drift
  syncDriftMs: number; // Sub-frame drift in ms (always within +/- 16.7ms)
  syncAction: 'SLOW_VIDEO' | 'SPEED_UP_VIDEO' | 'TRIM_TAIL_1.25X_CAP' | 'FREEZE_HOLD' | 'EXACT_LOCK';
  auditStatus?: 'VERIFIED' | 'REPAIRED' | 'PENDING' | 'FOREIGN_SCRIPT_CLEANED';
  auditNote?: string;
  audioDataUrl?: string;
  imageUrl?: string; // Optional scene image for Ken Burns photo montage (My Script / Story Studio)
  pinnedTimestamp?: boolean; // True when user pinned [mm:ss] in My Script mode
  imagePrompt?: string; // Story Studio English visual prompt (style + fixed character specs)
  shotType?: StoryShotType; // wide | medium | close-up
  motion?: StoryCameraMotion; // zoom-in | zoom-out | pan-left | pan-right
  charactersPresent?: string[]; // Character names in this scene for reference-image consistency
  imageStatus?: 'idle' | 'generating' | 'done' | 'error' | 'placeholder';
  imageError?: string;
  imageErrorMm?: string;
  veoClipUrl?: string; // Optional Veo animated MP4 blob URL for this scene
}

const MY_DIGITS_MAP: Record<string, string> = {
  '0': '၀',
  '1': '၁',
  '2': '၂',
  '3': '၃',
  '4': '၄',
  '5': '၅',
  '6': '၆',
  '7': '၇',
  '8': '၈',
  '9': '၉',
};

/**
 * Converts Western digits to Myanmar Unicode digits (e.g., 12 -> ၁၂)
 * Ported from services/text_overlay_service.py mm_number()
 */
export function mmNumber(n: number | string): string {
  return String(n).replace(/[0-9]/g, (d) => MY_DIGITS_MAP[d] ?? d);
}

export function sanitizeFileSlug(raw: string, fallback = 'story'): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, '')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (cleaned || fallback).slice(0, 48);
}

export function buildEpisodeMp4FileName(params: {
  seriesTitle?: string;
  episodeNumber: number;
  episodeTitle?: string;
}): string {
  const seriesSlug = sanitizeFileSlug(params.seriesTitle || 'Series', 'Series');
  const epTag = `EP${String(Math.max(1, params.episodeNumber)).padStart(2, '0')}`;
  const titleSlug = sanitizeFileSlug(params.episodeTitle || epTag, epTag);
  return `${seriesSlug}_${epTag}_${titleSlug}.mp4`;
}

/**
 * Formats seconds into HH:MM:SS.mmm (ported from recap_planner.py _fmt_ts)
 */
export function formatTimestampMs(seconds: number): string {
  const msTotal = Math.max(0, Math.round(Number(seconds || 0) * 1000));
  const h = Math.floor(msTotal / 3_600_000);
  const rem1 = msTotal % 3_600_000;
  const m = Math.floor(rem1 / 60_000);
  const rem2 = rem1 % 60_000;
  const s = Math.floor(rem2 / 1000);
  const ms = rem2 % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

export function formatShortTime(seconds: number): string {
  const sec = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Calculates dB gain from percentage (50% .. 300%)
 * Ported from controller.py _voice_volume_changed
 */
export function volumePercentToDb(percent: number): string {
  const clamped = Math.max(50, Math.min(300, Math.round(percent / 5) * 5));
  const db = 20 * Math.log10(clamped / 100.0);
  return `${clamped}% (${db >= 0 ? '+' : ''}${db.toFixed(1)}dB)`;
}

/**
 * Output Canvas dimensions calculator ported from app/core.py output_canvas()
 */
export function getOutputCanvasSize(
  ratio: OutputRatio,
  sourceWidth = 1920,
  sourceHeight = 1080,
  resolution: ExportResolution = '1080p'
): [number, number] {
  const is720 = resolution === '720p';
  if (ratio === '16:9') return is720 ? [1280, 720] : [1920, 1080];
  if (ratio === '9:16') return is720 ? [720, 1280] : [1080, 1920];
  if (ratio === '1:1') return is720 ? [720, 720] : [1080, 1080];
  if (sourceWidth <= 0 || sourceHeight <= 0) {
    return is720 ? [1280, 720] : [1920, 1080];
  }
  const maxLong = is720 ? 1280 : 1920;
  const longSide = Math.max(sourceWidth, sourceHeight);
  if (longSide > maxLong) {
    const scale = maxLong / longSide;
    return [
      Math.round((sourceWidth * scale) / 2) * 2,
      Math.round((sourceHeight * scale) / 2) * 2,
    ];
  }
  return [sourceWidth, sourceHeight];
}

/**
 * Segments Burmese + English text at Myanmar syllable boundaries (never cutting inside
 * consonant stacks \u1039 or dependent vowel/asat clusters) and Latin word boundaries.
 */
export function splitMyanmarSyllableTokens(input: string): string[] {
  const clean = String(input || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];

  let graphemes: string[] = [];
  const IntlWithSeg = Intl as unknown as {
    Segmenter?: new (
      locale: string,
      opts: { granularity: 'grapheme' | 'word' | 'sentence' }
    ) => { segment: (s: string) => Iterable<{ segment: string }> };
  };

  if (typeof IntlWithSeg.Segmenter === 'function') {
    const seg = new IntlWithSeg.Segmenter('my', { granularity: 'grapheme' });
    graphemes = Array.from(seg.segment(clean), (s) => s.segment);
  } else {
    graphemes = Array.from(clean);
  }

  // Merge Myanmar stacked virama (\u1039) + trailing dependent signs/marks with the previous cluster,
  // and keep ASCII/Latin word characters grouped together with trailing space.
  const isMyanmarMarkOrMedial = (ch: string) =>
    /[\u102B-\u103E\u1056-\u1059\u105E-\u1060\u1062-\u1064\u1067-\u106D\u1071-\u1074\u1082-\u108D\u108F\u109A-\u109D]/u.test(
      ch
    );

  const rawSyllables: string[] = [];
  let viramaPending = false;
  for (const g of graphemes) {
    const first = g[0] || '';
    if (rawSyllables.length > 0 && (viramaPending || isMyanmarMarkOrMedial(first))) {
      rawSyllables[rawSyllables.length - 1] += g;
      viramaPending = g.endsWith('\u1039');
      continue;
    }
    rawSyllables.push(g);
    viramaPending = g.endsWith('\u1039');
  }

  // Group contiguous Latin/number characters into whole words and attach spaces cleanly
  const tokens: string[] = [];
  for (const syl of rawSyllables) {
    if (syl === ' ') {
      if (tokens.length > 0) {
        tokens[tokens.length - 1] += ' ';
      }
      continue;
    }
    const isAsciiWord = /^[A-Za-z0-9'’-]+$/.test(syl);
    const prev = tokens[tokens.length - 1] || '';
    if (isAsciiWord && prev && /^[A-Za-z0-9'’-]+$/.test(prev)) {
      tokens[tokens.length - 1] += syl;
    } else {
      tokens.push(syl);
    }
  }
  return tokens;
}

/**
 * Wraps Myanmar/bilingual subtitles into at most 2 clean lines without breaking
 * inside a Myanmar syllable. Balances line widths when text spans 2 lines.
 */
export function wrapMyanmarTextMaxTwoLines(
  measureWidth: (s: string) => number,
  text: string,
  maxWidth: number
): string[] {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (measureWidth(clean) <= maxWidth) return [clean];

  const tokens = splitMyanmarSyllableTokens(clean);
  if (tokens.length === 0) return [clean];

  // Try balanced 2-line split first so both lines fit cleanly inside maxWidth
  const totalWidth = measureWidth(clean);
  const targetFirstLineWidth = Math.min(maxWidth * 0.96, totalWidth * 0.54);

  let bestBreakIdx = -1;
  let bestScore = Number.POSITIVE_INFINITY;

  let prefix = '';
  for (let i = 0; i < tokens.length - 1; i++) {
    prefix += tokens[i];
    const line1 = prefix.trimEnd();
    const line2 = tokens.slice(i + 1).join('').trimStart();
    const w1 = measureWidth(line1);
    const w2 = measureWidth(line2);
    if (w1 <= maxWidth && w2 <= maxWidth) {
      const score = Math.abs(w1 - targetFirstLineWidth) + Math.abs(w1 - w2) * 0.35;
      if (score < bestScore) {
        bestScore = score;
        bestBreakIdx = i;
      }
    }
  }

  if (bestBreakIdx !== -1) {
    return [
      tokens.slice(0, bestBreakIdx + 1).join('').trimEnd(),
      tokens.slice(bestBreakIdx + 1).join('').trimStart(),
    ];
  }

  // Fallback greedy fill up to 2 lines if the line is extra long
  let line1 = '';
  let idx = 0;
  while (idx < tokens.length) {
    const candidate = (line1 + tokens[idx]).trimEnd();
    if (measureWidth(candidate) > maxWidth && line1.trim().length > 0) break;
    line1 += tokens[idx];
    idx++;
  }

  const remainingTokens = tokens.slice(idx);
  if (remainingTokens.length === 0) return [line1.trim()];

  let line2 = '';
  for (let j = 0; j < remainingTokens.length; j++) {
    const next = line2 + remainingTokens[j];
    if (measureWidth(next.trim() + '…') > maxWidth && line2.trim().length > 0) {
      line2 = line2.trimEnd() + '…';
      break;
    }
    line2 = next;
  }

  return [line1.trim(), line2.trim()].filter(Boolean);
}

export interface ParsedScriptSceneLine {
  id: number;
  startPinnedSec: number | null;
  text: string;
}

/**
 * Parses optional leading timestamp like [00:45], [01:12:30], or (00:45)
 */
export function parseLeadingTimestampSeconds(line: string): {
  seconds: number | null;
  text: string;
} {
  const trimmed = String(line || '').trim();
  const m = trimmed.match(
    /^(?:\[|\()\s*(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[.,](\d{1,3}))?\s*(?:\]|\))\s*(.*)$/
  );
  if (!m) {
    return { seconds: null, text: trimmed };
  }
  let sec = 0;
  if (m[3] !== undefined) {
    sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  } else {
    sec = Number(m[1]) * 60 + Number(m[2]);
  }
  if (m[4]) {
    sec += Number(m[4].padEnd(3, '0')) / 1000;
  }
  return {
    seconds: Number.isFinite(sec) ? Number(sec.toFixed(2)) : null,
    text: (m[5] || '').trim(),
  };
}

/**
 * Splits a user-authored Burmese or English script into scene beats by paragraph & sentence
 * (respecting Myanmar ။ / . / ! / ? and optional leading [mm:ss] timestamps).
 */
export function segmentScriptIntoScenes(rawScript: string): ParsedScriptSceneLine[] {
  const normalized = String(rawScript || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const blocks = normalized
    .split(/\n+/)
    .map((b) => b.trim())
    .filter(Boolean);

  const scenes: ParsedScriptSceneLine[] = [];

  for (const block of blocks) {
    const { seconds: blockPin, text: blockBody } = parseLeadingTimestampSeconds(block);
    if (!blockBody) continue;

    // Split long paragraphs by Myanmar sentence delimiter (။) or English [.!?] followed by space
    const parts = blockBody
      .split(/(?<=။)\s*|(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (let i = 0; i < parts.length; i++) {
      const partText = parts[i];
      const inlinePin =
        i === 0 ? { seconds: blockPin, text: partText } : parseLeadingTimestampSeconds(partText);
      const cleanText = inlinePin.text.trim();
      if (!cleanText) continue;

      const prev = scenes[scenes.length - 1];
      if (
        prev &&
        inlinePin.seconds === null &&
        cleanText.length < 18 &&
        prev.text.length < 110
      ) {
        prev.text = `${prev.text} ${cleanText}`.trim();
      } else {
        scenes.push({
          id: scenes.length + 1,
          startPinnedSec: inlinePin.seconds,
          text: cleanText,
        });
      }
    }
  }

  return scenes.map((s, idx) => ({ ...s, id: idx + 1 }));
}

export async function compressImageFileToDataUrl(
  file: File,
  maxSide = 1280,
  preserveAlpha = false
): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.onload = () => {
      const rawUrl = String(reader.result || '');
      const img = new Image();
      img.onerror = () => resolve(rawUrl);
      img.onload = () => {
        const w = img.naturalWidth || maxSide;
        const h = img.naturalHeight || maxSide;
        const scale = Math.min(1, maxSide / Math.max(w, h));
        const targetW = Math.max(2, Math.round(w * scale));
        const targetH = Math.max(2, Math.round(h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(rawUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, targetW, targetH);
        const mime = preserveAlpha ? 'image/png' : 'image/jpeg';
        resolve(canvas.toDataURL(mime, preserveAlpha ? undefined : 0.84));
      };
      img.src = rawUrl;
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Detects stray foreign script letters inside Burmese narration
 * Ported from recap_planner.py _foreign_letters()
 */
export function findForeignScriptChars(text: string): string[] {
  const bare = String(text || '').replace(/\([^()]*\)/g, '');
  const found: string[] = [];
  for (const ch of bare) {
    const code = ch.codePointAt(0) || 0;
    if (!/\p{L}/u.test(ch)) continue;
    const isMyanmar =
      (code >= 0x1000 && code <= 0x109f) ||
      (code >= 0xa9e0 && code <= 0xa9ff) ||
      (code >= 0xaa60 && code <= 0xaa7f);
    const isLatin = code <= 0x024f || (code >= 0x1e00 && code <= 0x1eff);
    if (!isMyanmar && !isLatin && !found.includes(ch)) {
      found.push(ch);
    }
  }
  return found;
}

/**
 * Computes the Burmese character budget (~9 Burmese characters/sec at chosen narrator speed)
 */
export function computeBurmeseCharBudget(
  clipDurationSec: number,
  edgeRatePercent = 0
): number {
  const rateMultiplier = 1 + Math.max(-0.5, Math.min(1.0, edgeRatePercent / 100));
  return Math.max(10, Math.floor(Math.max(1.0, clipDurationSec) * 9 * rateMultiplier));
}

/**
 * Estimates natural spoken Burmese TTS duration from Burmese character length (~9 chars/sec),
 * Edge TTS rate (-50% to +100%), and Short Pauses (~0.15s vs ~0.45s).
 */
export function estimateBurmeseTtsDuration(
  burmeseText: string,
  ratePercent = 0,
  shortPauses = true
): number {
  const clean = String(burmeseText || '').replace(/\s+/g, ' ').trim();
  if (!clean) return 2.2;
  const nonSpaceChars = clean.replace(/\s+/g, '').length;
  const rateMultiplier = 1 + Math.max(-0.5, Math.min(1.0, ratePercent / 100));
  const rawSeconds = Math.max(0.9, nonSpaceChars / (9.0 * rateMultiplier));
  const pausePadding = shortPauses ? 0.15 : 0.45;
  return Number((rawSeconds + pausePadding).toFixed(2));
}

/**
 * V2 Full Coverage Midpoint & 30fps Cumulative Smart Sync Engine
 * Ported from tharlaimar/recap-en-to-mm/app/recap_planner.py & app/core.py
 *
 * - Every unit owns a window of the original picture.
 * - Silence between two units is split at its midpoint so the entire video from
 *   0.00s to totalDuration is used without gaps.
 * - Video window is slowed down or sped up to match the Burmese TTS length,
 *   never exceeding maxVideoSpeed (default 1.25x). If the voice is shorter still,
 *   the tail of that video window is trimmed.
 * - Frame counts are cumulative at 30 fps so hundreds of parts stay within
 *   0.5 frame (16.7ms) of the voice.
 */
export function getProjectSyncWindow(project?: {
  id: string;
  series?: {
    parts?: Array<{
      projectId: string;
      startSec: number;
      endSec: number;
    }>;
  };
} | null): { windowStartSec?: number; windowEndSec?: number } {
  if (!project?.series?.parts?.length) return {};
  const part = project.series.parts.find((p) => p.projectId === project.id);
  if (!part) return {};
  return {
    windowStartSec: part.startSec,
    windowEndSec: part.endSec,
  };
}

export function recalculateSmartSyncUnits(
  units: AtomicSyncUnit[],
  options: {
    totalVideoDuration?: number;
    maxVideoSpeed?: number; // default 1.25 (1.10 in recapMode)
    maxVideoSlow?: number; // default 1.35
    edgeRatePercent?: number; // -50 .. +100
    shortPauses?: boolean; // default true
    smoothFreezeFallback?: boolean;
    recapMode?: boolean;
    windowStartSec?: number;
    windowEndSec?: number;
  } = {}
): AtomicSyncUnit[] {
  if (!units.length) return [];

  const recapMode = Boolean(options.recapMode);
  const maxSpeed = recapMode
    ? Math.min(options.maxVideoSpeed ?? 1.1, 1.1)
    : options.maxVideoSpeed ?? 1.25;
  const maxSlow = options.maxVideoSlow ?? 1.35;
  const ratePercent = options.edgeRatePercent ?? 0;
  const shortPauses = options.shortPauses ?? true;
  const smoothFreeze = options.smoothFreezeFallback ?? false;

  const hasWindowStart =
    typeof options.windowStartSec === 'number' &&
    Number.isFinite(options.windowStartSec);
  const windowStart = hasWindowStart ? Math.max(0, options.windowStartSec!) : 0;
  const hasWindowEnd =
    typeof options.windowEndSec === 'number' &&
    Number.isFinite(options.windowEndSec) &&
    options.windowEndSec! > 0;
  const windowEnd = hasWindowEnd
    ? Math.max(windowStart + 0.5, options.windowEndSec!)
    : undefined;

  const sorted = [...units].sort((a, b) => a.start - b.start);
  const lastEnd = sorted[sorted.length - 1].end;
  const totalDuration = Math.max(options.totalVideoDuration || lastEnd + 0.8, lastEnd);

  let cumulativeAudioSeconds = 0;
  let cumulativeFrames = 0;

  return sorted.map((unit, idx) => {
    const prev = idx > 0 ? sorted[idx - 1] : null;
    const next = idx < sorted.length - 1 ? sorted[idx + 1] : null;

    let videoStart: number;
    if (recapMode) {
      const midpoint = prev ? (prev.end + unit.start) / 2 : 0;
      const clampedHead = prev
        ? Math.max(windowStart, midpoint, unit.start - 1.5)
        : Math.max(windowStart, unit.start - 1.5);
      videoStart = Number(Math.max(0, clampedHead).toFixed(3));
      if (windowEnd !== undefined && videoStart > windowEnd - 0.5) {
        videoStart = Number(Math.max(windowStart, windowEnd - 0.5).toFixed(3));
      }
    } else {
      // V2 Full Coverage Midpoint boundary assignment
      videoStart = prev
        ? Number(((prev.end + unit.start) / 2).toFixed(3))
        : 0.0;
    }

    let videoEnd = next
      ? Number(((unit.end + next.start) / 2).toFixed(3))
      : Number(
          (recapMode && windowEnd !== undefined
            ? Math.min(totalDuration, windowEnd)
            : totalDuration
          ).toFixed(3)
        );
    if (recapMode && windowEnd !== undefined && videoEnd > windowEnd) {
      videoEnd = Number(Math.max(videoStart + 0.1, windowEnd).toFixed(3));
    }

    let windowDuration = Math.max(0.5, videoEnd - videoStart);

    // Measure effective TTS duration factoring in per-line TTS rate boost (0..25%)
    const lineBoost = Math.max(0, Math.min(25, unit.ttsRatePercent || 0));
    const ttsDuration = unit.audioDataUrl
      ? unit.rawTtsDuration && unit.rawTtsDuration > 0
        ? Number((unit.rawTtsDuration / (1 + lineBoost / 100)).toFixed(2))
        : unit.ttsDuration
      : estimateBurmeseTtsDuration(
          unit.translation || unit.source_text,
          ratePercent + lineBoost,
          shortPauses
        );

    // In Recap mode, if scene window is wider than 1.10x TTS duration, trim tail so speed stays <= 1.10x
    if (recapMode && windowDuration > ttsDuration * 1.1) {
      const targetWindow = Math.max(ttsDuration * 1.03, Math.min(windowDuration, unit.end - videoStart));
      if (targetWindow < windowDuration && targetWindow >= ttsDuration * 0.95) {
        videoEnd = Number((videoStart + targetWindow).toFixed(3));
        if (windowEnd !== undefined && videoEnd > windowEnd) {
          videoEnd = Number(windowEnd.toFixed(3));
        }
        windowDuration = Math.max(0.5, videoEnd - videoStart);
      }
    }

    // Desired video playback speed = source window length / target Burmese voice length
    const rawRatio = windowDuration / Math.max(0.4, ttsDuration);
    let speedFactor = rawRatio;
    let syncAction: AtomicSyncUnit['syncAction'] = 'EXACT_LOCK';

    if (rawRatio > maxSpeed) {
      speedFactor = maxSpeed;
      syncAction = 'TRIM_TAIL_1.25X_CAP';
    } else if (rawRatio > 1.03) {
      speedFactor = Number(rawRatio.toFixed(2));
      syncAction = 'SPEED_UP_VIDEO';
    } else if (rawRatio < 1 / maxSlow) {
      speedFactor = Number((1 / maxSlow).toFixed(2));
      syncAction = smoothFreeze ? 'FREEZE_HOLD' : 'SLOW_VIDEO';
    } else if (rawRatio < 0.97) {
      speedFactor = Number(rawRatio.toFixed(2));
      syncAction = 'SLOW_VIDEO';
    } else {
      speedFactor = Number(rawRatio.toFixed(2));
      syncAction = 'EXACT_LOCK';
    }

    const fitStatus: 'OK' | 'LONG' =
      ttsDuration <= windowDuration * 1.1 ? 'OK' : 'LONG';

    // Cumulative 30fps frame calculation so drift never accumulates across segments
    cumulativeAudioSeconds += ttsDuration;
    const idealTotalFrames = Math.round(cumulativeAudioSeconds * 30);
    const segmentFrames = Math.max(15, idealTotalFrames - cumulativeFrames);
    cumulativeFrames += segmentFrames;

    const actualVideoSeconds = cumulativeFrames / 30;
    const syncDriftMs = Number(((actualVideoSeconds - cumulativeAudioSeconds) * 1000).toFixed(1));

    return {
      ...unit,
      video_start: videoStart,
      video_end: videoEnd,
      ttsDuration,
      fitStatus,
      speedFactor,
      frameCount30fps: segmentFrames,
      syncDriftMs,
      syncAction,
    };
  });
}

/**
 * Before narration in Recap mode: merges tiny adjacent transcript segments (< minWindowSec)
 * into comfortable scene windows (~6.5s - 12s) so Burmese narration fits at 0.95x - 1.10x speed.
 */
export function mergeShortInitialRecapSegments(
  units: AtomicSyncUnit[],
  minWindowSec = 6.2,
  maxWindowSec = 13.0
): AtomicSyncUnit[] {
  if (units.length <= 1) return units;
  const merged: AtomicSyncUnit[] = [];
  let current: AtomicSyncUnit | null = null;

  for (const u of units) {
    if (!current) {
      current = { ...u };
      continue;
    }
    const curDur = current.end - current.start;
    const combinedDur = u.end - current.start;
    if (curDur < minWindowSec && combinedDur <= maxWindowSec) {
      current = {
        ...current,
        end: u.end,
        video_end: Math.max(current.video_end, u.video_end),
        source_text: `${current.source_text} ${u.source_text}`.trim(),
        translation: current.translation && u.translation
          ? `${current.translation} ${u.translation}`.trim()
          : current.translation || u.translation,
        audioDataUrl: undefined,
      };
    } else {
      merged.push(current);
      current = { ...u };
    }
  }
  if (current) merged.push(current);

  return merged.map((u, idx) => ({ ...u, id: idx + 1 }));
}

/**
 * After TTS in Recap mode: merges any unit whose audio still forces speed < 0.95x
 * with its adjacent neighbour so scene windows stay long enough (0.95x - 1.10x).
 */
export function mergeSegmentsForRecapWindowFit(
  units: AtomicSyncUnit[],
  options: {
    edgeRatePercent?: number;
    shortPauses?: boolean;
    maxVideoSpeed?: number;
    maxVideoSlow?: number;
    totalVideoDuration?: number;
    windowStartSec?: number;
    windowEndSec?: number;
  } = {}
): AtomicSyncUnit[] {
  if (units.length <= 1) {
    return recalculateSmartSyncUnits(units, { ...options, recapMode: true });
  }

  let working = recalculateSmartSyncUnits(units, { ...options, recapMode: true });
  let changed = true;
  let guard = 0;

  while (changed && working.length > 1 && guard < 30) {
    changed = false;
    guard++;
    const nextList: AtomicSyncUnit[] = [];

    for (let i = 0; i < working.length; i++) {
      const u = working[i];
      const winDur = u.video_end - u.video_start;
      const ratio = winDur / Math.max(0.4, u.ttsDuration);

      if (ratio < 0.95 && i < working.length - 1) {
        const nxt = working[i + 1];
        const combinedWin = nxt.video_end - u.video_start;
        // Merge only if combining improves speed balance toward 0.95x-1.10x
        if (combinedWin > winDur) {
          nextList.push({
            ...u,
            end: nxt.end,
            video_end: nxt.video_end,
            source_text: `${u.source_text} ${nxt.source_text}`.trim(),
            translation:
              u.translation.length <= nxt.translation.length
                ? u.translation || nxt.translation
                : nxt.translation,
            // Drop stale single-clip audio if text changed or merge kept shorter audio
            audioDataUrl:
              u.translation && nxt.translation
                ? u.audioDataUrl
                : u.audioDataUrl || nxt.audioDataUrl,
            ttsDuration:
              u.translation && nxt.translation
                ? u.ttsDuration
                : Math.max(u.ttsDuration, nxt.ttsDuration),
          });
          i++; // skip nxt
          changed = true;
          continue;
        }
      }
      nextList.push(u);
    }

    working = recalculateSmartSyncUnits(
      nextList.map((item, idx) => ({ ...item, id: idx + 1 })),
      { ...options, recapMode: true }
    );
  }

  return working;
}

/**
 * Selects scenes across the whole source video in chronological story order
 * so total recap narration fits targetMinutes (±10%) when source video >= targetMinutes.
 */
export function selectRecapUnitsForTargetDuration(
  units: AtomicSyncUnit[],
  targetMinutes?: number,
  sourceDurationMinutes?: number
): AtomicSyncUnit[] {
  if (!units.length || !targetMinutes || targetMinutes <= 0) return units;
  const targetSec = targetMinutes * 60;
  const totalTtsSec = units.reduce((acc, u) => acc + (u.ttsDuration || 4), 0);

  // If source video itself is shorter than target, or total narration is already within ±10% of target
  if (
    (sourceDurationMinutes && sourceDurationMinutes < targetMinutes * 0.9) ||
    totalTtsSec <= targetSec * 1.1
  ) {
    return units;
  }

  // Uniformly sample chronological indices across the whole video to hit ~targetSec
  const avgSecPerUnit = totalTtsSec / units.length;
  const desiredCount = Math.max(
    1,
    Math.min(units.length, Math.round(targetSec / Math.max(1.5, avgSecPerUnit)))
  );

  if (desiredCount >= units.length) return units;

  const selected: AtomicSyncUnit[] = [];
  let accSec = 0;
  const step = (units.length - 1) / Math.max(1, desiredCount - 1);
  const pickedIndices = new Set<number>();

  for (let k = 0; k < desiredCount; k++) {
    const idx = Math.min(units.length - 1, Math.round(k * step));
    if (!pickedIndices.has(idx)) {
      pickedIndices.add(idx);
      const u = units[idx];
      selected.push(u);
      accSec += u.ttsDuration || 4;
      if (accSec >= targetSec * 1.08 && k >= desiredCount - 2) break;
    }
  }

  return selected.sort((a, b) => a.start - b.start);
}

/**
 * Splits raw English transcript or SRT content into atomic sync units
 * (~4.2s target, max 5.6s per unit) matching segmentation_profile = "v23_v2_local_sync_4p2_5p6"
 */
export function parseTranscriptOrSrtToUnits(
  rawInput: string,
  targetSeconds = 4.2,
  maxSeconds = 5.6
): AtomicSyncUnit[] {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return [];

  // Check if input is SRT format
  const srtBlocks = trimmed.split(/\r?\n\r?\n/);
  const srtRegex = /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/;

  const parsedRaw: { start: number; end: number; text: string }[] = [];

  for (const block of srtBlocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const tsLineIdx = lines.findIndex((l) => srtRegex.test(l));
    if (tsLineIdx !== -1) {
      const m = lines[tsLineIdx].match(srtRegex);
      if (m) {
        const start =
          Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
        const end =
          Number(m[5]) * 3600 + Number(m[6]) * 60 + Number(m[7]) + Number(m[8]) / 1000;
        const text = lines
          .slice(tsLineIdx + 1)
          .join(' ')
          .replace(/<[^>]+>/g, '')
          .trim();
        if (text) {
          parsedRaw.push({ start, end: Math.max(start + 1.5, end), text });
        }
      }
    }
  }

  // If not SRT, split raw English prose into ~4.2s clause/sentence sync units
  if (parsedRaw.length === 0) {
    const sentences = trimmed
      .replace(/\s+/g, ' ')
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    let cursor = 0.0;
    for (const sentence of sentences) {
      const words = sentence.split(/\s+/).filter(Boolean);
      // ~2.8 words per second for English recap narrator
      const chunkWordCount = Math.max(6, Math.round(targetSeconds * 2.8));
      for (let i = 0; i < words.length; i += chunkWordCount) {
        const slice = words.slice(i, i + chunkWordCount).join(' ');
        const dur = Math.min(
          maxSeconds,
          Math.max(2.4, Number((slice.split(/\s+/).length / 2.75).toFixed(2)))
        );
        const start = Number(cursor.toFixed(2));
        const end = Number((cursor + dur).toFixed(2));
        parsedRaw.push({ start, end, text: slice });
        cursor = end + 0.25;
      }
    }
  }

  const initialUnits: AtomicSyncUnit[] = parsedRaw.map((item, index) => ({
    id: index + 1,
    start: item.start,
    end: item.end,
    video_start: item.start,
    video_end: item.end,
    source_text: item.text,
    translation: '',
    ttsDuration: targetSeconds,
    speedFactor: 1.0,
    frameCount30fps: Math.round(targetSeconds * 30),
    syncDriftMs: 0,
    syncAction: 'EXACT_LOCK',
    auditStatus: 'PENDING',
  }));

  return recalculateSmartSyncUnits(initialUnits);
}

/**
 * Generates an official smart_sync_plan.json file compatible with tharlaimar/recap-en-to-mm
 */
export function buildSmartSyncPlanJson(
  projectTitle: string,
  units: AtomicSyncUnit[],
  storyContext: StoryContextMemory,
  overlays: ProductionOverlays
) {
  const totalDuration = units.length > 0 ? units[units.length - 1].video_end : 0;
  return {
    planner_mode: 'timestamp_translation_en_to_mm_narrator_v1',
    segmentation_profile: 'v23_v2_local_sync_4p2_5p6',
    boundary_profile: 'v2_full_coverage_midpoint',
    translation_direction: 'en_to_mm',
    source_language: 'en',
    target_language: 'mm',
    source_title: projectTitle,
    video_duration_seconds: totalDuration,
    atomic_unit_count: units.length,
    production_settings: {
      output_ratio: overlays.outputRatio,
      frame_fill: overlays.frameFill,
      mirror_video: overlays.mirrorVideo,
      zoom_factor: overlays.zoomFactor,
      voice_volume_percent: overlays.voiceVolumePercent,
      short_pauses: overlays.shortPauses,
      blur_boxes: overlays.blurBoxes,
      title_text: overlays.titleText,
      title_position: overlays.titlePos,
      extra_text: overlays.extraText,
      extra_text_position: overlays.extraTextPos,
    },
    story_context: storyContext,
    segments: units.map((u) => ({
      id: u.id,
      timestamp: `${formatTimestampMs(u.start)} --> ${formatTimestampMs(u.end)}`,
      video_start: u.video_start,
      video_end: u.video_end,
      source_text: u.source_text,
      narration: u.translation || u.source_text,
      tts_duration: u.ttsDuration,
      speed_factor: u.speedFactor,
      frame_count_30fps: u.frameCount30fps,
      sync_drift_ms: u.syncDriftMs,
    })),
  };
}

/**
 * Generates Myanmar .SRT subtitle file content
 */
export function buildSrtContent(
  units: AtomicSyncUnit[],
  mode: 'mm_only' | 'bilingual' = 'mm_only'
): string {
  const toSrtTime = (sec: number) => formatTimestampMs(sec).replace('.', ',');
  return units
    .map((u, idx) => {
      const mmLine = u.translation || u.source_text;
      const body = mode === 'bilingual' ? `${mmLine}\n${u.source_text}` : mmLine;
      return `${idx + 1}\n${toSrtTime(u.video_start)} --> ${toSrtTime(u.video_end)}\n${body}`;
    })
    .join('\n\n');
}
