import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile, toBlobURL } from '@ffmpeg/util';

let ffmpegInstance: FFmpeg | null = null;
let ffmpegLoadPromise: Promise<FFmpeg> | null = null;

export function pickMp4OrWebmRecorderMime(): {
  mimeType: string;
  isDirectMp4: boolean;
} {
  if (typeof MediaRecorder === 'undefined') {
    return { mimeType: '', isDirectMp4: false };
  }

  const directMp4Candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1.4D401E,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4;codecs=h264,aac',
  ];

  for (const mime of directMp4Candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return { mimeType: mime, isDirectMp4: true };
    }
  }

  // Prefer VP8/Opus WebM for fast browser transcode via ffmpeg.wasm when H.264 MP4 is unavailable
  const webmCandidates = [
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm',
  ];

  for (const mime of webmCandidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return { mimeType: mime, isDirectMp4: false };
    }
  }

  if (MediaRecorder.isTypeSupported('video/mp4')) {
    return { mimeType: 'video/mp4', isDirectMp4: true };
  }

  return { mimeType: '', isDirectMp4: false };
}

async function getLoadedFFmpeg(): Promise<FFmpeg> {
  if (ffmpegInstance && ffmpegInstance.loaded) {
    return ffmpegInstance;
  }
  if (ffmpegLoadPromise) {
    return ffmpegLoadPromise;
  }

  ffmpegLoadPromise = (async () => {
    const ffmpeg = new FFmpeg();
    const baseUrl = `${window.location.origin}/ffmpeg`;
    const coreURL = await toBlobURL(`${baseUrl}/ffmpeg-core.js`, 'text/javascript');
    const wasmURL = await toBlobURL(`${baseUrl}/ffmpeg-core.wasm`, 'application/wasm');
    await ffmpeg.load({ coreURL, wasmURL });
    ffmpegInstance = ffmpeg;
    return ffmpeg;
  })();

  try {
    return await ffmpegLoadPromise;
  } catch (err) {
    ffmpegLoadPromise = null;
    throw err;
  }
}

export interface Mp4TranscodeOptions {
  resolution?: '1080p' | '720p';
  audioBitrateKbps?: 128 | 160 | 192;
}

export async function convertWebmToMp4(
  webmBlob: Blob,
  onProgress?: (percent: number, stageText: string) => void,
  options: Mp4TranscodeOptions = {}
): Promise<Blob> {
  const resolution = options.resolution || '1080p';
  const audioKbps = options.audioBitrateKbps || (resolution === '1080p' ? 192 : 128);
  const videoTargetBitrate = resolution === '1080p' ? '8000k' : '5000k';
  const videoMaxrate = resolution === '1080p' ? '10000k' : '6500k';
  const videoBufsize = resolution === '1080p' ? '16000k' : '10000k';
  const crfVal = resolution === '1080p' ? '18' : '20';

  onProgress?.(5, `Loading ffmpeg.wasm H.264 (${resolution}) + ${audioKbps}k AAC encoder...`);
  const ffmpeg = await getLoadedFFmpeg();

  const handleProgress = ({ progress }: { progress: number }) => {
    const clamped = Math.max(0, Math.min(1, Number(progress) || 0));
    const pct = Math.min(99, Math.max(10, Math.round(clamped * 100)));
    onProgress?.(pct, `Transcoding WebM → ${resolution} H.264 + AAC MP4 (${pct}%)...`);
  };

  ffmpeg.on('progress', handleProgress);

  const inputName = `recap_in_${Date.now()}.webm`;
  const outputName = `recap_out_${Date.now()}.mp4`;

  try {
    await ffmpeg.writeFile(inputName, await fetchFile(webmBlob));
    onProgress?.(12, `Encoding crisp ${resolution} H.264 (~${videoTargetBitrate}) & ${audioKbps}k AAC...`);

    const exitCode = await ffmpeg.exec([
      '-i',
      inputName,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      crfVal,
      '-b:v',
      videoTargetBitrate,
      '-maxrate',
      videoMaxrate,
      '-bufsize',
      videoBufsize,
      '-r',
      '30',
      '-pix_fmt',
      'yuv420p',
      '-af',
      'aresample=async=1:first_pts=0',
      '-c:a',
      'aac',
      '-b:a',
      `${audioKbps}k`,
      '-movflags',
      '+faststart',
      outputName,
    ]);

    if (exitCode !== 0) {
      throw new Error(`ffmpeg.wasm exited with status ${exitCode}`);
    }

    const fileData = await ffmpeg.readFile(outputName);
    const bytes =
      fileData instanceof Uint8Array
        ? new Uint8Array(fileData)
        : new TextEncoder().encode(String(fileData));

    onProgress?.(100, `MP4 (${resolution} H.264 + ${audioKbps}k AAC) encoding complete.`);
    return new Blob([bytes], { type: 'video/mp4' });
  } finally {
    ffmpeg.off('progress', handleProgress);
    await ffmpeg.deleteFile(inputName).catch(() => {});
    await ffmpeg.deleteFile(outputName).catch(() => {});
  }
}
