import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import { Ytdl, type VideoFormat } from "@distube/ytdl-core";
import { create as createYtDlp } from "yt-dlp-exec";

const execFileAsync = promisify(execFile);

export const SOURCE_CACHE_DIR = path.resolve(
  os.tmpdir(),
  "recapmm_youtube_sources"
);
export const MAX_VIDEO_DURATION_SEC = 3 * 60 * 60; // 3 hours
export const MAX_VIDEO_BYTES = Math.round(1.5 * 1024 * 1024 * 1024); // 1.5 GB
export const SOURCE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export type SourceDownloadStatus =
  | "queued"
  | "downloading"
  | "merging"
  | "ready"
  | "failed";

export interface SourceDownloadJob {
  jobId: string;
  videoId: string;
  youtubeUrl: string;
  status: SourceDownloadStatus;
  progressPercent: number;
  stageText: string;
  engine?: "yt-dlp" | "ytdl-core";
  filePath?: string;
  fileSizeBytes?: number;
  durationSec?: number;
  videoUrl?: string;
  errorCode?: string;
  error?: string;
  errorMm?: string;
  detail?: string;
  createdAt: number;
  updatedAt: number;
}

const jobsMap = new Map<string, SourceDownloadJob>();
const activeJobsByVideoId = new Map<string, string>();

export function isValidJobId(jobId: string): boolean {
  return /^[a-zA-Z0-9_-]{4,64}$/.test(jobId);
}

export function resolveSafeSourceFilePath(fileName: string): string | null {
  const safeBase = path.basename(fileName);
  const resolved = path.resolve(SOURCE_CACHE_DIR, safeBase);
  if (!resolved.startsWith(SOURCE_CACHE_DIR + path.sep)) {
    return null;
  }
  return resolved;
}

function ensureCacheDir(): void {
  fs.mkdirSync(SOURCE_CACHE_DIR, { recursive: true });
}

export async function cleanupExpiredSourceFiles(): Promise<void> {
  try {
    ensureCacheDir();
    const now = Date.now();
    const entries = await fs.promises.readdir(SOURCE_CACHE_DIR);
    for (const entry of entries) {
      const fullPath = resolveSafeSourceFilePath(entry);
      if (!fullPath) continue;
      try {
        const stat = await fs.promises.stat(fullPath);
        if (now - stat.mtimeMs > SOURCE_TTL_MS) {
          await fs.promises.unlink(fullPath).catch(() => {});
        }
      } catch {
        // Ignore stat/unlink errors on transient files
      }
    }

    for (const [id, job] of jobsMap.entries()) {
      if (now - job.createdAt > SOURCE_TTL_MS) {
        if (job.filePath) {
          await fs.promises.unlink(job.filePath).catch(() => {});
        }
        jobsMap.delete(id);
        if (activeJobsByVideoId.get(job.videoId) === id) {
          activeJobsByVideoId.delete(job.videoId);
        }
      }
    }
  } catch (err) {
    console.error("[source-cleanup] Cleanup error:", err);
  }
}

let cleanupIntervalStarted = false;
export function startSourceCleanupScheduler(): void {
  ensureCacheDir();
  if (cleanupIntervalStarted) return;
  cleanupIntervalStarted = true;
  void cleanupExpiredSourceFiles();
  const timer = setInterval(() => {
    void cleanupExpiredSourceFiles();
  }, 30 * 60 * 1000);
  timer.unref();
}

