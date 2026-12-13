import path from "path";
import fs from "fs";
import { execFile } from "child_process";
import { promisify } from "util";
import { MediaResolution, Type } from "@google/genai";
import {
  callGeminiJsonWithRetry,
  estimateInputTokens,
  getGenAIClient,
  ProgressCallback,
} from "./geminiCall.ts";
import { FREE_TIER_LIMITS, GEMINI_MODELS } from "./geminiModels.ts";

const execFileAsync = promisify(execFile);

export interface VideoAnalysisSegment {
  id: number;
  start: number;
  end: number;
  text: string;
}

export interface VideoAnalysisPayload {
  englishTitle?: string;
  myanmarTitle?: string;
  category?: string;
  myanmarCategory?: string;
  director?: string;
  originCountry?: string;
  sourceDurationMinutes?: number;
  loglineEn?: string;
  loglineMm?: string;
  segments?: VideoAnalysisSegment[];
}

function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

export function parseIsoOrSecondsDuration(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  const str = String(raw || "").trim();
  if (!str) return null;
  const secMatch = str.match(/^([0-9]+(?:\.[0-9]+)?)\s*s$/i);
  if (secMatch) {
    const val = Number(secMatch[1]);
    return Number.isFinite(val) && val > 0 ? val : null;
  }
  return null;
}

/**
 * Safely probes YouTube video duration in seconds using ONLY validated YouTube videoId
 * so videos > 10 minutes are automatically analyzed in sequential 8-minute low-res chunks.
 */
export async function probeYoutubeDurationSec(
  videoId: string
): Promise<number | null> {
  if (!/^[A-Za-z0-9_-]{6,15}$/.test(videoId)) return null;
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;

  // Fast HTML lengthSeconds probe (strictly pinned to youtube.com)
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const resp = await fetch(watchUrl, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    clearTimeout(timer);
    if (resp.ok) {
      const html = await resp.text();
      const lenMatch = html.match(/"lengthSeconds"\s*:\s*"(\d+)"/);
      if (lenMatch && Number(lenMatch[1]) > 0) {
        return Number(lenMatch[1]);
      }
      const approxMatch = html.match(/"approxDurationMs"\s*:\s*"(\d+)"/);
      if (approxMatch && Number(approxMatch[1]) > 0) {
        return Math.round(Number(approxMatch[1]) / 1000);
      }
    }
  } catch {
    // Fallback to yt-dlp metadata probe
  }

  // Fallback: bundled yt-dlp --dump-single-json --skip-download
  try {
    const bundled = path.resolve(
      process.cwd(),
      "node_modules",
      "yt-dlp-exec",
      "bin",
      process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp"
    );
    const binPath = fs.existsSync(bundled) ? bundled : null;
    if (binPath) {
      const { stdout } = await execFileAsync(
        binPath,
        ["--dump-single-json", "--skip-download", "--no-warnings", watchUrl],
        { timeout: 6500, maxBuffer: 2 * 1024 * 1024 }
      );
      const info = JSON.parse(stdout || "{}") as { duration?: number };
      if (typeof info.duration === "number" && info.duration > 0) {
        return info.duration;
      }
    }
  } catch {
    // Optional probe failure falls back cleanly to single low-res pass
  }

  return null;
}

function buildVideoResponseSchema() {
  return {
    type: Type.OBJECT,
    properties: {
      englishTitle: { type: Type.STRING },
      myanmarTitle: { type: Type.STRING },
      category: { type: Type.STRING },
      myanmarCategory: { type: Type.STRING },
      director: { type: Type.STRING },
      originCountry: { type: Type.STRING },
      sourceDurationMinutes: { type: Type.NUMBER },
      loglineEn: { type: Type.STRING },
      loglineMm: { type: Type.STRING },
      segments: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            id: { type: Type.INTEGER },
            start: { type: Type.NUMBER },
            end: { type: Type.NUMBER },
            text: { type: Type.STRING },
          },
          required: ["id", "start", "end", "text"],
        },
      },
    },
    required: [
      "englishTitle",
      "myanmarTitle",
      "category",
      "myanmarCategory",
      "director",
      "originCountry",
      "sourceDurationMinutes",
      "loglineEn",
      "loglineMm",
      "segments",
    ],
  };
}

