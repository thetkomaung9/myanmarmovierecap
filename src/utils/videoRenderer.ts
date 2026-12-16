import { MovieRecapProject } from '../data/recapCatalog';
import { recordProjectExport } from './exportHistoryStore';
import { convertWebmToMp4, pickMp4OrWebmRecorderMime } from './mp4Transcoder';
import { SavedRenderRecord, probeVideoMetadata, saveRender } from './renderStore';
import {
  AtomicSyncUnit,
  ExportResolution,
  LogoCorner,
  OutputRatio,
  SubtitleSize,
  SubtitleStyle,
  buildEpisodeMp4FileName,
  buildSrtContent,
  formatShortTime,
  getOutputCanvasSize,
  getProjectSyncWindow,
  mmNumber,
  recalculateSmartSyncUnits,
  sanitizeFileSlug,
  selectRecapUnitsForTargetDuration,
  wrapMyanmarTextMaxTwoLines,
} from './smartSyncEngine';
import { extractApiErrorPayload, extractRateLimitUrl } from './streamApiCall';
import { synthesizeUnitTtsWithFitCheck } from './ttsAutoFit';

export function drawBurmeseSubtitleOverlay(
  ctx: CanvasRenderingContext2D,
  text: string,
  width: number,
  height: number,
  ratio: OutputRatio,
  sizePreset: SubtitleSize,
  stylePreset: SubtitleStyle
) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return;

  const baseScale = Math.min(width, height) / 1080;
  const sizeBase = sizePreset === 'S' ? 30 : sizePreset === 'L' ? 44 : 36;
  const fontSize = Math.max(
    20,
    Math.round(sizeBase * baseScale * (ratio === '9:16' ? 1.06 : 1.0))
  );
  const lineHeight = Math.round(fontSize * 1.52);
  const maxTextWidth = width * (ratio === '9:16' ? 0.88 : 0.82);

  ctx.save();
  ctx.font = `700 ${fontSize}px "Noto Sans Myanmar", sans-serif`;
  const lines = wrapMyanmarTextMaxTwoLines(
    (s) => ctx.measureText(s).width,
    clean,
    maxTextWidth
  );
  if (lines.length === 0) {
    ctx.restore();
    return;
  }

  // Position higher on 9:16 so TikTok / Reels / Shorts bottom chrome never obscures subtitles
  const bottomAnchorY = ratio === '9:16' ? height * 0.8 : height * 0.92;
  const centerX = width / 2;

  if (stylePreset === 'box') {
    const measuredWidths = lines.map((l) => ctx.measureText(l).width);
    const maxLineW = Math.max(...measuredWidths, 120);
    const padX = Math.round(fontSize * 0.8);
    const padY = Math.round(fontSize * 0.36);
    const boxWidth = Math.min(
      maxTextWidth + padX * 2,
      Math.max(maxLineW + padX * 2, 160)
    );
    const boxHeight = lines.length * lineHeight + padY * 2;
    const boxX = centerX - boxWidth / 2;
    const boxY = bottomAnchorY - boxHeight;

    ctx.fillStyle = 'rgba(6, 8, 13, 0.84)';
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(boxX, boxY, boxWidth, boxHeight, 10);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#FFFFFF';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    lines.forEach((line, idx) => {
      ctx.fillText(line, centerX, boxY + padY + idx * lineHeight);
    });
  } else {
    // Broadcast outline + soft shadow style
    const totalH = lines.length * lineHeight;
    const topY = bottomAnchorY - totalH;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.lineJoin = 'round';
    ctx.miterLimit = 2;

    lines.forEach((line, idx) => {
      const ly = topY + idx * lineHeight;
      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.88)';
      ctx.shadowBlur = Math.max(6, Math.round(fontSize * 0.25));
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 2;
      ctx.strokeStyle = '#000000';
      ctx.lineWidth = Math.max(5, Math.round(fontSize * 0.22));
      ctx.strokeText(line, centerX, ly);
      ctx.restore();

      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(line, centerX, ly);
    });
  }

  ctx.restore();
}

export interface RenderProjectMp4Options {
  project: MovieRecapProject;
  effectiveVideoUrl?: string | null;
  exportResolution?: ExportResolution;
  exportOutputRatio?: OutputRatio;
  subtitleSize?: SubtitleSize;
  subtitleStyle?: SubtitleStyle;
  showTitleBanner?: boolean;
  logoCorner?: LogoCorner;
  logoImageDataUrl?: string;
  introCardEnabled?: boolean;
  outroCardEnabled?: boolean;
  outroSubscribeText?: string;
  duckOriginalAudio?: boolean;
  bgmFile?: File | null;
  bgmVolumePercent?: number;
  bgmFadeEnabled?: boolean;
  burnSubtitles?: boolean;
  includeAutoTtsBeforeRender?: boolean;
  exportDurationPerUnitCap?: 'full' | 'fast_preview';
  shouldCancel?: () => boolean;
  onProgress?: (info: {
    percent: number;
    stage: string;
    etaText: string;
  }) => void;
  onProjectUpdated?: (updated: MovieRecapProject) => void;
  onRateLimitError?: (errorMsg: string, rateLimitUrl: string) => void;
}

export interface RenderProjectMp4Result {
  savedRecord: SavedRenderRecord;
  blob: Blob;
  fileName: string;
  srtText: string;
  srtFileName: string;
  updatedProject: MovieRecapProject;
}