function resolveYtDlpBinaryPath(): string | null {
  const bundled = path.resolve(
    process.cwd(),
    "node_modules",
    "yt-dlp-exec",
    "bin",
    process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp"
  );
  if (fs.existsSync(bundled)) {
    return bundled;
  }
  const sysPaths = ["/usr/local/bin/yt-dlp", "/usr/bin/yt-dlp"];
  for (const p of sysPaths) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function resolveFfmpegBinaryPath(): string | undefined {
  const candidates = ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg"];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

function classifyDownloadError(rawDetail: string): {
  errorCode: string;
  error: string;
  errorMm: string;
  detail: string;
} {
  const detail = String(rawDetail || "Unknown download error").trim().slice(0, 700);
  const lower = detail.toLowerCase();

  if (
    lower.includes("sign in to confirm you’re not a bot") ||
    lower.includes("sign in to confirm you're not a bot") ||
    lower.includes("confirm you're not a bot") ||
    lower.includes("confirm you’re not a bot") ||
    lower.includes("bot check")
  ) {
    return {
      errorCode: "BOT_CHECK",
      error:
        "YouTube blocked the server download with a bot check ('Sign in to confirm you're not a bot'). Upload the MP4 locally to render.",
      errorMm:
        "YouTube မှ server ဒေါင်းလုဒ်ကို Bot စစ်ဆေးမှုဖြင့် ပိတ်ဆို့ထားပါသည်။ MP4 ဖိုင်ကို ကိုယ်တိုင်တင်၍ Render ပြုလုပ်ပါ။",
      detail,
    };
  }

  if (
    lower.includes("sign in") ||
    lower.includes("cookies") ||
    lower.includes("login required") ||
    lower.includes("members-only") ||
    lower.includes("age-restricted") ||
    lower.includes("confirm your age")
  ) {
    return {
      errorCode: "SIGN_IN_REQUIRED",
      error:
        "YouTube requires sign-in or age verification to download this video. Upload the MP4 file locally to render.",
      errorMm:
        "ဤဗီဒီယိုကို ဒေါင်းလုဒ်လုပ်ရန် YouTube Sign-in သို့မဟုတ် အသက်အတည်ပြုချက် လိုအပ်နေပါသည်။ MP4 ဖိုင်ကို ကိုယ်တိုင်တင်ပေးပါ။",
      detail,
    };
  }

  if (
    lower.includes("http error 403") ||
    lower.includes("403 forbidden") ||
    lower.includes("blocked") ||
    lower.includes("ip") && lower.includes("ban") ||
    lower.includes("too many requests") ||
    lower.includes("http error 429")
  ) {
    return {
      errorCode: "BLOCKED_IP",
      error:
        "YouTube returned HTTP 403/429 (blocked server IP or rate limit). Upload the MP4 file locally to render.",
      errorMm:
        "YouTube မှ Server IP ကို ယာယီပိတ်ဆို့ထားပါသည် (403/429)။ MP4 ဖိုင်ကို ကိုယ်တိုင်တင်၍ Render ပြုလုပ်ပါ။",
      detail,
    };
  }

  if (
    lower.includes("private video") ||
    lower.includes("video unavailable") ||
    lower.includes("has been removed")
  ) {
    return {
      errorCode: "PRIVATE_OR_UNAVAILABLE",
      error:
        "This YouTube video is private or unavailable for server download. Upload the MP4 file locally if you have it.",
      errorMm:
        "ဤ YouTube ဗီဒီယိုသည် Private သို့မဟုတ် ဒေါင်းလုဒ်လုပ်၍မရသော အခြေအနေဖြစ်နေပါသည်။",
      detail,
    };
  }

  if (
    lower.includes("exceeds 3-hour") ||
    /does not pass filter/i.test(detail)
  ) {
    return {
      errorCode: "VIDEO_TOO_LONG",
      error:
        "Video exceeds the 3-hour server download limit (or is a live stream). Upload a trimmed MP4 file to render.",
      errorMm:
        "ဗီဒီယိုသည် ၃ နာရီ ကန့်သတ်ချက်ထက် ကျော်လွန်နေပါသည်။",
      detail,
    };
  }

  if (
    lower.includes("file is larger than max-filesize") ||
    lower.includes("1.5 gb") ||
    lower.includes("max-filesize")
  ) {
    return {
      errorCode: "FILE_TOO_LARGE",
      error:
        "Video exceeds the 1.5 GB server download limit. Upload a compressed MP4 file locally to render.",
      errorMm:
        "ဗီဒီယိုဖိုင်အရွယ်အစားသည် 1.5 GB ထက် ကျော်လွန်နေပါသည်။",
      detail,
    };
  }

  if (
    lower.includes("missing binary") ||
    lower.includes("enoent") ||
    lower.includes("spawn")
  ) {
    return {
      errorCode: "MISSING_BINARY",
      error:
        "Server video downloader binary is missing or could not execute. Upload the MP4 file locally to render.",
      errorMm:
        "Server တွင် ဗီဒီယိုဒေါင်းလုဒ်ဆွဲသည့် tool မရှိပါ။ MP4 ဖိုင်ကို ကိုယ်တိုင်တင်ပေးပါ။",
      detail,
    };
  }

  return {
    errorCode: "DOWNLOAD_FAILED",
    error: `Server video download failed: ${detail.split("\n")[0] || "Unable to fetch MP4 stream."}`,
    errorMm:
      "Server မှ YouTube ဗီဒီယို ဒေါင်းလုဒ်ဆွဲခြင်း မအောင်မြင်ပါ။ MP4 ဖိုင်ကို ကိုယ်တိုင်တင်၍ Render ပြုလုပ်ပါ။",
    detail,
  };
}

async function downloadWithYtDlp(
  job: SourceDownloadJob,
  outputMp4Path: string
): Promise<void> {
  const binPath = resolveYtDlpBinaryPath();
  if (!binPath) {
    throw new Error("Missing binary: yt-dlp binary not found in node_modules or PATH.");
  }

  const ffmpegLoc = resolveFfmpegBinaryPath();
  const ytdlp = createYtDlp(binPath);

  job.engine = "yt-dlp";
  job.status = "downloading";
  job.stageText = "Starting yt-dlp (max 720p MP4)...";
  job.progressPercent = Math.max(job.progressPercent, 3);
  job.updatedAt = Date.now();

  const flags: Record<string, string | boolean | number> = {
    noPlaylist: true,
    jsRuntimes: `node:${process.execPath}`,
    format:
      "bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/bv*[height<=720]+ba/b[height<=720]/best[height<=720]/best",
    mergeOutputFormat: "mp4",
    matchFilter: `duration <= ${MAX_VIDEO_DURATION_SEC} & !is_live`,
    maxFilesize: "1536M",
    newline: true,
    noPart: true,
    forceOverwrites: true,
    output: outputMp4Path,
  };

  if (ffmpegLoc) {
    flags.ffmpegLocation = ffmpegLoc;
  }

  const subprocess = ytdlp.exec(job.youtubeUrl, flags, {
    timeout: 20 * 60 * 1000,
  });

  let stderrBuf = "";
  let stdoutBuf = "";

  const handleOutputChunk = (chunk: Buffer | string, isErr: boolean) => {
    const text = chunk.toString();
    if (isErr) {
      stderrBuf = (stderrBuf + text).slice(-4000);
    } else {
      stdoutBuf = (stdoutBuf + text).slice(-4000);
    }

    const lines = text.split(/[\r\n]+/);
    for (const line of lines) {
      const pctMatch = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/i);
      if (pctMatch) {
        const rawPct = Number(pctMatch[1]);
        if (Number.isFinite(rawPct)) {
          // Reserve 92..99% for final MP4 merge verification
          const scaled = Math.min(92, Math.max(4, Math.round(rawPct * 0.9)));
          job.progressPercent = Math.max(job.progressPercent, scaled);
          job.stageText = `Downloading YouTube 720p MP4 (${rawPct.toFixed(1)}%)...`;
          job.updatedAt = Date.now();
        }
      } else if (/\[Merger\]|\[ffmpeg\]|Merging formats/i.test(line)) {
        job.status = "merging";
        job.progressPercent = Math.max(job.progressPercent, 94);
        job.stageText = "Merging video & audio into MP4...";
        job.updatedAt = Date.now();
      } else if (/does not pass filter/i.test(line)) {
        stderrBuf += `\n${line}`;
      }
    }
  };

  subprocess.stdout?.on("data", (d: Buffer | string) => handleOutputChunk(d, false));
  subprocess.stderr?.on("data", (d: Buffer | string) => handleOutputChunk(d, true));

  try {
    await subprocess;
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const allLines = `${stderrBuf}\n${stdoutBuf}\n${errMsg}`
      .split(/[\r\n]+/)
      .map((l) => l.trim())
      .filter(Boolean);
    const errorLines = allLines.filter((l) => /^ERROR:/i.test(l));
    const concise =
      errorLines.length > 0
        ? errorLines.join(" | ")
        : `${stderrBuf}\n${errMsg}`.trim();
    throw new Error(concise || "yt-dlp failed");
  }

  if (!fs.existsSync(outputMp4Path)) {
    // Check if yt-dlp wrote a slightly different extension before merge
    const prefix = `${job.jobId}.`;
    const candidates = (await fs.promises.readdir(SOURCE_CACHE_DIR)).filter(
      (f) => f.startsWith(prefix) && !f.endsWith(".part")
    );
    if (candidates.length > 0) {
      const altPath = resolveSafeSourceFilePath(candidates[0]);
      if (altPath && ffmpegLoc) {
        job.status = "merging";
        job.stageText = "Remuxing stream into fast-seek MP4...";
        await execFileAsync(ffmpegLoc, [
          "-y",
          "-i",
          altPath,
          "-c",
          "copy",
          "-movflags",
          "+faststart",
          outputMp4Path,
        ]);
        await fs.promises.unlink(altPath).catch(() => {});
      }
    }
  }

  if (!fs.existsSync(outputMp4Path)) {
    throw new Error(
      stderrBuf.trim() ||
        "yt-dlp finished without creating an MP4 file (possibly blocked by filter or max-filesize)."
    );
  }
}

async function downloadStreamToFile(
  stream: NodeJS.ReadableStream,
  destPath: string,
  totalExpectedBytes: number,
  onBytes: (bytes: number, totalHint: number) => void
): Promise<number> {
  return new Promise((resolve, reject) => {
    let written = 0;
    const out = fs.createWriteStream(destPath);

    stream.on("data", (chunk: Buffer) => {
      written += chunk.length;
      if (written > MAX_VIDEO_BYTES) {
        out.destroy();
        reject(new Error("Video exceeds 1.5 GB maximum download size."));
        return;
      }
      onBytes(written, totalExpectedBytes);
    });

    stream.on("error", (err) => {
      out.destroy();
      reject(err);
    });
    out.on("error", reject);
    out.on("finish", () => resolve(written));
    stream.pipe(out);
  });
}

async function downloadWithYtdlCore(
  job: SourceDownloadJob,
  outputMp4Path: string
): Promise<void> {
  job.engine = "ytdl-core";
  job.status = "downloading";
  job.stageText = "Fallback: querying YouTube stream via @distube/ytdl-core...";
  job.progressPercent = Math.max(job.progressPercent, 5);
  job.updatedAt = Date.now();

  const ytdl = new Ytdl();
  const info = await ytdl.getInfo(job.youtubeUrl);
  const durationSec = Number(info.videoDetails.lengthSeconds) || 0;
  job.durationSec = durationSec;

  if (durationSec > MAX_VIDEO_DURATION_SEC) {
    throw new Error("Video exceeds 3-hour server download limit.");
  }
  if (info.videoDetails.isLive) {
    throw new Error("Live streams are not supported for server MP4 download.");
  }

  // Prefer single muxed MP4 <= 720p first
  const muxedCandidates = info.formats
    .filter(
      (f: VideoFormat) =>
        !f.isDrm &&
        !f.isOtf &&
        f.hasVideo &&
        f.hasAudio &&
        (f.container === "mp4" || f.mimeType?.includes("video/mp4")) &&
        (f.height || 0) <= 720
    )
    .sort((a: VideoFormat, b: VideoFormat) => (b.height || 0) - (a.height || 0));

  if (muxedCandidates.length > 0) {
    const chosen = muxedCandidates[0];
    const totalExpected = Number(chosen.contentLength) || 0;
    const stream = ytdl.download(info, { format: chosen });
    await downloadStreamToFile(stream, outputMp4Path, totalExpected, (bytes, total) => {
      if (total > 0) {
        const pct = Math.min(95, Math.max(8, Math.round((bytes / total) * 95)));
        job.progressPercent = Math.max(job.progressPercent, pct);
        job.stageText = `Fallback download (${Math.round(
          (bytes / total) * 100
        )}%)...`;
      } else {
        job.stageText = `Fallback download (${(bytes / 1048576).toFixed(1)} MB)...`;
      }
      job.updatedAt = Date.now();
    });
    return;
  }

  // Otherwise download separate video (<=720p) + audio and mux with ffmpeg
  const ffmpegLoc = resolveFfmpegBinaryPath();
  if (!ffmpegLoc) {
    throw new Error(
      "No combined <=720p MP4 format available and ffmpeg binary missing for muxing."
    );
  }

  const videoOnly = info.formats
    .filter(
      (f: VideoFormat) =>
        !f.isDrm && !f.isOtf && f.hasVideo && !f.hasAudio && (f.height || 0) <= 720
    )
    .sort((a: VideoFormat, b: VideoFormat) => {
      const aMp4 = a.container === "mp4" ? 1 : 0;
      const bMp4 = b.container === "mp4" ? 1 : 0;
      if ((b.height || 0) !== (a.height || 0)) {
        return (b.height || 0) - (a.height || 0);
      }
      return bMp4 - aMp4;
    });

  const audioOnly = info.formats
    .filter((f: VideoFormat) => !f.isDrm && !f.isOtf && !f.hasVideo && f.hasAudio)
    .sort(
      (a: VideoFormat, b: VideoFormat) =>
        (b.audioBitrate || 0) - (a.audioBitrate || 0)
    );

  if (videoOnly.length === 0 || audioOnly.length === 0) {
    throw new Error("No downloadable <=720p video/audio streams found via ytdl-core.");
  }

  const tmpVid = resolveSafeSourceFilePath(`${job.jobId}_vid.tmp`)!;
  const tmpAud = resolveSafeSourceFilePath(`${job.jobId}_aud.tmp`)!;

  try {
    await downloadStreamToFile(
      ytdl.download(info, { format: videoOnly[0] }),
      tmpVid,
      Number(videoOnly[0].contentLength) || 0,
      (bytes, total) => {
        if (total > 0) {
          job.progressPercent = Math.min(70, Math.max(8, Math.round((bytes / total) * 70)));
        }
        job.stageText = "Downloading 720p video stream (ytdl-core)...";
        job.updatedAt = Date.now();
      }
    );

    await downloadStreamToFile(
      ytdl.download(info, { format: audioOnly[0] }),
      tmpAud,
      Number(audioOnly[0].contentLength) || 0,
      (bytes, total) => {
        if (total > 0) {
          job.progressPercent = Math.min(90, 70 + Math.round((bytes / total) * 20));
        }
        job.stageText = "Downloading audio stream (ytdl-core)...";
        job.updatedAt = Date.now();
      }
    );

    job.status = "merging";
    job.progressPercent = 94;
    job.stageText = "Merging video & audio into MP4...";
    job.updatedAt = Date.now();

    await execFileAsync(ffmpegLoc, [
      "-y",
      "-i",
      tmpVid,
      "-i",
      tmpAud,
      "-c:v",
      videoOnly[0].container === "mp4" ? "copy" : "libx264",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart",
      outputMp4Path,
    ]);
  } finally {
    await fs.promises.unlink(tmpVid).catch(() => {});
    await fs.promises.unlink(tmpAud).catch(() => {});
  }
}

async function runDownloadPipeline(
  job: SourceDownloadJob,
  outputMp4Path: string
): Promise<void> {
  let ytDlpErrorMsg = "";
  try {
    await downloadWithYtDlp(job, outputMp4Path);
  } catch (ytDlpErr: unknown) {
    ytDlpErrorMsg =
      ytDlpErr instanceof Error ? ytDlpErr.message : String(ytDlpErr);
    console.warn(`[source-youtube:${job.jobId}] yt-dlp failed, trying ytdl-core fallback:`, ytDlpErrorMsg);

    // Don't retry with fallback if duration/size clearly exceeded limits
    const classifiedFirst = classifyDownloadError(ytDlpErrorMsg);
    if (
      classifiedFirst.errorCode === "VIDEO_TOO_LONG" ||
      classifiedFirst.errorCode === "FILE_TOO_LARGE"
    ) {
      Object.assign(job, {
        status: "failed" as const,
        progressPercent: 0,
        stageText: classifiedFirst.error,
        ...classifiedFirst,
        updatedAt: Date.now(),
      });
      return;
    }

    try {
      await downloadWithYtdlCore(job, outputMp4Path);
    } catch (ytdlErr: unknown) {
      const ytdlMsg =
        ytdlErr instanceof Error ? ytdlErr.message : String(ytdlErr);
      const combinedDetail = `yt-dlp: ${ytDlpErrorMsg.slice(0, 320)}\nfallback ytdl-core: ${ytdlMsg.slice(0, 320)}`;
      const classified = classifyDownloadError(
        ytDlpErrorMsg || ytdlMsg
      );
      Object.assign(job, {
        status: "failed" as const,
        progressPercent: 0,
        stageText: classified.error,
        errorCode: classified.errorCode,
        error: classified.error,
        errorMm: classified.errorMm,
        detail: combinedDetail,
        updatedAt: Date.now(),
      });
      return;
    }
  }

  try {
    const stat = await fs.promises.stat(outputMp4Path);
    if (stat.size <= 0) {
      throw new Error("Downloaded MP4 file was empty (0 bytes).");
    }
    if (stat.size > MAX_VIDEO_BYTES) {
      await fs.promises.unlink(outputMp4Path).catch(() => {});
      throw new Error("Downloaded file exceeds 1.5 GB limit.");
    }

    job.filePath = outputMp4Path;
    job.fileSizeBytes = stat.size;
    job.videoUrl = `/api/source/${encodeURIComponent(job.jobId)}/video`;
    job.status = "ready";
    job.progressPercent = 100;
    job.stageText = `Ready (${(stat.size / 1048576).toFixed(1)} MB MP4)`;
    job.updatedAt = Date.now();
  } catch (verifyErr: unknown) {
    const msg =
      verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
    const classified = classifyDownloadError(msg);
    Object.assign(job, {
      status: "failed" as const,
      progressPercent: 0,
      stageText: classified.error,
      ...classified,
      updatedAt: Date.now(),
    });
  }
}

export function startYoutubeSourceDownload(videoId: string): SourceDownloadJob {
  startSourceCleanupScheduler();

  // Reuse ready cached download for the same videoId if still valid & on disk
  const existingId = activeJobsByVideoId.get(videoId);
  if (existingId) {
    const existing = jobsMap.get(existingId);
    if (existing) {
      if (
        existing.status === "ready" &&
        existing.filePath &&
        fs.existsSync(existing.filePath)
      ) {
        return existing;
      }
      if (
        existing.status === "queued" ||
        existing.status === "downloading" ||
        existing.status === "merging"
      ) {
        return existing;
      }
    }
  }

  const rand = crypto.randomBytes(4).toString("hex");
  const safeVid = videoId.replace(/[^A-Za-z0-9_-]/g, "");
  const jobId = `yt_${safeVid}_${Date.now().toString(36)}_${rand}`;
  const normalizedUrl = `https://www.youtube.com/watch?v=${safeVid}`;
  const outputMp4Path = resolveSafeSourceFilePath(`${jobId}.mp4`);

  if (!outputMp4Path) {
    throw new Error("Could not resolve safe temp path for download.");
  }

  const job: SourceDownloadJob = {
    jobId,
    videoId: safeVid,
    youtubeUrl: normalizedUrl,
    status: "queued",
    progressPercent: 1,
    stageText: "Queued server YouTube MP4 download...",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  jobsMap.set(jobId, job);
  activeJobsByVideoId.set(safeVid, jobId);

  void runDownloadPipeline(job, outputMp4Path);
  return job;
}

export function getYoutubeSourceJob(jobId: string): SourceDownloadJob | null {
  if (!isValidJobId(jobId)) return null;
  const job = jobsMap.get(jobId);
  if (!job) return null;

  // Verify cached file wasn't evicted
  if (job.status === "ready" && (!job.filePath || !fs.existsSync(job.filePath))) {
    job.status = "failed";
    job.errorCode = "EXPIRED";
    job.error = "Temporary downloaded video expired after 24h. Please retry or upload MP4.";
    job.errorMm = "ယာယီဒေါင်းလုဒ်ဖိုင် သက်တမ်းကုန်သွားပါပြီ။";
  }
  return job;
}