function buildWindowPrompt(params: {
  sourceLabel: string;
  isRecapMode: boolean;
  desiredMinutes: number;
  windowStartSec?: number;
  windowEndSec?: number;
  chunkIdx?: number;
  totalChunks?: number;
  totalDurationSec?: number;
  previousTitle?: string;
}): string {
  const {
    sourceLabel,
    isRecapMode,
    desiredMinutes,
    windowStartSec,
    windowEndSec,
    chunkIdx,
    totalChunks,
    totalDurationSec,
    previousTitle,
  } = params;

  const isChunked =
    typeof windowStartSec === "number" &&
    typeof windowEndSec === "number" &&
    typeof totalChunks === "number" &&
    totalChunks > 1;

  const chunkDurSec = isChunked
    ? Math.max(10, windowEndSec! - windowStartSec!)
    : undefined;

  const targetForChunkMin =
    isChunked && totalDurationSec
      ? Math.max(
          0.4,
          Number(
            ((desiredMinutes * chunkDurSec!) / Math.max(60, totalDurationSec)).toFixed(
              2
            )
          )
        )
      : desiredMinutes;

  const windowInstruction = isChunked
    ? `\nCHUNK WINDOW: You are analyzing Chunk ${(chunkIdx || 0) + 1} of ${totalChunks} spanning absolute video timestamps ${formatClock(windowStartSec!)} (${windowStartSec}s) to ${formatClock(windowEndSec!)} (${windowEndSec}s).${previousTitle ? ` Title already identified: "${previousTitle}".` : ""}
Output EVERY segment's start and end in ABSOLUTE video seconds inside [${windowStartSec}, ${windowEndSec}]. Allocate ~${targetForChunkMin} minutes of recap scenes from this window.`
    : "";

  return isRecapMode
    ? `Analyze ${sourceLabel} carefully and produce a structured movie/video RECAP breakdown.${windowInstruction}
Requested target recap length is ~${isChunked ? targetForChunkMin : desiredMinutes} minutes (±10%), HOWEVER if the actual source video is shorter than ${desiredMinutes} minutes, AUTOMATICALLY CLAMP the recap length to fit the actual video runtime and keep all start/end timestamps strictly within the real video length.
When the source video is longer, select key scenes evenly across this span in chronological order.
IMPORTANT WINDOWING RULE: Make each scene segment window 6 to 12 seconds long (merging neighbouring visual beats rather than emitting tiny 3s fragments) and keep each English narration line concise (~14–24 words max) so its Burmese translation fits inside the clip window at 0.95x–1.10x video speed.
Auto-detect metadata:
- englishTitle: Clean English title of the movie or video
- myanmarTitle: Catchy natural spoken Burmese movie recap title (မြန်မာခေါင်းစဉ်)
- category: Must be EXACTLY one of: "Sci-Fi & Thriller", "Horror & Mystery", "Crime & Heist", "K-Drama Suspense", "Survival & Disaster"
- myanmarCategory: Short Burmese genre label
- director: Creator, channel, or director name if known
- originCountry: e.g. "Hollywood", "Korea", "Japan", "Global"
- sourceDurationMinutes: Actual source runtime in minutes as a decimal number (e.g. 0.32 for 19s)
- loglineEn: 1-2 sentence English overview
- loglineMm: 1-2 sentence natural spoken Burmese overview
- segments: Chronological array of scene narration units with integer id (1, 2, ...), numeric start (seconds), numeric end (seconds, > start), and concise English scene narration text.`
    : `Watch/listen to ${sourceLabel} carefully and produce a faithful, chronological, line-by-line timestamped English transcript (SRT-style segments) preserving original timing across the video.${windowInstruction}
Auto-detect metadata:
- englishTitle, myanmarTitle (မြန်မာခေါင်းစဉ်), category (one of: "Sci-Fi & Thriller", "Horror & Mystery", "Crime & Heist", "K-Drama Suspense", "Survival & Disaster"), myanmarCategory, director, originCountry, sourceDurationMinutes (decimal minutes), loglineEn, loglineMm, and segments [{id, start, end, text}].`;
}

/**
 * Analyzes YouTube or Gemini Files API video URI with MEDIA_RESOLUTION_LOW,
 * automatically splitting videos > 10 minutes into sequential 8-minute chunks
 * using videoMetadata startOffset/endOffset and waiting on the TPM limiter between chunks.
 */