export function resolveEpisodeIntroOutro(project: MovieRecapProject): {
  isEpisode: boolean;
  episodeBadgeText: string;
  introMainTitle: string;
  introSubTitle: string;
  defaultOutroText: string;
} {
  const isEpisode = Boolean(project.seriesId && project.episodeNumber);
  if (!isEpisode) {
    return {
      isEpisode: false,
      episodeBadgeText: project.overlays.extraText || '',
      introMainTitle:
        project.myanmarTitle || project.overlays.titleText || project.englishTitle,
      introSubTitle: project.englishTitle || '',
      defaultOutroText:
        project.overlays.outroSubscribeText ||
        'Subscribe & Follow · နောက်ထပ် ဇာတ်လမ်းအကျဉ်းများအတွက် Subscribe လုပ်ထားပါ',
    };
  }

  const epNum = Math.max(1, Number(project.episodeNumber || 1));
  const totalEps = Math.max(epNum, Number(project.totalEpisodes || epNum));
  const mmDigit = mmNumber(epNum);
  const badgeText =
    project.overlays.extraText?.trim() || `အပိုင်း (${mmDigit})`;
  const seriesDisplayTitle =
    project.seriesTitleMm?.trim() ||
    project.seriesTitleEn?.trim() ||
    project.myanmarTitle ||
    project.englishTitle;
  const introMainTitle = `${seriesDisplayTitle} — အပိုင်း (${mmDigit})`;
  const introSubTitle =
    project.myanmarTitle && project.myanmarTitle !== seriesDisplayTitle
      ? `${project.myanmarTitle}${project.englishTitle ? ` · ${project.englishTitle}` : ''}`
      : project.englishTitle || '';
  const isLastEpisode = epNum >= totalEps;
  const defaultOutroText = isLastEpisode
    ? 'ဇာတ်သိမ်းပိုင်း'
    : 'နောက်အပိုင်း ဆက်ကြည့်ပါ';

  return {
    isEpisode: true,
    episodeBadgeText: badgeText,
    introMainTitle,
    introSubTitle,
    defaultOutroText,
  };
}

export async function renderProjectToMp4(
  options: RenderProjectMp4Options
): Promise<RenderProjectMp4Result> {
  const {
    project,
    effectiveVideoUrl = project.sourceVideoUrl || null,
    exportResolution = project.overlays.exportResolution || '1080p',
    exportOutputRatio = project.overlays.outputRatio || '16:9',
    subtitleSize = project.overlays.subtitleSize || 'M',
    subtitleStyle = project.overlays.subtitleStyle || 'outline',
    showTitleBanner = true,
    logoCorner = project.overlays.logoCorner || 'top-right',
    logoImageDataUrl = project.overlays.logoImageDataUrl,
    introCardEnabled = project.seriesId
      ? project.overlays.introCardEnabled ?? true
      : Boolean(project.overlays.introCardEnabled),
    outroCardEnabled = project.seriesId
      ? project.overlays.outroCardEnabled ?? true
      : Boolean(project.overlays.outroCardEnabled),
    outroSubscribeText,
    duckOriginalAudio = project.overlays.duckOriginalAudio ?? true,
    bgmFile = null,
    bgmVolumePercent = project.overlays.bgmVolumePercent ?? 18,
    bgmFadeEnabled = project.overlays.bgmFadeEnabled ?? true,
    burnSubtitles = true,
    includeAutoTtsBeforeRender = true,
    exportDurationPerUnitCap = 'full',
    shouldCancel = () => false,
    onProgress,
    onProjectUpdated,
    onRateLimitError,
  } = options;

  const episodeCopy = resolveEpisodeIntroOutro(project);
  const resolvedOutroText =
    (outroSubscribeText && outroSubscribeText.trim()) ||
    project.overlays.outroSubscribeText?.trim() ||
    episodeCopy.defaultOutroText;
  const resolvedBadgeText = episodeCopy.episodeBadgeText;

  const targetVideoBps = exportResolution === '1080p' ? 8_000_000 : 5_000_000;
  const targetAudioBps = exportResolution === '1080p' ? 192_000 : 128_000;

  const renderStartedAtPerf = performance.now();
  const emitProgress = (pct: number, stage: string) => {
    let etaText = 'Estimating...';
    if (pct >= 99) {
      etaText = 'Finalizing...';
    } else if (pct >= 4) {
      const elapsedSec = (performance.now() - renderStartedAtPerf) / 1000;
      const totalEstimatedSec = (elapsedSec / pct) * 100;
      const remainingSec = Math.max(1, Math.round(totalEstimatedSec - elapsedSec));
      etaText = `~${formatShortTime(remainingSec)} remaining`;
    }
    onProgress?.({ percent: pct, stage, etaText });
  };

  emitProgress(2, 'Initializing 30fps MP4 compositor...');

  // Ensure Noto Sans Myanmar bold font is loaded before Canvas rendering
  if (typeof document !== 'undefined' && document.fonts) {
    await document.fonts.ready;
    await Promise.allSettled([
      document.fonts.load('700 40px "Noto Sans Myanmar"'),
      document.fonts.load('600 32px "Noto Sans Myanmar"'),
    ]);
  }

  const isRecapMode = project.jobMode === 'recap';
  let workingUnits: AtomicSyncUnit[] = isRecapMode
    ? selectRecapUnitsForTargetDuration(
        [...project.units],
        project.targetRecapMinutes,
        project.sourceDurationMinutes
      )
    : [...project.units];

  if (workingUnits.length === 0) {
    throw new Error('No scenes/segments found to render.');
  }

  let currentProjectState = project;

  // Step 1: Synthesize & auto-fit Burmese TTS voice for any segment missing audio
  if (includeAutoTtsBeforeRender) {
    const totalToSynthesize = workingUnits.length;
    let detectedEngine: 'edge' | 'gemini' = project.ttsEngine || 'edge';
    for (let i = 0; i < totalToSynthesize; i++) {
      if (shouldCancel()) throw new Error('Render cancelled by user.');
      const u = workingUnits[i];
      if (!u.audioDataUrl) {
        emitProgress(
          Math.max(2, Math.round((i / totalToSynthesize) * 20)),
          `STEP 1/3 · Synthesizing & Fitting Burmese TTS (${i + 1}/${totalToSynthesize}) — ID ${String(u.id).padStart(5, '0')}`
        );
        try {
          const fitRes = await synthesizeUnitTtsWithFitCheck({
            unit: u,
            voicePersona: project.voicePersona,
            shortPauses: project.overlays.shortPauses,
            edgeRatePercent: project.edgeRatePercent,
            storyContext: project.storyContext,
            skipAiShorten: Boolean(
              project.scriptExactWords || project.storyAdaptMode === 'exact'
            ),
            onStatus: (msg) =>
              emitProgress(
                Math.max(2, Math.round(((i + 0.5) / totalToSynthesize) * 22)),
                msg
              ),
          });
          if (fitRes.engine) detectedEngine = fitRes.engine;
          if (fitRes.audioDataUrl) {
            workingUnits[i] = {
              ...u,
              translation: fitRes.translation,
              audioDataUrl: fitRes.audioDataUrl,
              rawTtsDuration: fitRes.rawTtsDuration,
              ttsDuration: fitRes.ttsDuration,
              ttsRatePercent: fitRes.ttsRatePercent,
              fitStatus: fitRes.fitStatus,
            };
          }
        } catch (ttsErr) {
          const payload = extractApiErrorPayload(ttsErr);
          if (payload?.code === 'DAILY_QUOTA_EXCEEDED') {
            const msg =
              typeof payload.error === 'string'
                ? payload.error
                : 'Daily Gemini Free Tier quota exhausted.';
            onRateLimitError?.(
              msg,
              extractRateLimitUrl(payload, msg) || 'https://ai.dev/rate-limit'
            );
            break;
          }
        }
      }
      const pct = Math.round(((i + 1) / totalToSynthesize) * 22);
      emitProgress(
        pct,
        `STEP 1/3 · Prepared Burmese voice ${i + 1}/${totalToSynthesize}`
      );
    }

    const syncWin = getProjectSyncWindow(project);
    const updatedById = new Map(workingUnits.map((item) => [item.id, item]));
    const mergedProjectUnits = recalculateSmartSyncUnits(
      project.units.map((orig) => updatedById.get(orig.id) || orig),
      {
        edgeRatePercent: project.edgeRatePercent,
        shortPauses: project.overlays.shortPauses,
        maxVideoSpeed: project.maxVideoSpeed,
        maxVideoSlow: project.maxVideoSlow,
        recapMode: isRecapMode,
        ...syncWin,
      }
    );

    currentProjectState = {
      ...project,
      ttsEngine: detectedEngine,
      overlays: {
        ...project.overlays,
        exportResolution,
        outputRatio: exportOutputRatio,
        subtitleSize,
        subtitleStyle,
        logoImageDataUrl,
        logoCorner,
        introCardEnabled,
        outroCardEnabled,
        outroSubscribeText: resolvedOutroText,
        extraText: resolvedBadgeText || project.overlays.extraText,
        duckOriginalAudio,
        bgmVolumePercent,
        bgmFadeEnabled,
      },
      units: mergedProjectUnits,
    };
    onProjectUpdated?.(currentProjectState);

    workingUnits = recalculateSmartSyncUnits(workingUnits, {
      edgeRatePercent: project.edgeRatePercent,
      shortPauses: project.overlays.shortPauses,
      maxVideoSpeed: project.maxVideoSpeed,
      maxVideoSlow: project.maxVideoSlow,
      recapMode: isRecapMode,
      ...syncWin,
    });
  }

  // Step 2: Prepare Canvas (1080p or 720p @ 30fps) & MediaRecorder
  const { mimeType: chosenMime, isDirectMp4 } = pickMp4OrWebmRecorderMime();
  const ratio = exportOutputRatio;
  const [width, height] = getOutputCanvasSize(
    ratio,
    1920,
    1080,
    exportResolution
  );

  emitProgress(
    23,
    isDirectMp4
      ? `STEP 2/3 · Recording ${exportResolution} (${width}×${height}) @ 30fps H.264 MP4...`
      : `STEP 2/3 · Recording ${exportResolution} (${width}×${height}) @ 30fps (encodes H.264+AAC .mp4 next)...`
  );

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not initialize 2D rendering context.');

  const loadImageSafe = (src?: string): Promise<HTMLImageElement | null> => {
    if (!src) return Promise.resolve(null);
    return new Promise((resolve) => {
      const img = new Image();
      if (!src.startsWith('data:') && !src.startsWith('blob:')) {
        img.crossOrigin = 'anonymous';
      }
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  };

  const createStyledFallbackImage = async (
    idx: number
  ): Promise<HTMLImageElement | null> => {
    const phCanvas = document.createElement('canvas');
    phCanvas.width = width;
    phCanvas.height = height;
    const pctx = phCanvas.getContext('2d');
    if (!pctx) return null;
    const palettes = [
      ['#0F172A', '#1E3A8A', '#0EA5E9'],
      ['#1E1B4B', '#581C87', '#F59E0B'],
      ['#064E3B', '#0F766E', '#38BDF8'],
      ['#3B0764', '#831843', '#FB7185'],
    ];
    const [c1, c2, accent] = palettes[idx % palettes.length];
    const grad = pctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, c1);
    grad.addColorStop(0.65, c2);
    grad.addColorStop(1, '#090D16');
    pctx.fillStyle = grad;
    pctx.fillRect(0, 0, width, height);

    pctx.strokeStyle = `${accent}66`;
    pctx.lineWidth = 4;
    pctx.strokeRect(32, 32, width - 64, height - 64);

    const titleSize = Math.round(Math.min(width, height) * 0.044);
    pctx.font = `700 ${titleSize}px "Noto Sans Myanmar", sans-serif`;
    pctx.fillStyle = '#FFFFFF';
    pctx.textAlign = 'center';
    pctx.textBaseline = 'middle';
    pctx.fillText(
      `Scene ${idx + 1} · ${project.myanmarTitle || project.englishTitle}`,
      width / 2,
      height * 0.44,
      width * 0.8
    );
    return loadImageSafe(phCanvas.toDataURL('image/png'));
  };

  const [bgImg, logoImg] = await Promise.all([
    loadImageSafe(project.thumbnailUrl),
    loadImageSafe(logoImageDataUrl),
  ]);
  const sceneImgMap = new Map<number, HTMLImageElement>();
  const sceneVideoMap = new Map<number, HTMLVideoElement>();
  await Promise.all(
    workingUnits.map(async (u, idx) => {
      if (u.veoClipUrl) {
        const vEl = document.createElement('video');
        vEl.src = u.veoClipUrl;
        vEl.muted = true;
        vEl.loop = true;
        vEl.playsInline = true;
        vEl.preload = 'auto';
        await new Promise<void>((res) => {
          vEl.onloadeddata = () => res();
          vEl.onerror = () => res();
          window.setTimeout(res, 1500);
        });
        if (vEl.videoWidth > 0) {
          sceneVideoMap.set(u.id, vEl);
        }
      }
      if (u.imageUrl) {
        const loaded = await loadImageSafe(u.imageUrl);
        if (loaded) {
          sceneImgMap.set(u.id, loaded);
          return;
        }
      }
      if (project.jobMode === 'story') {
        const fallback = await createStyledFallbackImage(idx);
        if (fallback) sceneImgMap.set(u.id, fallback);
      }
    })
  );

  let sourceVideoEl: HTMLVideoElement | null = null;
  if (effectiveVideoUrl) {
    sourceVideoEl = document.createElement('video');
    if (
      !effectiveVideoUrl.startsWith('blob:') &&
      !effectiveVideoUrl.startsWith('/')
    ) {
      sourceVideoEl.crossOrigin = 'anonymous';
    }
    sourceVideoEl.src = effectiveVideoUrl;
    sourceVideoEl.muted = false;
    sourceVideoEl.volume = 1.0;
    sourceVideoEl.playsInline = true;
    sourceVideoEl.preload = 'auto';
    await new Promise<void>((resolve) => {
      if (!sourceVideoEl) return resolve();
      const done = () => resolve();
      sourceVideoEl.onloadeddata = done;
      sourceVideoEl.onerror = done;
      window.setTimeout(done, 1800);
    });
  }

  const seekSourceVideo = async (targetSec: number, speed: number) => {
    if (
      !sourceVideoEl ||
      !Number.isFinite(sourceVideoEl.duration) ||
      sourceVideoEl.duration <= 0
    ) {
      return;
    }
    const safeDur = Math.max(0.5, sourceVideoEl.duration);
    const clampedTarget =
      targetSec < safeDur - 0.2 ? Math.max(0, targetSec) : targetSec % safeDur;

    await new Promise<void>((resolve) => {
      if (!sourceVideoEl) return resolve();
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        sourceVideoEl?.removeEventListener('seeked', finish);
        resolve();
      };
      sourceVideoEl.addEventListener('seeked', finish);
      sourceVideoEl.currentTime = clampedTarget;
      window.setTimeout(finish, 320);
    });

    sourceVideoEl.playbackRate = Math.max(0.5, Math.min(2.0, speed || 1.0));
    await sourceVideoEl.play().catch(() => {});
  };

  // Setup WebAudio mixing graph (-14 LUFS loudness safety)
  const audioCtx = new AudioContext();
  const destNode = audioCtx.createMediaStreamDestination();

  const masterLimiter = audioCtx.createDynamicsCompressor();
  masterLimiter.threshold.value = -12;
  masterLimiter.knee.value = 18;
  masterLimiter.ratio.value = 6;
  masterLimiter.attack.value = 0.004;
  masterLimiter.release.value = 0.12;
  masterLimiter.connect(destNode);

  const narrationGain = audioCtx.createGain();
  narrationGain.gain.value = Math.max(
    0.5,
    Math.min(2.5, project.overlays.voiceVolumePercent / 100)
  );
  narrationGain.connect(masterLimiter);

  let origAudioGain: GainNode | null = null;
  if (sourceVideoEl) {
    try {
      const mediaSource = audioCtx.createMediaElementSource(sourceVideoEl);
      origAudioGain = audioCtx.createGain();
      origAudioGain.gain.value = duckOriginalAudio ? 0.1 : 0.45;
      mediaSource.connect(origAudioGain);
      origAudioGain.connect(masterLimiter);
    } catch {
      sourceVideoEl.muted = true;
    }
  }

  let bgmSourceNode: AudioBufferSourceNode | null = null;
  let bgmGainNode: GainNode | null = null;
  if (bgmFile && bgmVolumePercent > 0) {
    try {
      const bgmBuf = await audioCtx.decodeAudioData(await bgmFile.arrayBuffer());
      bgmSourceNode = audioCtx.createBufferSource();
      bgmSourceNode.buffer = bgmBuf;
      bgmSourceNode.loop = true;

      bgmGainNode = audioCtx.createGain();
      const targetBgmVol = Math.max(
        0,
        Math.min(1, (bgmVolumePercent / 100) * 0.45)
      );
      const nowT = audioCtx.currentTime;
      if (bgmFadeEnabled) {
        bgmGainNode.gain.setValueAtTime(0.001, nowT);
        bgmGainNode.gain.linearRampToValueAtTime(targetBgmVol, nowT + 1.5);
      } else {
        bgmGainNode.gain.setValueAtTime(targetBgmVol, nowT);
      }

      bgmSourceNode.connect(bgmGainNode);
      bgmGainNode.connect(masterLimiter);
      bgmSourceNode.start(nowT);
    } catch {
      // Ignore invalid BGM file
    }
  }

  const computeLoudnessGainForBuffer = (buf: AudioBuffer): number => {
    const channel = buf.getChannelData(0);
    if (!channel || channel.length === 0) return 1.0;
    let sumSq = 0;
    let peak = 0;
    const step = Math.max(1, Math.floor(channel.length / 8000));
    let count = 0;
    for (let idx = 0; idx < channel.length; idx += step) {
      const sample = Math.abs(channel[idx]);
      sumSq += sample * sample;
      if (sample > peak) peak = sample;
      count++;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, count));
    if (rms < 0.005) return 1.0;
    const targetRms = 0.2;
    const desiredGain = targetRms / rms;
    const peakCeilingGain = peak > 0 ? 0.92 / peak : 2.2;
    return Math.max(0.75, Math.min(2.4, desiredGain, peakCeilingGain));
  };

  // Pre-decode all narration clips BEFORE starting recording
  emitProgress(
    24,
    'STEP 2/3 · Preparing Burmese narration audio for exact sync...'
  );
  const preDecodedNarration = new Map<AtomicSyncUnit['id'], AudioBuffer>();
  for (const u of workingUnits) {
    if (!u.audioDataUrl) continue;
    try {
      const ab = await (await fetch(u.audioDataUrl)).arrayBuffer();
      preDecodedNarration.set(u.id, await audioCtx.decodeAudioData(ab));
    } catch {
      // Skip unreadable clip
    }
  }

  const canvasStream = canvas.captureStream(30);
  const combinedStream = new MediaStream([
    ...canvasStream.getVideoTracks(),
    ...destNode.stream.getAudioTracks(),
  ]);

  const recordedChunks: BlobPart[] = [];
  const recorderOptions: MediaRecorderOptions = chosenMime
    ? {
        mimeType: chosenMime,
        videoBitsPerSecond: targetVideoBps,
        audioBitsPerSecond: targetAudioBps,
      }
    : {
        videoBitsPerSecond: targetVideoBps,
        audioBitsPerSecond: targetAudioBps,
      };

  const recorder = new MediaRecorder(combinedStream, recorderOptions);
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) {
      recordedChunks.push(e.data);
    }
  };

  const recorderStoppedPromise = new Promise<Blob>((resolve) => {
    recorder.onstop = () => {
      const finalBlob = new Blob(recordedChunks, {
        type: chosenMime || 'video/webm',
      });
      resolve(finalBlob);
    };
  });

  recorder.start(250);

  const drawChannelBranding = () => {
    for (const box of project.overlays.blurBoxes) {
      const bx = (box.x - box.w / 2) * width;
      const by = (box.y - box.h / 2) * height;
      const bw = box.w * width;
      const bh = box.h * height;
      ctx.save();
      ctx.fillStyle = 'rgba(12, 16, 23, 0.82)';
      ctx.fillRect(bx, by, bw, bh);
      ctx.restore();
    }

    if (showTitleBanner && project.overlays.titleText.trim()) {
      const tx = project.overlays.titlePos[0] * width;
      const ty = project.overlays.titlePos[1] * height;
      const fontSize = Math.max(
        20,
        Math.round((project.overlays.titleSize / 96) * (width * 0.036))
      );
      ctx.save();
      ctx.font = `700 ${fontSize}px "Noto Sans Myanmar", sans-serif`;
      const textMetrics = ctx.measureText(project.overlays.titleText);
      const padX = Math.round(fontSize * 0.75);
      const padY = Math.round(fontSize * 0.4);
      const bw = Math.min(width - 40, textMetrics.width + padX * 2);
      const bh = fontSize + padY * 2;
      ctx.fillStyle = 'rgba(8, 10, 15, 0.86)';
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.65)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(tx - bw / 2, ty - bh / 2, bw, bh, 8);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#FBBF24';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(project.overlays.titleText, tx, ty, bw - padX);
      ctx.restore();
    }

    const getLogoCoords = (): [number, number] => {
      const padX = Math.round(width * 0.08);
      const padY = Math.round(height * 0.08);
      if (logoCorner === 'top-left') return [padX, padY];
      if (logoCorner === 'top-right') return [width - padX, padY];
      if (logoCorner === 'bottom-left') return [padX, height - padY];
      if (logoCorner === 'bottom-right') return [width - padX, height - padY];
      return [
        project.overlays.logoPos[0] * width,
        project.overlays.logoPos[1] * height,
      ];
    };

    if (project.overlays.logoEnabled || logoImageDataUrl) {
      const [lx, ly] = getLogoCoords();
      ctx.save();
      ctx.globalAlpha = project.overlays.logoOpacity;
      if (logoImg && logoImg.naturalWidth > 0) {
        const targetW = Math.round(
          width * Math.max(0.08, project.overlays.logoWidthFrac || 0.14)
        );
        const targetH = Math.round(
          targetW * (logoImg.naturalHeight / Math.max(1, logoImg.naturalWidth))
        );
        ctx.drawImage(
          logoImg,
          lx - targetW / 2,
          ly - targetH / 2,
          targetW,
          targetH
        );
      } else if (project.overlays.logoTextOrUrl) {
        const logoFontPx = Math.max(16, Math.round(width * 0.015));
        ctx.font = `700 ${logoFontPx}px "JetBrains Mono", monospace`;
        const lm = ctx.measureText(project.overlays.logoTextOrUrl);
        const bw = lm.width + 24;
        const bh = logoFontPx + 14;
        ctx.fillStyle = 'rgba(10, 14, 20, 0.8)';
        ctx.beginPath();
        ctx.roundRect(lx - bw / 2, ly - bh / 2, bw, bh, 6);
        ctx.fill();
        ctx.fillStyle = '#FFFFFF';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(project.overlays.logoTextOrUrl, lx, ly);
      }
      ctx.restore();
    }

    // Episode badge ("အပိုင်း (၁)", "အပိုင်း (၂)"...) or extra text badge
    const badgeString = resolvedBadgeText.trim();
    if (badgeString) {
      const ex = project.overlays.extraTextPos[0] * width;
      const ey = project.overlays.extraTextPos[1] * height;
      const eFontSize = Math.max(
        18,
        Math.round((project.overlays.extraTextSize / 84) * (width * 0.025))
      );
      ctx.save();
      ctx.globalAlpha = project.overlays.extraTextOpacity ?? 0.95;
      ctx.font = `700 ${eFontSize}px "Noto Sans Myanmar", sans-serif`;
      const em = ctx.measureText(badgeString);
      const bw = em.width + 30;
      const bh = eFontSize + 16;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
      ctx.strokeStyle = 'rgba(96, 165, 250, 0.7)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(ex - bw / 2, ey - bh / 2, bw, bh, 8);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#93C5FD';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(badgeString, ex, ey);
      ctx.restore();
    }
  };

  // Optional 3-second Intro Title Card ("<series title> — အပိုင်း (N)" for series episodes)
  if (introCardEnabled) {
    emitProgress(25, 'STEP 2/3 · Rendering 3-second Intro Title Card...');
    const introFrames = 90;
    const introPerf = performance.now();
    for (let f = 0; f < introFrames; f++) {
      if (shouldCancel()) break;
      const prog = f / introFrames;
      const alpha =
        Math.min(1, prog * 3) * (prog > 0.85 ? (1 - prog) / 0.15 : 1);

      ctx.fillStyle = '#07090E';
      ctx.fillRect(0, 0, width, height);
      if (bgImg && bgImg.naturalWidth > 0) {
        ctx.save();
        ctx.filter = 'blur(26px) brightness(0.32)';
        const sc =
          Math.max(width / bgImg.naturalWidth, height / bgImg.naturalHeight) *
          (1.06 + prog * 0.06);
        const dw = bgImg.naturalWidth * sc;
        const dh = bgImg.naturalHeight * sc;
        ctx.drawImage(bgImg, (width - dw) / 2, (height - dh) / 2, dw, dh);
        ctx.restore();
      }

      ctx.save();
      ctx.globalAlpha = Math.max(0.05, Math.min(1, alpha));
      if (logoImg && logoImg.naturalWidth > 0) {
        const lw = Math.round(width * 0.14);
        const lh = Math.round(
          lw * (logoImg.naturalHeight / Math.max(1, logoImg.naturalWidth))
        );
        ctx.drawImage(
          logoImg,
          width / 2 - lw / 2,
          height * 0.22 - lh / 2,
          lw,
          lh
        );
      }
      const mmSize = Math.round(Math.min(width, height) * 0.052);
      ctx.font = `700 ${mmSize}px "Noto Sans Myanmar", sans-serif`;
      ctx.fillStyle = '#FBBF24';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const titleLines = wrapMyanmarTextMaxTwoLines(
        (s) => ctx.measureText(s).width,
        episodeCopy.introMainTitle,
        width * 0.84
      );
      titleLines.forEach((line, idx) => {
        ctx.fillText(line, width / 2, height * 0.46 + idx * (mmSize * 1.45));
      });

      if (episodeCopy.introSubTitle) {
        const enSize = Math.round(Math.min(width, height) * 0.028);
        ctx.font = `600 ${enSize}px "Noto Sans Myanmar", Inter, sans-serif`;
        ctx.fillStyle = '#E2E8F0';
        ctx.fillText(
          episodeCopy.introSubTitle,
          width / 2,
          height * 0.67,
          width * 0.82
        );
      }
      ctx.restore();

      const targetElapsed = ((f + 1) * 1000) / 30;
      const rem = Math.max(0, introPerf + targetElapsed - performance.now());
      if (rem > 1) await new Promise((r) => window.setTimeout(r, rem));
    }
  }

  const drawVisualFrameWithMotion = (
    visualSource: HTMLImageElement | HTMLVideoElement,
    srcW: number,
    srcH: number,
    unitObj: AtomicSyncUnit,
    progress: number,
    unitIndex: number,
    alpha = 1
  ) => {
    const eased =
      0.5 - 0.5 * Math.cos(Math.PI * Math.max(0, Math.min(1, progress)));
    const hasStaticSceneMotion =
      Boolean(sceneImgMap.get(unitObj.id)) || project.jobMode === 'story';
    const motionType =
      unitObj.motion || (unitIndex % 2 === 0 ? 'zoom-in' : 'pan-right');

    let visualZoom = project.overlays.zoomFactor;
    let panX = 0;

    if (hasStaticSceneMotion) {
      if (motionType === 'zoom-out') {
        visualZoom = project.overlays.zoomFactor * (1.12 - eased * 0.1);
      } else if (motionType === 'pan-left') {
        visualZoom = project.overlays.zoomFactor * 1.09;
        panX = (0.5 - eased) * (width * 0.052);
      } else if (motionType === 'pan-right') {
        visualZoom = project.overlays.zoomFactor * 1.09;
        panX = (eased - 0.5) * (width * 0.052);
      } else {
        visualZoom = project.overlays.zoomFactor * (1.02 + eased * 0.1);
      }
    } else {
      visualZoom = project.overlays.zoomFactor * (1 + progress * 0.015);
    }

    const sourceAspect = srcW / Math.max(1, srcH);
    const targetAspect = width / Math.max(1, height);
    const needsPillarboxBlur =
      project.overlays.frameFill === 'blur' ||
      (ratio === '9:16' && sourceAspect > targetAspect * 1.15);

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha));

    if (needsPillarboxBlur && project.overlays.frameFill !== 'black') {
      ctx.save();
      ctx.filter = 'blur(28px) brightness(0.5)';
      const coverBg = Math.max(width / srcW, height / srcH) * 1.18;
      const bgW = srcW * coverBg;
      const bgH = srcH * coverBg;
      ctx.drawImage(
        visualSource,
        (width - bgW) / 2,
        (height - bgH) / 2,
        bgW,
        bgH
      );
      ctx.restore();
    }

    ctx.save();
    ctx.translate(width / 2 + panX, height / 2);
    ctx.scale(
      project.overlays.mirrorVideo ? -visualZoom : visualZoom,
      visualZoom
    );

    const scaleCover = Math.max(width / srcW, height / srcH);
    const scaleContain = Math.min(width / srcW, height / srcH);
    const activeScale =
      project.overlays.frameFill === 'crop' || hasStaticSceneMotion
        ? scaleCover
        : scaleContain;
    const drawW = srcW * activeScale;
    const drawH = srcH * activeScale;

    ctx.drawImage(visualSource, -drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();
    ctx.restore();
  };

  const baseProg = includeAutoTtsBeforeRender ? 25 : 5;
  const recordSpanProg = isDirectMp4 ? 95 - baseProg : 74 - baseProg;
  const crossfadeFrames = 15;

  let prevVisualState: {
    unit: AtomicSyncUnit;
    source: HTMLImageElement | HTMLVideoElement;
    srcW: number;
    srcH: number;
    index: number;
  } | null = null;

  for (let i = 0; i < workingUnits.length; i++) {
    if (shouldCancel()) {
      recorder.stop();
      sourceVideoEl?.pause();
      await audioCtx.close();
      throw new Error('Render stopped by user.');
    }

    const unit = workingUnits[i];
    const stepPct =
      baseProg + Math.round((i / workingUnits.length) * recordSpanProg);
    emitProgress(
      stepPct,
      `STEP 2/3 · Rendering ${exportResolution} Scene ${i + 1}/${workingUnits.length} (ID ${String(unit.id).padStart(5, '0')})`
    );

    const unitSceneVideo = sceneVideoMap.get(unit.id) || null;
    const unitImage = sceneImgMap.get(unit.id) || null;

    const rateBoostMult = 1 + (unit.ttsRatePercent || 0) / 100;
    const narrationBuf = preDecodedNarration.get(unit.id) || null;
    let segmentDurationSec =
      exportDurationPerUnitCap === 'fast_preview'
        ? Math.min(2.0, unit.ttsDuration || 2.0)
        : Math.max(1.2, unit.ttsDuration || 4.0);
    if (narrationBuf && exportDurationPerUnitCap === 'full') {
      segmentDurationSec =
        narrationBuf.duration / rateBoostMult +
        (project.overlays.shortPauses ? 0.18 : 0.45);
    }

    const sceneWindowSec = Math.max(
      0.3,
      (unit.video_end ?? 0) - (unit.video_start ?? 0)
    );
    const exactSceneSpeed = Math.max(
      0.5,
      Math.min(2.0, sceneWindowSec / Math.max(0.3, segmentDurationSec))
    );

    if (origAudioGain) {
      origAudioGain.gain.setTargetAtTime(
        duckOriginalAudio && unit.audioDataUrl
          ? 0.1
          : duckOriginalAudio
          ? 0.15
          : 0.45,
        audioCtx.currentTime,
        0.05
      );
    }

    if (unitSceneVideo) {
      if (sourceVideoEl) sourceVideoEl.pause();
      unitSceneVideo.currentTime = 0;
      await unitSceneVideo.play().catch(() => {});
    } else if (!unitImage && sourceVideoEl) {
      await seekSourceVideo(unit.video_start, exactSceneSpeed);
    } else if (sourceVideoEl) {
      sourceVideoEl.pause();
    }

    if (narrationBuf) {
      const normGainNode = audioCtx.createGain();
      normGainNode.gain.value = computeLoudnessGainForBuffer(narrationBuf);
      normGainNode.connect(narrationGain);
      const srcNode = audioCtx.createBufferSource();
      srcNode.buffer = narrationBuf;
      srcNode.playbackRate.value = rateBoostMult;
      srcNode.connect(normGainNode);
      srcNode.start();
    }

    const unitStartPerf = performance.now();

    const hasVeoFrame = Boolean(unitSceneVideo && unitSceneVideo.videoWidth > 0);
    const hasVideoFrame =
      !hasVeoFrame &&
      !unitImage &&
      sourceVideoEl &&
      sourceVideoEl.readyState >= 2 &&
      sourceVideoEl.videoWidth > 0;
    const visualSource = hasVeoFrame
      ? unitSceneVideo!
      : unitImage
      ? unitImage
      : hasVideoFrame
      ? sourceVideoEl!
      : bgImg;
    const srcW = hasVeoFrame
      ? unitSceneVideo!.videoWidth
      : unitImage
      ? unitImage.naturalWidth || width
      : hasVideoFrame
      ? sourceVideoEl!.videoWidth
      : bgImg?.naturalWidth || width;
    const srcH = hasVeoFrame
      ? unitSceneVideo!.videoHeight
      : unitImage
      ? unitImage.naturalHeight || height
      : hasVideoFrame
      ? sourceVideoEl!.videoHeight
      : bgImg?.naturalHeight || height;

    const unitDurMs = segmentDurationSec * 1000;
    for (let f = 0; ; f++) {
      if (shouldCancel()) break;
      const elapsedMs = performance.now() - unitStartPerf;
      if (elapsedMs >= unitDurMs) break;
      const progressInUnit = Math.min(0.999, elapsedMs / unitDurMs);
      if (
        hasVideoFrame &&
        sourceVideoEl &&
        !sourceVideoEl.paused &&
        sourceVideoEl.currentTime >= unit.video_end - 0.02
      ) {
        sourceVideoEl.pause();
      }

      ctx.fillStyle = '#07090E';
      ctx.fillRect(0, 0, width, height);

      const shouldCrossfade =
        Boolean(prevVisualState) &&
        (Boolean(unitImage) ||
          Boolean(unitSceneVideo) ||
          project.jobMode === 'story') &&
        f < crossfadeFrames;

      if (shouldCrossfade && prevVisualState) {
        drawVisualFrameWithMotion(
          prevVisualState.source,
          prevVisualState.srcW,
          prevVisualState.srcH,
          prevVisualState.unit,
          1,
          prevVisualState.index,
          1
        );
        if (visualSource) {
          drawVisualFrameWithMotion(
            visualSource,
            srcW,
            srcH,
            unit,
            progressInUnit,
            i,
            (f + 1) / crossfadeFrames
          );
        }
      } else if (visualSource) {
        drawVisualFrameWithMotion(
          visualSource,
          srcW,
          srcH,
          unit,
          progressInUnit,
          i,
          1
        );
      }

      drawChannelBranding();

      if (burnSubtitles) {
        drawBurmeseSubtitleOverlay(
          ctx,
          unit.translation || unit.source_text,
          width,
          height,
          ratio,
          subtitleSize,
          subtitleStyle
        );
      }

      const sinceStartMs = performance.now() - unitStartPerf;
      const frameMs = 1000 / 30;
      const waitMs = Math.min(
        unitDurMs - sinceStartMs,
        (Math.floor(sinceStartMs / frameMs) + 1) * frameMs - sinceStartMs
      );
      if (waitMs > 1) {
        await new Promise((r) => window.setTimeout(r, waitMs));
      }
    }

    if (unitSceneVideo) {
      unitSceneVideo.pause();
    }
    if (visualSource) {
      prevVisualState = {
        unit,
        source: visualSource,
        srcW,
        srcH,
        index: i,
      };
    }

    const donePct =
      baseProg + Math.round(((i + 1) / workingUnits.length) * recordSpanProg);
    emitProgress(
      donePct,
      `STEP 2/3 · Rendered Scene ${i + 1}/${workingUnits.length}`
    );
  }

  // Optional 2-second Outro Card ("နောက်အပိုင်း ဆက်ကြည့်ပါ" / last episode "ဇာတ်သိမ်းပိုင်း")
  if (outroCardEnabled && !shouldCancel()) {
    emitProgress(
      isDirectMp4 ? 96 : 75,
      'STEP 2/3 · Rendering 2-second Outro Card...'
    );
    if (bgmGainNode && bgmFadeEnabled) {
      bgmGainNode.gain.linearRampToValueAtTime(
        0.001,
        audioCtx.currentTime + 1.9
      );
    }
    const outroFrames = 60;
    const outroPerf = performance.now();
    for (let f = 0; f < outroFrames; f++) {
      if (shouldCancel()) break;
      ctx.fillStyle = '#07090E';
      ctx.fillRect(0, 0, width, height);
      if (bgImg && bgImg.naturalWidth > 0) {
        ctx.save();
        ctx.filter = 'blur(28px) brightness(0.26)';
        const sc =
          Math.max(width / bgImg.naturalWidth, height / bgImg.naturalHeight) *
          1.1;
        ctx.drawImage(
          bgImg,
          (width - bgImg.naturalWidth * sc) / 2,
          (height - bgImg.naturalHeight * sc) / 2,
          bgImg.naturalWidth * sc,
          bgImg.naturalHeight * sc
        );
        ctx.restore();
      }

      ctx.save();
      if (logoImg && logoImg.naturalWidth > 0) {
        const lw = Math.round(width * 0.13);
        const lh = Math.round(
          lw * (logoImg.naturalHeight / Math.max(1, logoImg.naturalWidth))
        );
        ctx.drawImage(
          logoImg,
          width / 2 - lw / 2,
          height * 0.28 - lh / 2,
          lw,
          lh
        );
      }
      const ctaSize = Math.round(Math.min(width, height) * 0.044);
      ctx.font = `700 ${ctaSize}px "Noto Sans Myanmar", sans-serif`;
      ctx.fillStyle = '#FFFFFF';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const outroLines = wrapMyanmarTextMaxTwoLines(
        (s) => ctx.measureText(s).width,
        resolvedOutroText,
        width * 0.84
      );
      outroLines.forEach((line, idx) => {
        ctx.fillText(line, width / 2, height * 0.52 + idx * (ctaSize * 1.5));
      });
      ctx.restore();

      const targetElapsed = ((f + 1) * 1000) / 30;
      const rem = Math.max(0, outroPerf + targetElapsed - performance.now());
      if (rem > 1) await new Promise((r) => window.setTimeout(r, rem));
    }
  } else if (bgmGainNode && bgmFadeEnabled) {
    bgmGainNode.gain.linearRampToValueAtTime(0.001, audioCtx.currentTime + 0.4);
  }

  if (bgmSourceNode) {
    try {
      bgmSourceNode.stop();
    } catch {
      // Ignore already stopped
    }
  }

  recorder.stop();
  const rawRecordedBlob = await recorderStoppedPromise;
  if (sourceVideoEl) {
    sourceVideoEl.pause();
  }
  await audioCtx.close();

  let finalMp4Blob = rawRecordedBlob;
  if (!isDirectMp4) {
    emitProgress(
      76,
      `STEP 3/3 · Converting WebM → ${exportResolution} MP4 (H.264 + AAC) via ffmpeg.wasm...`
    );
    finalMp4Blob = await convertWebmToMp4(
      rawRecordedBlob,
      (ffPct, ffStage) => {
        const overall = 75 + Math.round((ffPct / 100) * 24);
        emitProgress(overall, `STEP 3/3 · ${ffStage}`);
      },
      {
        resolution: exportResolution,
        audioBitrateKbps: exportResolution === '1080p' ? 192 : 128,
      }
    );
  }

  const activeMoviePart = project.series?.parts.find(
    (p) => p.projectId === project.id
  );
  const fileName =
    project.seriesId && project.episodeNumber
      ? buildEpisodeMp4FileName({
          seriesTitle: project.seriesTitleEn || project.seriesTitleMm,
          episodeNumber: project.episodeNumber,
          episodeTitle: project.englishTitle || project.myanmarTitle,
        })
      : project.series && activeMoviePart
      ? `${sanitizeFileSlug(project.series.title || project.englishTitle, 'Recap')}_Part${String(activeMoviePart.index).padStart(2, '0')}_${exportResolution}_${ratio.replace(':', 'x')}.mp4`
      : `${project.id}_${exportResolution}_${ratio.replace(':', 'x')}_recap.mp4`;

  const srtText = buildSrtContent(workingUnits, 'mm_only');
  const srtFileName = `${fileName.replace(/\.mp4$/i, '')}.srt`;
  const meta = await probeVideoMetadata(finalMp4Blob);
  const savedRecord = await saveRender({
    projectId: currentProjectState.id,
    fileName,
    mimeType: finalMp4Blob.type || 'video/mp4',
    blob: finalMp4Blob,
    duration: meta.duration,
    width: meta.width || width,
    height: meta.height || height,
    srtText,
    srtFileName,
    kind: 'final',
  });

  emitProgress(
    100,
    `COMPLETE · ${fileName} (${(finalMp4Blob.size / 1048576).toFixed(2)} MB · ${exportResolution} H.264/AAC MP4)`
  );

  recordProjectExport({
    projectId: currentProjectState.id,
    projectTitle: currentProjectState.englishTitle,
    fileName,
    format: 'VIDEO_MP4',
    fileSizeBytes: finalMp4Blob.size,
    outputRatio: ratio,
    unitCount: workingUnits.length,
  });

  return {
    savedRecord,
    blob: finalMp4Blob,
    fileName,
    srtText,
    srtFileName,
    updatedProject: currentProjectState,
  };
}