export async function analyzeVideoWithLowResAndChunking(params: {
  contextLabel: string;
  fileUri: string;
  mimeType?: string;
  sourceLabel: string;
  knownDurationSec?: number | null;
  isRecapMode: boolean;
  desiredMinutes: number;
  onProgress?: ProgressCallback;
  aiClient?: ReturnType<typeof getGenAIClient>;
}): Promise<VideoAnalysisPayload> {
  const {
    contextLabel,
    fileUri,
    mimeType,
    sourceLabel,
    knownDurationSec,
    isRecapMode,
    desiredMinutes,
    onProgress,
    aiClient,
  } = params;

  const ai = aiClient ?? getGenAIClient();
  const durationSec =
    knownDurationSec && Number.isFinite(knownDurationSec) && knownDurationSec > 0
      ? Math.round(knownDurationSec)
      : null;

  const schema = buildVideoResponseSchema();
  const shouldChunk =
    durationSec !== null &&
    durationSec > FREE_TIER_LIMITS.LONG_VIDEO_THRESHOLD_SEC;

  if (!shouldChunk) {
    const estVideoSec = durationSec || Math.min(300, desiredMinutes * 60);
    const promptText = buildWindowPrompt({
      sourceLabel,
      isRecapMode,
      desiredMinutes,
    });
    const estimatedInputTokens = estimateInputTokens({
      text: promptText,
      videoDurationSec: estVideoSec,
      mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW,
    });

    onProgress?.({
      stage: "analyzing_video",
      model: GEMINI_MODELS.RECAP_WRITER,
      message: `Analyzing video at low token resolution (${GEMINI_MODELS.RECAP_WRITER})...`,
    });

    const fileDataPart: Record<string, unknown> = {
      fileData: mimeType ? { fileUri, mimeType } : { fileUri },
    };

    const singleResult = await callGeminiJsonWithRetry<VideoAnalysisPayload>({
      model: GEMINI_MODELS.RECAP_WRITER,
      contextLabel,
      estimatedInputTokens,
      onProgress,
      invokeGemini: async () =>
        ai.models.generateContent({
          model: GEMINI_MODELS.RECAP_WRITER,
          contents: [fileDataPart, { text: promptText }],
          config: {
            mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW,
            responseMimeType: "application/json",
            responseSchema: schema,
          },
        }),
      validateParsed: (obj) =>
        Boolean(obj && Array.isArray(obj.segments) && obj.segments.length > 0),
    });

    if (durationSec && (!singleResult.sourceDurationMinutes || singleResult.sourceDurationMinutes <= 0)) {
      singleResult.sourceDurationMinutes = Number((durationSec / 60).toFixed(2));
    }
    return singleResult;
  }

  // Video > 10 minutes: split into sequential 8-minute windows (videoMetadata startOffset / endOffset)
  const windowSec = FREE_TIER_LIMITS.VIDEO_CHUNK_WINDOW_SEC;
  const windows: Array<{ start: number; end: number }> = [];
  for (let s = 0; s < durationSec; s += windowSec) {
    const e = Math.min(durationSec, s + windowSec);
    if (e - s >= 5 || windows.length === 0) {
      windows.push({ start: s, end: e });
    } else {
      windows[windows.length - 1].end = e;
    }
  }

  let primaryMeta: VideoAnalysisPayload | null = null;
  const mergedSegments: VideoAnalysisSegment[] = [];

  for (let idx = 0; idx < windows.length; idx++) {
    const win = windows[idx];
    const winDur = Math.max(10, win.end - win.start);

    onProgress?.({
      stage: "analyzing_video_chunk",
      model: GEMINI_MODELS.RECAP_WRITER,
      message: `Video > 10m — Analyzing chunk ${idx + 1}/${windows.length} (${formatClock(win.start)}–${formatClock(win.end)}) at low token resolution...`,
    });

    const chunkPrompt = buildWindowPrompt({
      sourceLabel,
      isRecapMode,
      desiredMinutes,
      windowStartSec: win.start,
      windowEndSec: win.end,
      chunkIdx: idx,
      totalChunks: windows.length,
      totalDurationSec: durationSec,
      previousTitle: primaryMeta?.englishTitle,
    });

    const estimatedInputTokens = estimateInputTokens({
      text: chunkPrompt,
      videoDurationSec: winDur,
      mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW,
    });

    const chunkPart: Record<string, unknown> = {
      fileData: mimeType ? { fileUri, mimeType } : { fileUri },
      videoMetadata: {
        startOffset: `${win.start}s`,
        endOffset: `${win.end}s`,
      },
    };

    const chunkResult = await callGeminiJsonWithRetry<VideoAnalysisPayload>({
      model: GEMINI_MODELS.RECAP_WRITER,
      contextLabel: `${contextLabel}-chunk-${idx + 1}`,
      estimatedInputTokens,
      onProgress,
      invokeGemini: async () =>
        ai.models.generateContent({
          model: GEMINI_MODELS.RECAP_WRITER,
          contents: [chunkPart, { text: chunkPrompt }],
          config: {
            mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW,
            responseMimeType: "application/json",
            responseSchema: schema,
          },
        }),
      validateParsed: (obj) =>
        Boolean(obj && Array.isArray(obj.segments) && obj.segments.length > 0),
    });

    if (!primaryMeta) {
      primaryMeta = chunkResult;
    }

    const rawSegs = chunkResult.segments || [];
    // Detect if Gemini emitted timestamps relative to chunk start (e.g. 0..winDur) instead of absolute offsets
    const maxChunkEnd = rawSegs.reduce((m, s) => Math.max(m, Number(s.end) || 0), 0);
    const needsOffsetShift = win.start > 30 && maxChunkEnd <= winDur + 15;

    for (const seg of rawSegs) {
      let st = Number(seg.start) || 0;
      let en = Number(seg.end) || st + 5;
      if (needsOffsetShift) {
        st += win.start;
        en += win.start;
      }
      st = Math.max(win.start, Math.min(win.end - 0.5, st));
      en = Math.max(st + 1.0, Math.min(win.end, en));
      const cleanText = String(seg.text || "").trim();
      if (!cleanText) continue;

      mergedSegments.push({
        id: mergedSegments.length + 1,
        start: Number(st.toFixed(2)),
        end: Number(en.toFixed(2)),
        text: cleanText,
      });
    }
  }

  return {
    ...(primaryMeta || {}),
    sourceDurationMinutes: Number((durationSec / 60).toFixed(2)),
    segments: mergedSegments,
  };
}
