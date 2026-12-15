import React, { useEffect, useRef, useState } from 'react';
import {
  X,
  Download,
  Film,
  Sparkles,
  Play,
  CheckCircle2,
  Loader2,
  Video,
  FileText,
  Volume2,
  Layers,
  BarChart3,
  Clock,
  Upload,
  AlertTriangle,
  Music,
  Image as ImageIcon,
} from 'lucide-react';
import JSZip from 'jszip';
import { MovieRecapProject } from '../data/recapCatalog';
import { ExportAnalyticsPanel } from './ExportAnalyticsPanel';
import { ExportResultPanel } from './ExportResultPanel';
import {
  EXPORT_HISTORY_EVENT,
  ExportHistoryEntry,
  formatBytesReadable,
  formatExportTimestamp,
  getExportHistoryForProject,
  recordProjectExport,
} from '../utils/exportHistoryStore';
import {
  RENDERS_UPDATED_EVENT,
  SavedRenderRecord,
  listRenders,
  probeVideoMetadata,
  saveRender,
} from '../utils/renderStore';
import {
  AtomicSyncUnit,
  ExportResolution,
  LogoCorner,
  OutputRatio,
  SubtitleSize,
  SubtitleStyle,
  buildSmartSyncPlanJson,
  buildSrtContent,
  compressImageFileToDataUrl,
  formatShortTime,
  getOutputCanvasSize,
  recalculateSmartSyncUnits,
  selectRecapUnitsForTargetDuration,
  wrapMyanmarTextMaxTwoLines,
} from '../utils/smartSyncEngine';
import { synthesizeUnitTtsWithFitCheck } from '../utils/ttsAutoFit';
import {
  convertWebmToMp4,
  pickMp4OrWebmRecorderMime,
} from '../utils/mp4Transcoder';
import {
  extractApiErrorPayload,
  extractRateLimitUrl,
  fetchWithProgress,
} from '../utils/streamApiCall';

interface VideoExportAndVeoModalProps {
  isOpen: boolean;
  initialMode: 'export' | 'veo';
  autoStartRender?: boolean;
  onAutoStartConsumed?: () => void;
  project: MovieRecapProject;
  customVideoUrl: string | null;
  onAttachLocalVideoFile?: (projectId: string, file: File) => void;
  onClose: () => void;
  onUpdateProject: (updated: MovieRecapProject) => void;
  onAttachGeneratedVeoVideo: (videoObjectUrl: string, promptUsed: string) => void;
}

const VEO_REASSURING_MESSAGES = [
  'Initializing Veo 3 (veo-3.1-fast-generate-preview) cinematic scene generator...',
  'Composing camera motion, lighting, and theatrical framing...',
  'Rendering high-definition frames for your Myanmar movie recap...',
  'Finalizing MP4 video stream and preparing studio preview...',
];

export const VideoExportAndVeoModal: React.FC<VideoExportAndVeoModalProps> = ({
  isOpen,
  initialMode,
  autoStartRender = false,
  onAutoStartConsumed,
  project,
  customVideoUrl,
  onAttachLocalVideoFile,
  onClose,
  onUpdateProject,
  onAttachGeneratedVeoVideo,
}) => {
  const [activeTab, setActiveTab] = useState<'export' | 'veo' | 'analytics'>(
    initialMode
  );
  const [projectHistory, setProjectHistory] = useState<ExportHistoryEntry[]>(
    () => getExportHistoryForProject(project.id)
  );
  const [localAttachedUrl, setLocalAttachedUrl] = useState<string | null>(
    customVideoUrl || project.sourceVideoUrl || null
  );
  const [localAttachedName, setLocalAttachedName] = useState<string>('');
  const [isRetryingServerDownload, setIsRetryingServerDownload] =
    useState<boolean>(false);
  const [retryDownloadPercent, setRetryDownloadPercent] = useState<number>(0);
  const [retryDownloadStage, setRetryDownloadStage] = useState<string>('');

  const [exportResolution, setExportResolution] = useState<ExportResolution>(
    project.overlays.exportResolution || '1080p'
  );
  const [exportOutputRatio, setExportOutputRatio] = useState<OutputRatio>(
    project.overlays.outputRatio || '16:9'
  );
  const [subtitleSize, setSubtitleSize] = useState<SubtitleSize>(
    project.overlays.subtitleSize || 'M'
  );
  const [subtitleStyle, setSubtitleStyle] = useState<SubtitleStyle>(
    project.overlays.subtitleStyle || 'outline'
  );
  const [showTitleBanner, setShowTitleBanner] = useState<boolean>(true);
  const [logoCorner, setLogoCorner] = useState<LogoCorner>(
    project.overlays.logoCorner || 'top-right'
  );
  const [logoImageDataUrl, setLogoImageDataUrl] = useState<string | undefined>(
    project.overlays.logoImageDataUrl
  );
  const [introCardEnabled, setIntroCardEnabled] = useState<boolean>(
    Boolean(project.overlays.introCardEnabled)
  );
  const [outroCardEnabled, setOutroCardEnabled] = useState<boolean>(
    Boolean(project.overlays.outroCardEnabled)
  );
  const [outroSubscribeText, setOutroSubscribeText] = useState<string>(
    project.overlays.outroSubscribeText ||
      'Subscribe & Follow · နောက်ထပ် ဇာတ်လမ်းအကျဉ်းများအတွက် Subscribe လုပ်ထားပါ'
  );
  const [duckOriginalAudio, setDuckOriginalAudio] = useState<boolean>(
    project.overlays.duckOriginalAudio ?? true
  );
  const [bgmFile, setBgmFile] = useState<File | null>(null);
  const [bgmVolumePercent, setBgmVolumePercent] = useState<number>(
    project.overlays.bgmVolumePercent ?? 18
  );
  const [bgmFadeEnabled, setBgmFadeEnabled] = useState<boolean>(
    project.overlays.bgmFadeEnabled ?? true
  );
  const [renderEtaText, setRenderEtaText] = useState<string>('');

  // --- FINAL PROJECT VIDEO EXPORT & DOWNLOAD STATE ---
  const [includeAutoTtsBeforeRender, setIncludeAutoTtsBeforeRender] =
    useState<boolean>(true);
  const [burnSubtitles, setBurnSubtitles] = useState<boolean>(true);
  const [exportDurationPerUnitCap, setExportDurationPerUnitCap] = useState<
    'full' | 'fast_preview'
  >('full');
  const [isRenderingFinalVideo, setIsRenderingFinalVideo] =
    useState<boolean>(false);
  const [renderProgressPercent, setRenderProgressPercent] = useState<number>(0);
  const [renderStageText, setRenderStageText] = useState<string>('');
  const [renderedVideoUrl, setRenderedVideoUrl] = useState<string | null>(null);
  const [renderedFileName, setRenderedFileName] = useState<string>('');
  const [finalRenderResult, setFinalRenderResult] =
    useState<SavedRenderRecord | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [renderRateLimitUrl, setRenderRateLimitUrl] = useState<string | null>(null);

  // --- VEO 3 VIDEO GENERATION STATE (veo-3.1-fast-generate-preview) ---
  const [veoPrompt, setVeoPrompt] = useState<string>(
    project.units[0]?.source_text ||
      `Cinematic movie scene for "${project.englishTitle}": ${project.loglineEn}`
  );
  const [veoAspectRatio, setVeoAspectRatio] = useState<'16:9' | '9:16'>(
    project.overlays.outputRatio === '9:16' ? '9:16' : '16:9'
  );
  const [veoResolution, setVeoResolution] = useState<'720p' | '1080p'>('720p');
  const [isGeneratingVeo, setIsGeneratingVeo] = useState<boolean>(false);
  const [veoMessageIdx, setVeoMessageIdx] = useState<number>(0);
  const [veoStatusLog, setVeoStatusLog] = useState<string>('');
  const [veoResultVideoUrl, setVeoResultVideoUrl] = useState<string | null>(
    null
  );
  const [veoRenderResult, setVeoRenderResult] =
    useState<SavedRenderRecord | null>(null);
  const [veoError, setVeoError] = useState<string | null>(null);

  const cancelRenderRef = useRef<boolean>(false);
  const autoStartTriggeredRef = useRef<boolean>(false);

  useEffect(() => {
    setActiveTab(initialMode);
  }, [initialMode, isOpen]);

  useEffect(() => {
    setLocalAttachedUrl(customVideoUrl || project.sourceVideoUrl || null);
    if (!customVideoUrl && !project.sourceVideoUrl) setLocalAttachedName('');
  }, [customVideoUrl, project.sourceVideoUrl, project.id]);

  useEffect(() => {
    setExportResolution(project.overlays.exportResolution || '1080p');
    setExportOutputRatio(project.overlays.outputRatio || '16:9');
    setSubtitleSize(project.overlays.subtitleSize || 'M');
    setSubtitleStyle(project.overlays.subtitleStyle || 'outline');
    setLogoCorner(project.overlays.logoCorner || 'top-right');
    setLogoImageDataUrl(project.overlays.logoImageDataUrl);
    setIntroCardEnabled(Boolean(project.overlays.introCardEnabled));
    setOutroCardEnabled(Boolean(project.overlays.outroCardEnabled));
    if (project.overlays.outroSubscribeText) {
      setOutroSubscribeText(project.overlays.outroSubscribeText);
    }
    setDuckOriginalAudio(project.overlays.duckOriginalAudio ?? true);
    setBgmVolumePercent(project.overlays.bgmVolumePercent ?? 18);
    setBgmFadeEnabled(project.overlays.bgmFadeEnabled ?? true);
  }, [project.id]);

  useEffect(() => {
    const syncHistory = () => {
      setProjectHistory(getExportHistoryForProject(project.id));
    };
    syncHistory();
    window.addEventListener(EXPORT_HISTORY_EVENT, syncHistory);
    return () => {
      window.removeEventListener(EXPORT_HISTORY_EVENT, syncHistory);
    };
  }, [project.id, isOpen]);

  // Restore latest saved renders from IndexedDB whenever modal opens or project/renders update
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;

    const hydrateSavedRenders = async () => {
      const saved = await listRenders(project.id);
      if (cancelled) return;

      const latestFinal =
        saved.find((r) => r.kind === 'final') || saved[0] || null;
      const latestVeo =
        saved.find((r) => r.kind === 'veo' || r.kind === 'free_motion') || null;

      setFinalRenderResult(latestFinal);
      if (latestFinal) {
        setRenderedFileName(latestFinal.fileName);
        setRenderStageText((prev) =>
          prev
            ? prev
            : `Saved Render Ready · ${latestFinal.fileName} (${formatBytesReadable(latestFinal.size)})`
        );
      } else {
        setRenderedVideoUrl(null);
        setRenderedFileName('');
      }

      setVeoRenderResult(latestVeo);
      if (latestVeo) {
        setVeoStatusLog((prev) =>
          prev
            ? prev
            : `Saved Clip Ready · ${latestVeo.fileName} (${formatBytesReadable(latestVeo.size)})`
        );
      }
    };

    void hydrateSavedRenders();
    const onRendersUpdated = () => {
      void hydrateSavedRenders();
    };
    window.addEventListener(RENDERS_UPDATED_EVENT, onRendersUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener(RENDERS_UPDATED_EVENT, onRendersUpdated);
    };
  }, [project.id, isOpen]);

  useEffect(() => {
    setVeoPrompt(
      project.units[0]?.source_text ||
        `Cinematic movie scene for "${project.englishTitle}": ${project.loglineEn}`
    );
    setVeoAspectRatio(
      project.overlays.outputRatio === '9:16' ? '9:16' : '16:9'
    );
  }, [project]);

  // Rotate reassuring messages during Veo 3 generation
  useEffect(() => {
    if (!isGeneratingVeo) return;
    const timer = window.setInterval(() => {
      setVeoMessageIdx((prev) => (prev + 1) % VEO_REASSURING_MESSAGES.length);
    }, 4500);
    return () => window.clearInterval(timer);
  }, [isGeneratingVeo]);

  // Draw Noto Sans Myanmar bold subtitles (max 2 lines wrapped on syllable boundaries)
  const drawBurmeseSubtitleOverlay = (
    ctx: CanvasRenderingContext2D,
    text: string,
    width: number,
    height: number,
    ratio: OutputRatio,
    sizePreset: SubtitleSize,
    stylePreset: SubtitleStyle
  ) => {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return;

    const baseScale = Math.min(width, height) / 1080;
    const sizeBase =
      sizePreset === 'S' ? 30 : sizePreset === 'L' ? 44 : 36;
    const fontSize = Math.max(20, Math.round(sizeBase * baseScale * (ratio === '9:16' ? 1.06 : 1.0)));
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
    const bottomAnchorY =
      ratio === '9:16' ? height * 0.80 : height * 0.92;
    const centerX = width / 2;

    if (stylePreset === 'box') {
      const measuredWidths = lines.map((l) => ctx.measureText(l).width);
      const maxLineW = Math.max(...measuredWidths, 120);
      const padX = Math.round(fontSize * 0.8);
      const padY = Math.round(fontSize * 0.36);
      const boxWidth = Math.min(maxTextWidth + padX * 2, Math.max(maxLineW + padX * 2, 160));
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
  };

  const persistBrandingOverlayChanges = (
    partial: Partial<typeof project.overlays>
  ) => {
    onUpdateProject({
      ...project,
      overlays: {
        ...project.overlays,
        ...partial,
      },
    });
  };

  const effectiveVideoUrl = localAttachedUrl || customVideoUrl || project.sourceVideoUrl || null;
  const hasAnySceneImages =
    project.jobMode === 'story' || project.units.some((u) => Boolean(u.imageUrl || u.veoClipUrl));
  const isYoutubeMissingMp4 =
    project.jobMode !== 'story' &&
    (project.sourceType === 'youtube' || Boolean(project.sourceYoutubeUrl)) &&
    !effectiveVideoUrl &&
    !hasAnySceneImages;

  useEffect(() => {
    if (!isOpen) {
      autoStartTriggeredRef.current = false;
      return;
    }
    if (
      autoStartRender &&
      !autoStartTriggeredRef.current &&
      (effectiveVideoUrl || hasAnySceneImages) &&
      !isRenderingFinalVideo
    ) {
      autoStartTriggeredRef.current = true;
      setActiveTab('export');
      onAutoStartConsumed?.();
      window.setTimeout(() => {
        void handleRenderAndExportFinalVideo();
      }, 150);
    }
  });

  const handleAttachMp4FromExportModal = (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setRenderError(null);
    setLocalAttachedName(file.name);
    if (onAttachLocalVideoFile) {
      onAttachLocalVideoFile(project.id, file);
    }
    const objUrl = URL.createObjectURL(file);
    setLocalAttachedUrl(objUrl);
    onUpdateProject({
      ...project,
      hasUploadedVideo: true,
      sourceDownloadError: undefined,
      sourceDownloadErrorMm: undefined,
      sourceDownloadErrorDetail: undefined,
    });
  };

  const handleRetryServerDownload = async () => {
    if (!project.sourceYoutubeUrl || isRetryingServerDownload) return;
    setIsRetryingServerDownload(true);
    setRetryDownloadPercent(3);
    setRetryDownloadStage('Connecting to server YouTube downloader (max 720p MP4)...');
    setRenderError(null);

    try {
      const startRes = await fetch('/api/source/youtube', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ youtubeUrl: project.sourceYoutubeUrl }),
      });
      const startData = await startRes.json();
      if (!startRes.ok || !startData.jobId) {
        onUpdateProject({
          ...project,
          sourceDownloadError: startData.error || 'Failed to start server download.',
          sourceDownloadErrorMm: startData.errorMm,
          sourceDownloadErrorDetail: startData.detail,
        });
        return;
      }

      const jobId = String(startData.jobId);
      if (startData.status === 'ready' && startData.videoUrl) {
        setLocalAttachedUrl(String(startData.videoUrl));
        onUpdateProject({
          ...project,
          hasUploadedVideo: true,
          sourceDownloadJobId: jobId,
          sourceVideoUrl: String(startData.videoUrl),
          sourceDownloadError: undefined,
          sourceDownloadErrorMm: undefined,
          sourceDownloadErrorDetail: undefined,
        });
        return;
      }

      for (let i = 0; i < 1500; i++) {
        await new Promise((r) => window.setTimeout(r, 750));
        const stRes = await fetch(`/api/source/youtube/${encodeURIComponent(jobId)}/status`);
        if (!stRes.ok) continue;
        const st = await stRes.json();
        setRetryDownloadPercent(Number(st.progressPercent) || 0);
        if (st.stageText) setRetryDownloadStage(String(st.stageText));

        if (st.status === 'ready' && st.videoUrl) {
          setLocalAttachedUrl(String(st.videoUrl));
          onUpdateProject({
            ...project,
            hasUploadedVideo: true,
            sourceDownloadJobId: jobId,
            sourceVideoUrl: String(st.videoUrl),
            sourceDownloadError: undefined,
            sourceDownloadErrorMm: undefined,
            sourceDownloadErrorDetail: undefined,
          });
          return;
        }
        if (st.status === 'failed') {
          onUpdateProject({
            ...project,
            sourceDownloadJobId: jobId,
            sourceDownloadError: st.error || 'Server download failed.',
            sourceDownloadErrorMm: st.errorMm,
            sourceDownloadErrorDetail: st.detail,
          });
          return;
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Download retry failed';
      onUpdateProject({
        ...project,
        sourceDownloadError: msg,
        sourceDownloadErrorDetail: msg,
      });
    } finally {
      setIsRetryingServerDownload(false);
    }
  };

  // Estimate pre-render output duration & file size
  const isRecapForEstimate = project.jobMode === 'recap';
  const estimatedUnits = isRecapForEstimate
    ? selectRecapUnitsForTargetDuration(
        project.units,
        project.targetRecapMinutes,
        project.sourceDurationMinutes
      )
    : project.units;
  const baseUnitSeconds = estimatedUnits.reduce((acc, u) => {
    const dur =
      exportDurationPerUnitCap === 'fast_preview'
        ? Math.min(2.0, u.ttsDuration || 2.0)
        : Math.max(1.2, u.ttsDuration || 4.0);
    return acc + dur;
  }, 0);
  const estimatedTotalDurationSec =
    baseUnitSeconds + (introCardEnabled ? 3 : 0) + (outroCardEnabled ? 2 : 0);
  const targetVideoBps = exportResolution === '1080p' ? 8_000_000 : 5_000_000;
  const targetAudioBps = exportResolution === '1080p' ? 192_000 : 128_000;
  const estimatedFileSizeMb = Number(
    (
      ((targetVideoBps + targetAudioBps) / 8) *
      estimatedTotalDurationSec /
      1_048_576
    ).toFixed(1)
  );

  const handleUploadChannelLogoPng = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressedPng = await compressImageFileToDataUrl(file, 420, true);
      setLogoImageDataUrl(compressedPng);
      persistBrandingOverlayChanges({
        logoEnabled: true,
        logoImageDataUrl: compressedPng,
        logoCorner,
      });
    } catch {
      setRenderError('Could not load PNG channel logo.');
    }
  };

  /**
   * Real Final Project Video Renderer & Downloader (.mp4 H.264 + AAC)
   * Composites 1080p/720p @ 30fps (16:9 / 9:16 blur fill / 1:1) with real video or Ken Burns images,
   * -14 LUFS normalized Burmese narration, 10% ducked original audio, optional BGM with fade,
   * Myanmar syllable-wrapped subtitles, PNG channel logo, top title banner, and optional 3s intro / 2s outro cards.
   */
  const handleRenderAndExportFinalVideo = async () => {
    if (isRenderingFinalVideo) return;
    if (isYoutubeMissingMp4) {
      setRenderError(
        'Upload the MP4 of this video to render — attach the video file above without redoing the analysis.'
      );
      return;
    }

    cancelRenderRef.current = false;
    setIsRenderingFinalVideo(true);
    setRenderProgressPercent(2);
    setRenderEtaText('Calculating...');
    setRenderError(null);
    setRenderRateLimitUrl(null);
    if (renderedVideoUrl) {
      URL.revokeObjectURL(renderedVideoUrl);
      setRenderedVideoUrl(null);
    }

    const renderStartedAtPerf = performance.now();
    const updateEtaFromProgress = (pct: number) => {
      if (pct < 4 || pct >= 99) {
        setRenderEtaText(pct >= 99 ? 'Finalizing...' : 'Estimating...');
        return;
      }
      const elapsedSec = (performance.now() - renderStartedAtPerf) / 1000;
      const totalEstimatedSec = (elapsedSec / pct) * 100;
      const remainingSec = Math.max(1, Math.round(totalEstimatedSec - elapsedSec));
      setRenderEtaText(`~${formatShortTime(remainingSec)} remaining`);
    };

    try {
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

      // Step 1: Synthesize & auto-fit Burmese TTS voice for any segment missing audio
      if (includeAutoTtsBeforeRender) {
        const totalToSynthesize = workingUnits.length;
        let detectedEngine: 'edge' | 'gemini' = project.ttsEngine || 'edge';
        for (let i = 0; i < totalToSynthesize; i++) {
          if (cancelRenderRef.current) throw new Error('Render cancelled by user.');
          const u = workingUnits[i];
          if (!u.audioDataUrl) {
            setRenderStageText(
              `STEP 1/3 · Synthesizing & Fitting Burmese TTS (${i + 1}/${totalToSynthesize}) — ID ${String(u.id).padStart(5, '0')}`
            );
            try {
              const fitRes = await synthesizeUnitTtsWithFitCheck({
                unit: u,
                voicePersona: project.voicePersona,
                shortPauses: project.overlays.shortPauses,
                edgeRatePercent: project.edgeRatePercent,
                storyContext: project.storyContext,
                skipAiShorten: Boolean(project.scriptExactWords),
                onStatus: (msg) => setRenderStageText(msg),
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
                setRenderError(msg);
                setRenderRateLimitUrl(extractRateLimitUrl(payload, msg) || 'https://ai.dev/rate-limit');
                break;
              }
              // Continue rendering even if one segment's TTS request is skipped
            }
          }
          const pct = Math.round(((i + 1) / totalToSynthesize) * 22);
          setRenderProgressPercent(pct);
          updateEtaFromProgress(pct);
        }

        const updatedById = new Map(workingUnits.map((item) => [item.id, item]));
        const mergedProjectUnits = recalculateSmartSyncUnits(
          project.units.map((orig) => updatedById.get(orig.id) || orig),
          {
            edgeRatePercent: project.edgeRatePercent,
            shortPauses: project.overlays.shortPauses,
            maxVideoSpeed: project.maxVideoSpeed,
            maxVideoSlow: project.maxVideoSlow,
            recapMode: isRecapMode,
          }
        );
        onUpdateProject({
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
            outroSubscribeText,
            duckOriginalAudio,
            bgmVolumePercent,
            bgmFadeEnabled,
          },
          units: mergedProjectUnits,
        });

        workingUnits = recalculateSmartSyncUnits(workingUnits, {
          edgeRatePercent: project.edgeRatePercent,
          shortPauses: project.overlays.shortPauses,
          maxVideoSpeed: project.maxVideoSpeed,
          maxVideoSlow: project.maxVideoSlow,
          recapMode: isRecapMode,
        });
      }

      // Step 2: Prepare Canvas (1080p or 720p @ 30fps, 8Mbps / 5Mbps) & MediaRecorder
      const { mimeType: chosenMime, isDirectMp4 } = pickMp4OrWebmRecorderMime();
      const ratio = exportOutputRatio;
      const [width, height] = getOutputCanvasSize(ratio, 1920, 1080, exportResolution);

      setRenderStageText(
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
        unit: AtomicSyncUnit,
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

      // Preload fallback thumbnail, PNG logo, per-scene images, and per-scene Veo clips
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
            const fallback = await createStyledFallbackImage(u, idx);
            if (fallback) sceneImgMap.set(u.id, fallback);
          }
        })
      );

      // Load real source video footage (from Upload Video or Load Local MP4)
      let sourceVideoEl: HTMLVideoElement | null = null;
      if (effectiveVideoUrl) {
        sourceVideoEl = document.createElement('video');
        if (!effectiveVideoUrl.startsWith('blob:') && !effectiveVideoUrl.startsWith('/')) {
          sourceVideoEl.crossOrigin = 'anonymous';
        }
        sourceVideoEl.src = effectiveVideoUrl;
        // Keep unmuted so WebAudio can capture & duck original audio cleanly without speaker echo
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

      // Setup WebAudio mixing graph:
      // 1) Master DynamicsCompressor limiter (broadcast -14 LUFS loudness safety)
      // 2) Normalized Burmese TTS narration bus
      // 3) Original video audio ducked to ~10% under narration
      // 4) Optional Background Music (BGM) loop with volume slider & fade in/out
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
          // Video track may lack audio or have restricted origin; silence source element safely
          sourceVideoEl.muted = true;
        }
      }

      // Optional BGM decoding + smooth fade in/out scheduling
      let bgmSourceNode: AudioBufferSourceNode | null = null;
      let bgmGainNode: GainNode | null = null;
      if (bgmFile && bgmVolumePercent > 0) {
        try {
          const bgmBuf = await audioCtx.decodeAudioData(await bgmFile.arrayBuffer());
          bgmSourceNode = audioCtx.createBufferSource();
          bgmSourceNode.buffer = bgmBuf;
          bgmSourceNode.loop = true;

          bgmGainNode = audioCtx.createGain();
          const targetBgmVol = Math.max(0, Math.min(1, (bgmVolumePercent / 100) * 0.45));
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
          // Ignore invalid BGM file gracefully
        }
      }

      // Computes RMS gain scalar to normalize speech clip toward -14 LUFS (~0.20 linear RMS)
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
        const targetRms = 0.2; // ~ -14 LUFS speech loudness target
        const desiredGain = targetRms / rms;
        const peakCeilingGain = peak > 0 ? 0.92 / peak : 2.2;
        return Math.max(0.75, Math.min(2.4, desiredGain, peakCeilingGain));
      };

      // SYNC FIX: decode every narration clip BEFORE recording starts, so no
      // per-scene fetch/decode latency gets recorded between picture and voice.
      setRenderStageText('STEP 2/3 · Preparing Burmese narration audio for exact sync...');
      const preDecodedNarration = new Map<AtomicSyncUnit['id'], AudioBuffer>();
      for (const u of workingUnits) {
        if (!u.audioDataUrl) continue;
        try {
          const ab = await (await fetch(u.audioDataUrl)).arrayBuffer();
          preDecodedNarration.set(u.id, await audioCtx.decodeAudioData(ab));
        } catch {
          // a clip that cannot be decoded renders silently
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

      // Helper to render branding overlays (Banner, PNG/Text Logo, Extra Badge)
      const drawChannelBranding = () => {
        // 1. Watermark Blur Boxes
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

        // 2. Top Myanmar Title Banner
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

        // 3. Channel Logo (Uploaded PNG or Corner Text Watermark)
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
            const targetW = Math.round(width * Math.max(0.08, project.overlays.logoWidthFrac || 0.14));
            const targetH = Math.round(
              targetW * (logoImg.naturalHeight / Math.max(1, logoImg.naturalWidth))
            );
            ctx.drawImage(logoImg, lx - targetW / 2, ly - targetH / 2, targetW, targetH);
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

        // 4. Extra Text / Episode Badge
        if (project.overlays.extraText.trim()) {
          const ex = project.overlays.extraTextPos[0] * width;
          const ey = project.overlays.extraTextPos[1] * height;
          const eFontSize = Math.max(
            16,
            Math.round((project.overlays.extraTextSize / 84) * (width * 0.025))
          );
          ctx.save();
          ctx.globalAlpha = project.overlays.extraTextOpacity;
          ctx.font = `600 ${eFontSize}px "Noto Sans Myanmar", sans-serif`;
          const em = ctx.measureText(project.overlays.extraText);
          const bw = em.width + 28;
          const bh = eFontSize + 14;
          ctx.fillStyle = 'rgba(30, 41, 59, 0.9)';
          ctx.beginPath();
          ctx.roundRect(ex - bw / 2, ey - bh / 2, bw, bh, 6);
          ctx.fill();
          ctx.fillStyle = '#60A5FA';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(project.overlays.extraText, ex, ey);
          ctx.restore();
        }
      };

      // Optional 3-second Intro Title Card
      if (introCardEnabled) {
        setRenderStageText('STEP 2/3 · Rendering 3-second Intro Title Card...');
        const introFrames = 90; // 3s @ 30fps
        const introPerf = performance.now();
        for (let f = 0; f < introFrames; f++) {
          if (cancelRenderRef.current) break;
          const prog = f / introFrames;
          const alpha = Math.min(1, prog * 3) * (prog > 0.85 ? (1 - prog) / 0.15 : 1);

          ctx.fillStyle = '#07090E';
          ctx.fillRect(0, 0, width, height);
          if (bgImg && bgImg.naturalWidth > 0) {
            ctx.save();
            ctx.filter = 'blur(26px) brightness(0.32)';
            const sc = Math.max(width / bgImg.naturalWidth, height / bgImg.naturalHeight) * (1.06 + prog * 0.06);
            const dw = bgImg.naturalWidth * sc;
            const dh = bgImg.naturalHeight * sc;
            ctx.drawImage(bgImg, (width - dw) / 2, (height - dh) / 2, dw, dh);
            ctx.restore();
          }

          ctx.save();
          ctx.globalAlpha = Math.max(0.05, Math.min(1, alpha));
          if (logoImg && logoImg.naturalWidth > 0) {
            const lw = Math.round(width * 0.14);
            const lh = Math.round(lw * (logoImg.naturalHeight / Math.max(1, logoImg.naturalWidth)));
            ctx.drawImage(logoImg, width / 2 - lw / 2, height * 0.22 - lh / 2, lw, lh);
          }
          const mmSize = Math.round(Math.min(width, height) * 0.052);
          ctx.font = `700 ${mmSize}px "Noto Sans Myanmar", sans-serif`;
          ctx.fillStyle = '#FBBF24';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          const titleLines = wrapMyanmarTextMaxTwoLines(
            (s) => ctx.measureText(s).width,
            project.myanmarTitle || project.overlays.titleText || project.englishTitle,
            width * 0.82
          );
          titleLines.forEach((line, idx) => {
            ctx.fillText(line, width / 2, height * 0.48 + idx * (mmSize * 1.45));
          });

          const enSize = Math.round(Math.min(width, height) * 0.028);
          ctx.font = `600 ${enSize}px Inter, sans-serif`;
          ctx.fillStyle = '#E2E8F0';
          ctx.fillText(project.englishTitle, width / 2, height * 0.66, width * 0.8);
          ctx.restore();

          const targetElapsed = ((f + 1) * 1000) / 30;
          const rem = Math.max(0, introPerf + targetElapsed - performance.now());
          if (rem > 1) await new Promise((r) => window.setTimeout(r, rem));
        }
      }

      // Helper for smooth 30fps Ken Burns directional motion (no jitter)
      const drawVisualFrameWithMotion = (
        visualSource: HTMLImageElement | HTMLVideoElement,
        srcW: number,
        srcH: number,
        unitObj: AtomicSyncUnit,
        progress: number,
        unitIndex: number,
        alpha = 1
      ) => {
        // Cosine ease-in-out for buttery smooth motion
        const eased = 0.5 - 0.5 * Math.cos(Math.PI * Math.max(0, Math.min(1, progress)));
        const hasStaticSceneMotion =
          Boolean(sceneImgMap.get(unitObj.id)) || project.jobMode === 'story';
        const motionType = unitObj.motion || (unitIndex % 2 === 0 ? 'zoom-in' : 'pan-right');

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
            // zoom-in (default)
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

      // Render each segment sequentially across the video
      const baseProg = includeAutoTtsBeforeRender ? 22 : 4;
      const recordSpanProg = isDirectMp4 ? 95 - baseProg : 74 - baseProg;
      const crossfadeFrames = 15; // 0.5s crossfade @ 30fps

      let prevVisualState: {
        unit: AtomicSyncUnit;
        source: HTMLImageElement | HTMLVideoElement;
        srcW: number;
        srcH: number;
        index: number;
      } | null = null;

      for (let i = 0; i < workingUnits.length; i++) {
        if (cancelRenderRef.current) {
          recorder.stop();
          sourceVideoEl?.pause();
          await audioCtx.close();
          throw new Error('Render stopped by user.');
        }

        const unit = workingUnits[i];
        setRenderStageText(
          `STEP 2/3 · Rendering ${exportResolution} Scene ${i + 1}/${workingUnits.length} (ID ${String(unit.id).padStart(5, '0')}) · ${unit.speedFactor.toFixed(2)}x`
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
          // SYNC FIX: scene length = the REAL decoded voice length (not an estimate)
          segmentDurationSec =
            narrationBuf.duration / rateBoostMult + (project.overlays.shortPauses ? 0.18 : 0.45);
        }
        // SYNC FIX: play this scene's source window in exactly the narration time
        const sceneWindowSec = Math.max(0.3, (unit.video_end ?? 0) - (unit.video_start ?? 0));
        const exactSceneSpeed = Math.max(
          0.5,
          Math.min(2.0, sceneWindowSec / Math.max(0.3, segmentDurationSec))
        );

        // Duck original audio to 10% while narrator speaks (if ducking enabled)
        if (origAudioGain) {
          origAudioGain.gain.setTargetAtTime(
            duckOriginalAudio && unit.audioDataUrl ? 0.1 : duckOriginalAudio ? 0.15 : 0.45,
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

        // SYNC FIX: start the voice at the same moment the picture starts moving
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

        const totalFramesForUnit = Math.max(15, Math.round(segmentDurationSec * 30));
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
        void totalFramesForUnit;
        for (let f = 0; ; f++) {
          if (cancelRenderRef.current) break;
          // SYNC FIX: scene ends by wall-clock time (same clock the voice uses),
          // not by frame count, so a throttled tab can never push picture behind voice.
          const elapsedMs = performance.now() - unitStartPerf;
          if (elapsedMs >= unitDurMs) break;
          const progressInUnit = Math.min(0.999, elapsedMs / unitDurMs);
          // SYNC FIX: never let the source video run into the NEXT scene's footage
          if (
            hasVideoFrame &&
            sourceVideoEl &&
            !sourceVideoEl.paused &&
            sourceVideoEl.currentTime >= unit.video_end - 0.02
          ) {
            sourceVideoEl.pause();
          }

          // 1. Clear & Background Fill
          ctx.fillStyle = '#07090E';
          ctx.fillRect(0, 0, width, height);

          // 2. Smooth 0.5s Crossfade Transition when entering a new scene image/clip
          const shouldCrossfade =
            Boolean(prevVisualState) &&
            (Boolean(unitImage) || Boolean(unitSceneVideo) || project.jobMode === 'story') &&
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

          // 3. Branding Overlays
          drawChannelBranding();

          // 4. Burned-in Synchronized Burmese Narrator Subtitle (Noto Sans Myanmar bold, max 2 lines)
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

          // Wait until the next 30fps frame boundary (time-based, drift-free)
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

        const stepPct =
          baseProg + Math.round(((i + 1) / workingUnits.length) * recordSpanProg);
        setRenderProgressPercent(stepPct);
        updateEtaFromProgress(stepPct);
      }

      // Optional 2-second Outro Subscribe Card (with smooth BGM fade-out)
      if (outroCardEnabled && !cancelRenderRef.current) {
        setRenderStageText('STEP 2/3 · Rendering 2-second Outro Card...');
        if (bgmGainNode && bgmFadeEnabled) {
          bgmGainNode.gain.linearRampToValueAtTime(0.001, audioCtx.currentTime + 1.9);
        }
        const outroFrames = 60; // 2s @ 30fps
        const outroPerf = performance.now();
        for (let f = 0; f < outroFrames; f++) {
          if (cancelRenderRef.current) break;
          ctx.fillStyle = '#07090E';
          ctx.fillRect(0, 0, width, height);
          if (bgImg && bgImg.naturalWidth > 0) {
            ctx.save();
            ctx.filter = 'blur(28px) brightness(0.26)';
            const sc = Math.max(width / bgImg.naturalWidth, height / bgImg.naturalHeight) * 1.1;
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
            const lh = Math.round(lw * (logoImg.naturalHeight / Math.max(1, logoImg.naturalWidth)));
            ctx.drawImage(logoImg, width / 2 - lw / 2, height * 0.28 - lh / 2, lw, lh);
          }
          const ctaSize = Math.round(Math.min(width, height) * 0.04);
          ctx.font = `700 ${ctaSize}px "Noto Sans Myanmar", sans-serif`;
          ctx.fillStyle = '#FFFFFF';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          const outroLines = wrapMyanmarTextMaxTwoLines(
            (s) => ctx.measureText(s).width,
            outroSubscribeText || 'Subscribe & Like',
            width * 0.82
          );
          outroLines.forEach((line, idx) => {
            ctx.fillText(line, width / 2, height * 0.54 + idx * (ctaSize * 1.5));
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

      // Step 3: Output H.264 + AAC .mp4 (direct MP4 or browser ffmpeg.wasm WebM -> MP4)
      let finalMp4Blob = rawRecordedBlob;
      if (!isDirectMp4) {
        setRenderStageText(
          `STEP 3/3 · Converting WebM → ${exportResolution} MP4 (H.264 + AAC) via ffmpeg.wasm...`
        );
        setRenderProgressPercent(76);
        updateEtaFromProgress(76);
        finalMp4Blob = await convertWebmToMp4(
          rawRecordedBlob,
          (ffPct, ffStage) => {
            setRenderStageText(`STEP 3/3 · ${ffStage}`);
            const overall = 75 + Math.round((ffPct / 100) * 24);
            setRenderProgressPercent(overall);
            updateEtaFromProgress(overall);
          },
          {
            resolution: exportResolution,
            audioBitrateKbps: exportResolution === '1080p' ? 192 : 128,
          }
        );
      }

      const fileName = `${project.id}_${exportResolution}_${ratio.replace(':', 'x')}_recap.mp4`;
      const srtText = buildSrtContent(workingUnits, 'mm_only');
      const srtFileName = `${project.id}_myanmar.srt`;
      const meta = await probeVideoMetadata(finalMp4Blob);
      const savedFinal = await saveRender({
        projectId: project.id,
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

      const videoUrl = URL.createObjectURL(finalMp4Blob);
      setFinalRenderResult(savedFinal);
      setRenderedVideoUrl(videoUrl);
      setRenderedFileName(fileName);
      setRenderProgressPercent(100);
      setRenderEtaText('Done');
      setRenderStageText(
        `COMPLETE · ${fileName} (${(finalMp4Blob.size / 1048576).toFixed(2)} MB · ${exportResolution} H.264/AAC MP4)`
      );

      // Record in Export Analytics History
      recordProjectExport({
        projectId: project.id,
        projectTitle: project.englishTitle,
        fileName,
        format: 'VIDEO_MP4',
        fileSizeBytes: finalMp4Blob.size,
        outputRatio: ratio,
        unitCount: workingUnits.length,
      });

      // Trigger automatic download of the final .mp4 video
      const a = document.createElement('a');
      a.href = videoUrl;
      a.download = fileName;
      a.click();
    } catch (err: unknown) {
      setRenderError(
        err instanceof Error ? err.message : 'Failed to render final MP4 video'
      );
      setRenderEtaText('');
    } finally {
      setIsRenderingFinalVideo(false);
    }
  };

  /**
   * Veo 3 Video Generation from Text (`veo-3.1-fast-generate-preview`)
   * Follows the 3-step server-side POST pattern:
   * 1. POST /api/recap/veo-start
   * 2. POST /api/recap/veo-status (poll)
   * 3. POST /api/recap/veo-download (stream MP4)
   */
  const handleGenerateVeoVideo = async () => {
    if (isGeneratingVeo) return;
    const cleanPrompt = veoPrompt.trim();
    if (!cleanPrompt) {
      setVeoError('Please enter a scene description prompt.');
      return;
    }

    setIsGeneratingVeo(true);
    setVeoError(null);
    setVeoMessageIdx(0);
    setVeoStatusLog('Starting Veo 3 (veo-3.1-fast-generate-preview) operation...');
    if (veoResultVideoUrl) {
      URL.revokeObjectURL(veoResultVideoUrl);
      setVeoResultVideoUrl(null);
    }

    try {
      // 1. Start operation
      const startRes = await fetch('/api/recap/veo-start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: cleanPrompt,
          aspectRatio: veoAspectRatio,
          resolution: veoResolution,
        }),
      });
      const startData = await startRes.json();
      if (!startRes.ok || !startData.operationName) {
        throw new Error(
          startData.error || 'Failed to start Veo 3 video generation.'
        );
      }

      const operationName: string = startData.operationName;
      setVeoStatusLog(`Operation active (${operationName.split('/').pop()}) · Polling status...`);

      // 2. Poll until done
      let isDone = false;
      let attempts = 0;
      while (!isDone && attempts < 90) {
        await new Promise((r) => window.setTimeout(r, 5000));
        attempts++;

        const pollRes = await fetch('/api/recap/veo-status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operationName }),
        });
        const pollData = await pollRes.json();
        if (!pollRes.ok) {
          throw new Error(pollData.error || 'Error polling Veo status');
        }
        if (pollData.error) {
          throw new Error(pollData.error);
        }
        if (pollData.done) {
          isDone = true;
          break;
        }
        setVeoStatusLog(
          `Rendering in progress (Check #${attempts}) · Aspect Ratio ${veoAspectRatio}...`
        );
      }

      if (!isDone) {
        throw new Error('Video generation timed out. Please try again.');
      }

      // 3. Download MP4 stream via backend proxy
      setVeoStatusLog('Downloading rendered MP4 stream from server...');
      const dlRes = await fetch('/api/recap/veo-download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationName }),
      });

      if (!dlRes.ok) {
        const errJson = await dlRes.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to download Veo MP4 stream');
      }

      const videoBlob = await dlRes.blob();
      const veoFileName = `${project.id}_veo3_${veoAspectRatio.replace(':', 'x')}.mp4`;
      const veoMeta = await probeVideoMetadata(videoBlob);
      const savedVeo = await saveRender({
        projectId: project.id,
        fileName: veoFileName,
        mimeType: videoBlob.type || 'video/mp4',
        blob: videoBlob,
        duration: veoMeta.duration,
        width: veoMeta.width,
        height: veoMeta.height,
        kind: 'veo',
      });

      const objectUrl = URL.createObjectURL(videoBlob);
      setVeoRenderResult(savedVeo);
      setVeoResultVideoUrl(objectUrl);
      setVeoStatusLog(
        `Veo 3 MP4 Ready (${(videoBlob.size / 1048576).toFixed(2)} MB) · ${veoAspectRatio}`
      );
      recordProjectExport({
        projectId: project.id,
        projectTitle: project.englishTitle,
        fileName: veoFileName,
        format: 'VEO_MP4',
        fileSizeBytes: videoBlob.size,
        outputRatio: veoAspectRatio,
        unitCount: project.units.length,
      });
    } catch (_veoErr: unknown) {
      // Automatic Free-Tier Fallback when Paid API Key is declined or unavailable:
      // Generates a real downloadable 16:9 or 9:16 video from text using gemini-3.8-flash + Burmese TTS + 30fps Canvas compositor
      try {
        setVeoStatusLog(
          'Paid Veo key not attached — switching to Free Studio Motion Video Synthesizer (gemini-3.8-flash + Burmese TTS)...'
        );

        const scriptData = await fetchWithProgress<{
          shots?: Array<{
            shotTitle: string;
            englishNarration: string;
            burmeseNarration: string;
            accentHex: string;
          }>;
        }>(
          '/api/recap/free-scene-script',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              prompt: cleanPrompt,
              movieTitle: project.englishTitle,
            }),
          },
          (msg) => setVeoStatusLog(msg)
        ).catch(() => ({ shots: [] }));
        const shots: Array<{
          shotTitle: string;
          englishNarration: string;
          burmeseNarration: string;
          accentHex: string;
        }> =
          Array.isArray(scriptData.shots) && scriptData.shots.length > 0
            ? scriptData.shots
            : [
                {
                  shotTitle: 'SHOT 01 · WIDE ESTABLISHING PUSH-IN',
                  englishNarration: cleanPrompt,
                  burmeseNarration:
                    project.units[0]?.translation || cleanPrompt,
                  accentHex: '#3B82F6',
                },
              ];

        const width = veoAspectRatio === '9:16' ? 720 : 1280;
        const height = veoAspectRatio === '9:16' ? 1280 : 720;
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Canvas 2D context unavailable');

        const bgImg = new Image();
        bgImg.crossOrigin = 'anonymous';
        await new Promise<void>((resolve) => {
          bgImg.onload = () => resolve();
          bgImg.onerror = () => resolve();
          bgImg.src = project.thumbnailUrl;
        });

        const audioCtx = new AudioContext();
        const destNode = audioCtx.createMediaStreamDestination();
        const canvasStream = canvas.captureStream(30);
        const combinedStream = new MediaStream([
          ...canvasStream.getVideoTracks(),
          ...destNode.stream.getAudioTracks(),
        ]);

        const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
          ? 'video/webm;codecs=vp9,opus'
          : 'video/webm';
        const chunks: BlobPart[] = [];
        const recorder = new MediaRecorder(combinedStream, { mimeType: mime });
        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) chunks.push(e.data);
        };
        const stopPromise = new Promise<Blob>((resolve) => {
          recorder.onstop = () => resolve(new Blob(chunks, { type: mime }));
        });

        recorder.start(100);

        for (let sIdx = 0; sIdx < shots.length; sIdx++) {
          const shot = shots[sIdx];
          setVeoStatusLog(
            `Rendering Scene Shot ${sIdx + 1}/${shots.length}: ${shot.shotTitle} (${veoAspectRatio})...`
          );

          // Synthesize Burmese TTS for the shot if available
          let shotDurSec = 2.4;
          try {
            const ttsData = await fetchWithProgress<{
              audioDataUrl?: string;
              durationSeconds?: number;
            }>(
              '/api/recap/tts',
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  text: shot.burmeseNarration,
                  voicePersona: project.voicePersona,
                  shortPauses: true,
                }),
              },
              (msg) => setVeoStatusLog(msg)
            );
            if (ttsData.audioDataUrl) {
              const audioResp = await fetch(ttsData.audioDataUrl);
              const arrBuf = await audioResp.arrayBuffer();
              const audioBuf = await audioCtx.decodeAudioData(arrBuf);
              const src = audioCtx.createBufferSource();
              src.buffer = audioBuf;
              src.connect(destNode);
              src.start();
              const dur = audioBuf.duration || Number(ttsData.durationSeconds) || 2.4;
              shotDurSec = Math.min(4.5, Math.max(2.2, dur));
            }
          } catch {
            // Keep visual shot duration
          }

          const totalFrames = Math.round(shotDurSec * 30);
          for (let f = 0; f < totalFrames; f++) {
            const prog = f / totalFrames;
            const zoom = 1.04 + prog * 0.08;
            const panX = (sIdx % 2 === 0 ? 1 : -1) * (prog - 0.5) * 28;

            ctx.fillStyle = '#07090E';
            ctx.fillRect(0, 0, width, height);

            const srcW = bgImg.naturalWidth || 1280;
            const srcH = bgImg.naturalHeight || 720;
            const scale = Math.max(width / srcW, height / srcH) * zoom;

            ctx.save();
            ctx.translate(width / 2 + panX, height / 2);
            ctx.drawImage(
              bgImg,
              (-srcW * scale) / 2,
              (-srcH * scale) / 2,
              srcW * scale,
              srcH * scale
            );
            ctx.restore();

            // Atmospheric gradient overlay
            const grad = ctx.createLinearGradient(0, 0, 0, height);
            grad.addColorStop(0, 'rgba(8, 10, 15, 0.65)');
            grad.addColorStop(0.5, 'rgba(8, 10, 15, 0.15)');
            grad.addColorStop(1, 'rgba(8, 10, 15, 0.88)');
            ctx.fillStyle = grad;
            ctx.fillRect(0, 0, width, height);

            // Top shot header
            ctx.fillStyle = '#60A5FA';
            ctx.font = '600 14px "JetBrains Mono", monospace';
            ctx.textAlign = 'left';
            ctx.fillText(
              `${shot.shotTitle} · ${veoAspectRatio}`,
              28,
              36
            );

            // Bottom Burmese Narration
            drawBurmeseSubtitleOverlay(
              ctx,
              shot.burmeseNarration,
              width,
              height,
              veoAspectRatio,
              subtitleSize,
              subtitleStyle
            );

            await new Promise((r) => window.setTimeout(r, 33));
          }
        }

        recorder.stop();
        const blob = await stopPromise;
        await audioCtx.close();

        const freeFileName = `${project.id}_veo3_${veoAspectRatio.replace(':', 'x')}.webm`;
        const freeMeta = await probeVideoMetadata(blob);
        const freeSrt =
          shots.length > 0
            ? shots
                .map((sh, idx) => {
                  const sStart = idx * 3;
                  const sEnd = (idx + 1) * 3;
                  const pad = (n: number) => String(n).padStart(2, '0');
                  const fmt = (sec: number) =>
                    `00:${pad(Math.floor(sec / 60))}:${pad(sec % 60)},000`;
                  return `${idx + 1}\n${fmt(sStart)} --> ${fmt(sEnd)}\n${sh.burmeseNarration}`;
                })
                .join('\n\n')
            : undefined;
        const savedFreeMotion = await saveRender({
          projectId: project.id,
          fileName: freeFileName,
          mimeType: blob.type || mime,
          blob,
          duration: freeMeta.duration,
          width: freeMeta.width || width,
          height: freeMeta.height || height,
          srtText: freeSrt,
          srtFileName: `${project.id}_free_motion.srt`,
          kind: 'free_motion',
        });

        const url = URL.createObjectURL(blob);
        setVeoRenderResult(savedFreeMotion);
        setVeoResultVideoUrl(url);
        setVeoStatusLog(
          `Scene Video Ready (${(blob.size / 1048576).toFixed(2)} MB) · ${veoAspectRatio} Free Studio Engine`
        );
        recordProjectExport({
          projectId: project.id,
          projectTitle: project.englishTitle,
          fileName: freeFileName,
          format: 'VEO_MP4',
          fileSizeBytes: blob.size,
          outputRatio: veoAspectRatio,
          unitCount: project.units.length,
        });
      } catch (fallbackErr: unknown) {
        setVeoError(
          fallbackErr instanceof Error
            ? fallbackErr.message
            : 'Video generation failed'
        );
      }
    } finally {
      setIsGeneratingVeo(false);
    }
  };

  // Export all job folder files at once (smart_sync_plan.json, timestamp_translations.json, myanmar.srt)
  const handleDownloadJobBundleFiles = () => {
    const plan = buildSmartSyncPlanJson(
      project.englishTitle,
      project.units,
      project.storyContext,
      project.overlays
    );
    const translationsPayload = {
      planner_mode: 'timestamp_translation_en_to_mm_narrator_v1',
      source_title: project.englishTitle,
      items: project.units.map((u) => ({
        id: u.id,
        start: u.start,
        end: u.end,
        source_text: u.source_text,
        translation: u.translation,
      })),
    };
    const srtContent = buildSrtContent(project.units, 'mm_only');

    const triggerDl = (
      name: string,
      content: string,
      type: string,
      format: 'PACKAGE_JSON' | 'SUBTITLE_SRT'
    ) => {
      const b = new Blob([content], { type });
      recordProjectExport({
        projectId: project.id,
        projectTitle: project.englishTitle,
        fileName: name,
        format,
        fileSizeBytes: b.size,
        outputRatio: project.overlays.outputRatio,
        unitCount: project.units.length,
      });
      const u = URL.createObjectURL(b);
      const a = document.createElement('a');
      a.href = u;
      a.download = name;
      a.click();
      URL.revokeObjectURL(u);
    };

    triggerDl(
      `${project.id}_smart_sync_plan.json`,
      JSON.stringify(plan, null, 2),
      'application/json',
      'PACKAGE_JSON'
    );
    triggerDl(
      `${project.id}_timestamp_translations.json`,
      JSON.stringify(translationsPayload, null, 2),
      'application/json',
      'PACKAGE_JSON'
    );
    triggerDl(
      `${project.id}_myanmar.srt`,
      srtContent,
      'text/plain;charset=utf-8',
      'SUBTITLE_SRT'
    );
  };

  const handleDownloadSceneImagesZip = async () => {
    const unitsWithImg = project.units.filter((u) => Boolean(u.imageUrl));
    if (unitsWithImg.length === 0) return;
    const zip = new JSZip();
    for (let idx = 0; idx < unitsWithImg.length; idx++) {
      const u = unitsWithImg[idx];
      const url = u.imageUrl!;
      try {
        if (url.startsWith('data:')) {
          const commaIdx = url.indexOf(',');
          const header = url.slice(0, commaIdx);
          const ext = header.includes('jpeg') || header.includes('jpg') ? 'jpg' : 'png';
          zip.file(`scene_${String(idx + 1).padStart(3, '0')}.${ext}`, url.slice(commaIdx + 1), {
            base64: true,
          });
        } else {
          const resp = await fetch(url);
          const blob = await resp.blob();
          const ext = blob.type.includes('jpeg') ? 'jpg' : 'png';
          zip.file(`scene_${String(idx + 1).padStart(3, '0')}.${ext}`, blob);
        }
      } catch {
        // Skip broken URL
      }
    }
    const zipBlob = await zip.generateAsync({ type: 'blob' });
    const dlUrl = URL.createObjectURL(zipBlob);
    const a = document.createElement('a');
    a.href = dlUrl;
    a.download = `${project.id}_scene_images.zip`;
    a.click();
    URL.revokeObjectURL(dlUrl);
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-xs flex items-center justify-center p-2.5 sm:p-4">
      <div className="w-full max-w-3xl border border-[#242B3A] bg-[#11151E] rounded-xl overflow-hidden shadow-2xl flex flex-col max-h-[94vh]">
        {/* Top Modal Header & Mode Switcher */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 sm:px-6 py-3.5 sm:py-4 border-b border-[#1E2430] bg-[#0D1118]">
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => setActiveTab('export')}
              className={`px-3 sm:px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-2 transition-colors cursor-pointer ${
                activeTab === 'export'
                  ? 'bg-[#3B82F6] text-white'
                  : 'bg-[#161C28] text-[#94A3B8] hover:text-white'
              }`}
            >
              <Download className="w-3.5 h-3.5 shrink-0" />
              <span>Final Video Export</span>
            </button>

            <button
              onClick={() => setActiveTab('veo')}
              className={`px-3 sm:px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-2 transition-colors cursor-pointer ${
                activeTab === 'veo'
                  ? 'bg-[#3B82F6] text-white'
                  : 'bg-[#161C28] text-[#94A3B8] hover:text-white'
              }`}
            >
              <Video className="w-3.5 h-3.5 shrink-0" />
              <span>Generate Video (Veo 3)</span>
            </button>

            <button
              onClick={() => setActiveTab('analytics')}
              className={`px-3 sm:px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-2 transition-colors cursor-pointer ${
                activeTab === 'analytics'
                  ? 'bg-[#3B82F6] text-white'
                  : 'bg-[#161C28] text-[#94A3B8] hover:text-white'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5 shrink-0" />
              <span>Analytics ({projectHistory.length})</span>
            </button>
          </div>

          <button
            onClick={onClose}
            className="text-[#94A3B8] hover:text-white cursor-pointer ml-auto"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-4 sm:p-6 space-y-5 sm:space-y-6 overflow-y-auto flex-1">
          {activeTab === 'export' ? (
            /* TAB 1: FINAL PROJECT VIDEO RENDER, EXPORT & DOWNLOAD */
            <div className="space-y-6">
              <div className="space-y-1">
                <div className="text-xs font-mono-tabular text-[#60A5FA]">
                  edge_tts_smart_sync / final_mp4 (H.264 + AAC) ·{' '}
                  {project.overlays.outputRatio}
                </div>
                <h2 className="text-lg font-bold text-white font-myanmar">
                  {project.myanmarTitle} — Final MP4 Video Render & Export
                </h2>
                <p className="text-xs text-[#94A3B8]">
                  Composites your real video footage, {project.units.length} Smart Sync units, Myanmar Title banner, Watermark Blur Boxes, Burmese Narrator voice, and burned-in Myanmar subtitles into a standard H.264 + AAC .mp4 download.
                </p>
              </div>

              {/* YouTube Source Missing Local Video Prompt OR Attached Video Confirmation */}
              {isYoutubeMissingMp4 ? (
                <div className="p-4 rounded-xl bg-[#271C0B] border border-[#D97706]/60 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle className="w-5 h-5 text-[#FBBF24] shrink-0 mt-0.5" />
                      <div className="space-y-1">
                        <div className="text-xs sm:text-sm font-bold text-[#FDE68A]">
                          Upload the MP4 of this video to render
                        </div>
                        <p className="text-[11px] text-[#FCD34D]/90 font-myanmar">
                          ဤ YouTube Recap အတွက် ဗီဒီယိုဖိုင် (MP4/MOV/WEBM) ကို ပူးတွဲတင်ပေးပါ — ခွဲခြမ်းစိတ်ဖြာမှုကို အစမှ ပြန်လုပ်စရာမလိုဘဲ Burmese voice နှင့် စာတန်းထိုးများဖြင့် MP4 ထုတ်ပေးပါမည်။
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {project.sourceYoutubeUrl && (
                        <button
                          type="button"
                          onClick={handleRetryServerDownload}
                          disabled={isRetryingServerDownload}
                          className="px-3 py-2 bg-[#1E293B] hover:bg-[#28354C] disabled:opacity-50 border border-[#3B82F6]/50 text-xs font-semibold text-[#60A5FA] rounded-lg flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                        >
                          {isRetryingServerDownload ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          <span>
                            {isRetryingServerDownload
                              ? `Downloading (${retryDownloadPercent}%)...`
                              : 'Retry Server Download'}
                          </span>
                        </button>
                      )}

                      <label className="px-4 py-2 bg-[#D97706] hover:bg-[#B45309] text-white text-xs font-semibold rounded-lg flex items-center gap-1.5 cursor-pointer whitespace-nowrap">
                        <Upload className="w-3.5 h-3.5" />
                        <span>Upload MP4 Video</span>
                        <input
                          type="file"
                          accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm"
                          onChange={handleAttachMp4FromExportModal}
                          className="hidden"
                        />
                      </label>
                    </div>
                  </div>

                  {isRetryingServerDownload && retryDownloadStage && (
                    <div className="text-[11px] font-mono-tabular text-[#93C5FD] bg-[#0B0E14] border border-[#1E2430] rounded-lg px-3 py-2">
                      {retryDownloadStage} ({retryDownloadPercent}%)
                    </div>
                  )}

                  {project.sourceDownloadError && (
                    <div className="p-2.5 rounded-lg bg-[#3B1D24] border border-[#7F2D3B] text-xs space-y-1">
                      <div className="font-semibold text-[#FECACA]">
                        Server Download Error: {project.sourceDownloadError}
                      </div>
                      {project.sourceDownloadErrorMm && (
                        <div className="text-[11px] text-[#FCA5A5] font-myanmar">
                          {project.sourceDownloadErrorMm}
                        </div>
                      )}
                      {project.sourceDownloadErrorDetail && (
                        <div className="text-[11px] font-mono-tabular text-[#FDA4AF]/90 bg-[#271117] border border-[#5C232D] rounded px-2 py-1 break-words">
                          Detail: {project.sourceDownloadErrorDetail}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ) : effectiveVideoUrl ? (
                <div className="px-4 py-2.5 rounded-xl bg-[#0F241B] border border-[#16A34A]/50 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2 text-[#4ADE80] font-medium">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>
                      Real source footage attached
                      {localAttachedName
                        ? `: ${localAttachedName}`
                        : project.sourceVideoUrl === effectiveVideoUrl
                        ? ' (Downloaded from YouTube on server · ready for MP4 render)'
                        : ' (ready for MP4 render)'}
                    </span>
                  </div>
                  <label className="text-[11px] text-[#94A3B8] hover:text-white underline cursor-pointer">
                    Replace MP4
                    <input
                      type="file"
                      accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm"
                      onChange={handleAttachMp4FromExportModal}
                      className="hidden"
                    />
                  </label>
                </div>
              ) : null}

              {renderError && (
                <div className="p-3 rounded-lg bg-[#3B1D24] border border-[#6E303D] text-xs text-[#FCA5A5] space-y-1">
                  <div>{renderError}</div>
                  {renderRateLimitUrl && (
                    <a
                      href={renderRateLimitUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-block font-semibold text-[#93C5FD] hover:text-white underline"
                    >
                      Check Gemini Free Tier Quota &amp; Limits: {renderRateLimitUrl} ↗
                    </a>
                  )}
                </div>
              )}

              {/* Export Quality, Format, Subtitle, Branding & Audio Controls */}
              <div className="space-y-4 border border-[#1E2430] bg-[#0B0E14] rounded-xl p-4">
                {/* Pre-render Estimated Output Banner */}
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#181E2B]">
                  <div className="text-xs font-semibold text-white">
                    Broadcast Quality & Format Settings (30fps H.264 + AAC)
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono-tabular">
                    <span className="px-2 py-0.5 rounded bg-[#131C2E] border border-[#2B3B55] text-[#93C5FD]">
                      Est. Duration: {formatShortTime(estimatedTotalDurationSec)}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-[#0F241B] border border-[#16A34A]/40 text-[#4ADE80]">
                      Est. MP4 Size: ~{estimatedFileSizeMb} MB
                    </span>
                  </div>
                </div>

                {/* Row 1: Quality (1080p/720p) + Output Ratio (16:9 / 9:16) + Render Mode */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[11px] text-[#94A3B8] mb-1">
                      Video Quality (30fps)
                    </label>
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setExportResolution('1080p');
                          persistBrandingOverlayChanges({ exportResolution: '1080p' });
                        }}
                        className={`py-1.5 px-2 rounded border text-xs font-mono-tabular font-semibold cursor-pointer ${
                          exportResolution === '1080p'
                            ? 'bg-[#3B82F6] border-[#3B82F6] text-white'
                            : 'bg-[#11151E] border-[#242B3A] text-[#94A3B8] hover:text-white'
                        }`}
                      >
                        1080p · 8M
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setExportResolution('720p');
                          persistBrandingOverlayChanges({ exportResolution: '720p' });
                        }}
                        className={`py-1.5 px-2 rounded border text-xs font-mono-tabular font-semibold cursor-pointer ${
                          exportResolution === '720p'
                            ? 'bg-[#3B82F6] border-[#3B82F6] text-white'
                            : 'bg-[#11151E] border-[#242B3A] text-[#94A3B8] hover:text-white'
                        }`}
                      >
                        720p · 5M
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] text-[#94A3B8] mb-1">
                      Aspect Ratio
                    </label>
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setExportOutputRatio('16:9');
                          persistBrandingOverlayChanges({ outputRatio: '16:9' });
                        }}
                        className={`py-1.5 px-2 rounded border text-xs font-mono-tabular font-semibold cursor-pointer ${
                          exportOutputRatio === '16:9'
                            ? 'bg-[#3B82F6] border-[#3B82F6] text-white'
                            : 'bg-[#11151E] border-[#242B3A] text-[#94A3B8] hover:text-white'
                        }`}
                      >
                        16:9 YT
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setExportOutputRatio('9:16');
                          persistBrandingOverlayChanges({ outputRatio: '9:16' });
                        }}
                        className={`py-1.5 px-2 rounded border text-xs font-mono-tabular font-semibold cursor-pointer ${
                          exportOutputRatio === '9:16'
                            ? 'bg-[#3B82F6] border-[#3B82F6] text-white'
                            : 'bg-[#11151E] border-[#242B3A] text-[#94A3B8] hover:text-white'
                        }`}
                      >
                        9:16 Shorts
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] text-[#94A3B8] mb-1">
                      Render Timing Mode
                    </label>
                    <select
                      value={exportDurationPerUnitCap}
                      onChange={(e) =>
                        setExportDurationPerUnitCap(
                          e.target.value as 'full' | 'fast_preview'
                        )
                      }
                      className="w-full px-2.5 py-1.5 bg-[#11151E] border border-[#242B3A] rounded text-xs text-white"
                    >
                      <option value="full">
                        Full Smart Sync ({project.jobMode === 'recap' && project.targetRecapMinutes ? `~${project.targetRecapMinutes}m Recap` : 'Full TTS'})
                      </option>
                      <option value="fast_preview">
                        Fast Preview (~2s/scene)
                      </option>
                    </select>
                  </div>
                </div>

                {/* Row 2: Burned-in Myanmar Subtitles & Style */}
                <div className="pt-3 border-t border-[#181E2B] grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={burnSubtitles}
                      onChange={(e) => setBurnSubtitles(e.target.checked)}
                      className="mt-0.5 accent-[#3B82F6]"
                    />
                    <span className="text-xs text-[#CBD5E1] font-myanmar">
                      Burn-in Myanmar Subtitles (Syllable-wrapped, max 2 lines)
                    </span>
                  </label>

                  <div>
                    <label className="block text-[11px] text-[#94A3B8] mb-1">
                      Subtitle Size
                    </label>
                    <div className="grid grid-cols-3 gap-1">
                      {(['S', 'M', 'L'] as SubtitleSize[]).map((sz) => (
                        <button
                          key={sz}
                          type="button"
                          disabled={!burnSubtitles}
                          onClick={() => {
                            setSubtitleSize(sz);
                            persistBrandingOverlayChanges({ subtitleSize: sz });
                          }}
                          className={`py-1 rounded border text-xs font-mono-tabular cursor-pointer disabled:opacity-40 ${
                            subtitleSize === sz
                              ? 'bg-[#1E293B] border-[#3B82F6] text-white'
                              : 'bg-[#11151E] border-[#242B3A] text-[#94A3B8]'
                          }`}
                        >
                          {sz}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] text-[#94A3B8] mb-1">
                      Subtitle Style
                    </label>
                    <div className="grid grid-cols-2 gap-1">
                      <button
                        type="button"
                        disabled={!burnSubtitles}
                        onClick={() => {
                          setSubtitleStyle('outline');
                          persistBrandingOverlayChanges({ subtitleStyle: 'outline' });
                        }}
                        className={`py-1 px-2 rounded border text-xs cursor-pointer disabled:opacity-40 ${
                          subtitleStyle === 'outline'
                            ? 'bg-[#1E293B] border-[#3B82F6] text-white'
                            : 'bg-[#11151E] border-[#242B3A] text-[#94A3B8]'
                        }`}
                      >
                        Outline
                      </button>
                      <button
                        type="button"
                        disabled={!burnSubtitles}
                        onClick={() => {
                          setSubtitleStyle('box');
                          persistBrandingOverlayChanges({ subtitleStyle: 'box' });
                        }}
                        className={`py-1 px-2 rounded border text-xs cursor-pointer disabled:opacity-40 ${
                          subtitleStyle === 'box'
                            ? 'bg-[#1E293B] border-[#3B82F6] text-white'
                            : 'bg-[#11151E] border-[#242B3A] text-[#94A3B8]'
                        }`}
                      >
                        Black Box
                      </button>
                    </div>
                  </div>
                </div>

                {/* Row 3: Channel Branding (PNG Logo, Top Banner, 3s Intro & 2s Outro Card) */}
                <div className="pt-3 border-t border-[#181E2B] space-y-2.5">
                  <div className="text-[11px] font-semibold text-[#CBD5E1]">
                    Optional Channel Branding (Title Banner, PNG Logo, Intro & Outro Cards)
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-center">
                    <label className="flex items-center gap-2 text-xs text-[#CBD5E1] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={showTitleBanner}
                        onChange={(e) => setShowTitleBanner(e.target.checked)}
                        className="accent-[#3B82F6]"
                      />
                      <span>Top Myanmar Banner</span>
                    </label>

                    <label className="flex items-center gap-2 text-xs text-[#CBD5E1] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={introCardEnabled}
                        onChange={(e) => {
                          setIntroCardEnabled(e.target.checked);
                          persistBrandingOverlayChanges({
                            introCardEnabled: e.target.checked,
                          });
                        }}
                        className="accent-[#3B82F6]"
                      />
                      <span>3s Intro Title Card</span>
                    </label>

                    <label className="flex items-center gap-2 text-xs text-[#CBD5E1] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={outroCardEnabled}
                        onChange={(e) => {
                          setOutroCardEnabled(e.target.checked);
                          persistBrandingOverlayChanges({
                            outroCardEnabled: e.target.checked,
                          });
                        }}
                        className="accent-[#3B82F6]"
                      />
                      <span>2s Outro Subscribe Card</span>
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5">
                    <label className="px-3 py-1.5 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] rounded-lg text-xs text-[#60A5FA] flex items-center gap-1.5 cursor-pointer">
                      <ImageIcon className="w-3.5 h-3.5" />
                      <span>
                        {logoImageDataUrl ? 'Change PNG Logo' : 'Upload Channel Logo (PNG)'}
                      </span>
                      <input
                        type="file"
                        accept="image/png,image/webp,image/jpeg"
                        onChange={handleUploadChannelLogoPng}
                        className="hidden"
                      />
                    </label>

                    {logoImageDataUrl && (
                      <button
                        type="button"
                        onClick={() => {
                          setLogoImageDataUrl(undefined);
                          persistBrandingOverlayChanges({ logoImageDataUrl: undefined });
                        }}
                        className="px-2.5 py-1.5 rounded bg-[#1F1720] border border-[#5C232D] text-[11px] text-[#FCA5A5] cursor-pointer"
                      >
                        Remove PNG
                      </button>
                    )}

                    <select
                      value={logoCorner}
                      onChange={(e) => {
                        const c = e.target.value as LogoCorner;
                        setLogoCorner(c);
                        persistBrandingOverlayChanges({ logoCorner: c });
                      }}
                      className="px-2.5 py-1.5 bg-[#11151E] border border-[#242B3A] rounded text-xs text-white"
                    >
                      <option value="top-right">Logo: Top Right</option>
                      <option value="top-left">Logo: Top Left</option>
                      <option value="bottom-right">Logo: Bottom Right</option>
                      <option value="bottom-left">Logo: Bottom Left</option>
                    </select>
                  </div>

                  {outroCardEnabled && (
                    <div>
                      <label className="block text-[11px] text-[#94A3B8] mb-1">
                        Outro Subscribe Text (Editable)
                      </label>
                      <input
                        type="text"
                        value={outroSubscribeText}
                        onChange={(e) => {
                          setOutroSubscribeText(e.target.value);
                          persistBrandingOverlayChanges({
                            outroSubscribeText: e.target.value,
                          });
                        }}
                        className="w-full px-3 py-1.5 bg-[#11151E] border border-[#242B3A] rounded text-xs text-white font-myanmar"
                      />
                    </div>
                  )}
                </div>

                {/* Row 4: Audio Normalization (-14 LUFS), Original Ducking & Optional BGM */}
                <div className="pt-3 border-t border-[#181E2B] space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex items-center gap-2 text-xs text-[#CBD5E1] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={includeAutoTtsBeforeRender}
                        onChange={(e) =>
                          setIncludeAutoTtsBeforeRender(e.target.checked)
                        }
                        className="accent-[#3B82F6]"
                      />
                      <span>Auto-TTS + Normalize Narration (~-14 LUFS)</span>
                    </label>

                    <label className="flex items-center gap-2 text-xs text-[#CBD5E1] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={duckOriginalAudio}
                        onChange={(e) => {
                          setDuckOriginalAudio(e.target.checked);
                          persistBrandingOverlayChanges({
                            duckOriginalAudio: e.target.checked,
                          });
                        }}
                        className="accent-[#3B82F6]"
                      />
                      <span>Duck Original Audio (~10% under voice)</span>
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <label className="px-3 py-1.5 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] rounded-lg text-xs text-[#60A5FA] flex items-center gap-1.5 cursor-pointer">
                      <Music className="w-3.5 h-3.5" />
                      <span>{bgmFile ? bgmFile.name : 'Upload Background Music (Optional)'}</span>
                      <input
                        type="file"
                        accept="audio/*"
                        onChange={(e) => setBgmFile(e.target.files?.[0] || null)}
                        className="hidden"
                      />
                    </label>

                    {bgmFile && (
                      <>
                        <div className="flex items-center gap-2 text-xs">
                          <span className="text-[#94A3B8]">BGM:</span>
                          <input
                            type="range"
                            min={0}
                            max={100}
                            value={bgmVolumePercent}
                            onChange={(e) => {
                              const v = Number(e.target.value);
                              setBgmVolumePercent(v);
                              persistBrandingOverlayChanges({ bgmVolumePercent: v });
                            }}
                            className="w-24 accent-[#3B82F6]"
                          />
                          <span className="font-mono-tabular text-[#60A5FA] w-8">
                            {bgmVolumePercent}%
                          </span>
                        </div>

                        <label className="flex items-center gap-1.5 text-xs text-[#CBD5E1] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={bgmFadeEnabled}
                            onChange={(e) => {
                              setBgmFadeEnabled(e.target.checked);
                              persistBrandingOverlayChanges({
                                bgmFadeEnabled: e.target.checked,
                              });
                            }}
                            className="accent-[#3B82F6]"
                          />
                          <span>Fade In/Out</span>
                        </label>

                        <button
                          type="button"
                          onClick={() => setBgmFile(null)}
                          className="text-[11px] text-[#FCA5A5] hover:underline cursor-pointer"
                        >
                          Clear BGM
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Render Progress Bar with Live Time Remaining */}
              {isRenderingFinalVideo && (
                <div className="border border-[#2B3548] bg-[#0B0E14] rounded-xl p-4 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="text-[#60A5FA] font-medium flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                      <span>{renderStageText}</span>
                    </span>
                    <div className="flex items-center gap-2.5 font-mono-tabular shrink-0">
                      {renderEtaText && (
                        <span className="text-[#94A3B8]">{renderEtaText}</span>
                      )}
                      <span className="text-white font-semibold">
                        {renderProgressPercent}%
                      </span>
                    </div>
                  </div>
                  <div className="w-full h-2 bg-[#161C28] rounded-full overflow-hidden">
                    <div
                      style={{ width: `${renderProgressPercent}%` }}
                      className="h-full bg-[#3B82F6] transition-all duration-200"
                    />
                  </div>
                </div>
              )}

              {/* Rendered Video Preview & Direct Download Card (persisted via IndexedDB) */}
              {(finalRenderResult || renderedVideoUrl) && (
                <ExportResultPanel
                  blob={finalRenderResult?.blob}
                  objectUrl={
                    finalRenderResult ? undefined : renderedVideoUrl
                  }
                  fileName={
                    finalRenderResult?.fileName || renderedFileName
                  }
                  mimeType={finalRenderResult?.mimeType || 'video/mp4'}
                  durationSec={finalRenderResult?.duration}
                  width={finalRenderResult?.width}
                  height={finalRenderResult?.height}
                  srtText={
                    finalRenderResult?.srtText ||
                    (project.units.length > 0
                      ? buildSrtContent(project.units, 'mm_only')
                      : undefined)
                  }
                  srtFileName={
                    finalRenderResult?.srtFileName ||
                    `${project.id}_myanmar.srt`
                  }
                  title={
                    renderStageText ||
                    'Saved Final Render · ပြန်ကြည့်ရန်နှင့် ဒေါင်းလုဒ်လုပ်ရန် အသင့်ဖြစ်ပါပြီ'
                  }
                />
              )}

              {/* Recent Export History Quick Strip */}
              {projectHistory.length > 0 && (
                <div className="border border-[#1E2430] bg-[#0B0E14] rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div className="flex items-center gap-2.5 text-[#CBD5E1] font-mono-tabular">
                    <Clock className="w-3.5 h-3.5 text-[#60A5FA] shrink-0" />
                    <span>Latest Export:</span>
                    <span className="text-white font-semibold truncate max-w-[210px]">
                      {projectHistory[0].fileName}
                    </span>
                    <span className="text-[#4ADE80]">
                      ({formatBytesReadable(projectHistory[0].fileSizeBytes)})
                    </span>
                    <span className="text-[#64748B] hidden sm:inline">
                      · {formatExportTimestamp(projectHistory[0].timestampIso)}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('analytics')}
                    className="text-[#60A5FA] hover:text-white font-medium flex items-center gap-1 cursor-pointer shrink-0"
                  >
                    <BarChart3 className="w-3.5 h-3.5" />
                    <span>View History ({projectHistory.length}) →</span>
                  </button>
                </div>
              )}

              {/* Action Buttons */}
              <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#1E2430]">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={handleDownloadJobBundleFiles}
                    className="px-3.5 py-2 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-[#E7EAF0] text-xs font-medium rounded-lg flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileText className="w-3.5 h-3.5 text-[#60A5FA]" />
                    <span>
                      Download Plan + .SRT
                    </span>
                  </button>

                  {project.units.some((u) => Boolean(u.imageUrl)) && (
                    <button
                      type="button"
                      onClick={handleDownloadSceneImagesZip}
                      className="px-3.5 py-2 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-[#E7EAF0] text-xs font-medium rounded-lg flex items-center gap-1.5 cursor-pointer"
                    >
                      <ImageIcon className="w-3.5 h-3.5 text-[#FBBF24]" />
                      <span>Download Images (.zip)</span>
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-2.5">
                  {isRenderingFinalVideo && (
                    <button
                      onClick={() => {
                        cancelRenderRef.current = true;
                      }}
                      className="px-3.5 py-2 bg-[#3B1D24] hover:bg-[#4F242E] text-[#FCA5A5] text-xs font-medium rounded-lg cursor-pointer"
                    >
                      Stop Render
                    </button>
                  )}

                  <button
                    onClick={handleRenderAndExportFinalVideo}
                    disabled={isRenderingFinalVideo || isYoutubeMissingMp4}
                    className="px-5 py-2.5 bg-[#3B82F6] hover:bg-[#2563EB] disabled:opacity-50 text-white text-xs font-semibold rounded-lg flex items-center gap-2 cursor-pointer"
                  >
                    <Download className="w-4 h-4" />
                    <span>
                      {isRenderingFinalVideo
                        ? `Rendering MP4 (${renderProgressPercent}%)...`
                        : 'Render & Download Final Video (.mp4)'}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          ) : activeTab === 'veo' ? (
            /* TAB 2: VEO 3 VIDEO GENERATION FROM TEXT (veo-3.1-fast-generate-preview) */
            <div className="space-y-5">
              <div className="space-y-1">
                <div className="text-xs font-mono-tabular text-[#60A5FA]">
                  Model: veo-3.1-fast-generate-preview · Aspect Ratio: 16:9 or 9:16
                </div>
                <h2 className="text-lg font-bold text-white">
                  Generate Movie Recap Video Scene from Text (Veo 3)
                </h2>
                <p className="text-xs text-[#94A3B8]">
                  Generate custom cinematic video footage from any scene description using Veo 3, download the MP4, or load it directly into the Production Studio canvas.
                </p>
              </div>

              {veoError && (
                <div className="p-3 rounded-lg bg-[#3B1D24] border border-[#6E303D] text-xs text-[#FCA5A5]">
                  {veoError}
                </div>
              )}

              {/* Segment Quick-Fill Buttons */}
              <div className="space-y-1.5">
                <span className="text-xs text-[#94A3B8]">
                  Quick-fill prompt from project narration segments:
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {project.units.slice(0, 5).map((u) => (
                    <button
                      key={u.id}
                      onClick={() =>
                        setVeoPrompt(
                          `Cinematic movie scene: ${u.source_text}`
                        )
                      }
                      className="px-2.5 py-1 bg-[#0B0E14] hover:bg-[#1E293B] border border-[#242B3A] rounded text-xs font-mono-tabular text-[#CBD5E1] cursor-pointer"
                    >
                      ID {String(u.id).padStart(5, '0')}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <label className="block text-xs font-medium text-[#CBD5E1]">
                  Scene Text Prompt
                </label>
                <textarea
                  rows={3}
                  value={veoPrompt}
                  onChange={(e) => setVeoPrompt(e.target.value)}
                  placeholder="Describe the movie scene, camera movement, lighting, and atmosphere..."
                  className="w-full p-3 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-white focus:outline-none focus:border-[#3B82F6]"
                />
              </div>

              {/* Aspect Ratio (16:9 Landscape or 9:16 Portrait) & Resolution */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-[#CBD5E1] mb-1.5">
                    Aspect Ratio (Required: 16:9 or 9:16)
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setVeoAspectRatio('16:9')}
                      className={`py-2 px-3 rounded-lg border text-xs font-mono-tabular font-medium cursor-pointer transition-colors ${
                        veoAspectRatio === '16:9'
                          ? 'bg-[#3B82F6] border-[#3B82F6] text-white'
                          : 'bg-[#0B0E14] border-[#242B3A] text-[#94A3B8] hover:text-white'
                      }`}
                    >
                      16:9 (Landscape)
                    </button>
                    <button
                      type="button"
                      onClick={() => setVeoAspectRatio('9:16')}
                      className={`py-2 px-3 rounded-lg border text-xs font-mono-tabular font-medium cursor-pointer transition-colors ${
                        veoAspectRatio === '9:16'
                          ? 'bg-[#3B82F6] border-[#3B82F6] text-white'
                          : 'bg-[#0B0E14] border-[#242B3A] text-[#94A3B8] hover:text-white'
                      }`}
                    >
                      9:16 (Portrait)
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-[#CBD5E1] mb-1.5">
                    Resolution
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setVeoResolution('720p')}
                      className={`py-2 px-3 rounded-lg border text-xs font-mono-tabular font-medium cursor-pointer transition-colors ${
                        veoResolution === '720p'
                          ? 'bg-[#1E293B] border-[#3B82F6] text-white'
                          : 'bg-[#0B0E14] border-[#242B3A] text-[#94A3B8] hover:text-white'
                      }`}
                    >
                      720p HD
                    </button>
                    <button
                      type="button"
                      onClick={() => setVeoResolution('1080p')}
                      className={`py-2 px-3 rounded-lg border text-xs font-mono-tabular font-medium cursor-pointer transition-colors ${
                        veoResolution === '1080p'
                          ? 'bg-[#1E293B] border-[#3B82F6] text-white'
                          : 'bg-[#0B0E14] border-[#242B3A] text-[#94A3B8] hover:text-white'
                      }`}
                    >
                      1080p Full HD
                    </button>
                  </div>
                </div>
              </div>

              {/* Reassuring Progress Status during Veo Generation */}
              {isGeneratingVeo && (
                <div className="border border-[#2B3548] bg-[#0B0E14] rounded-xl p-4 space-y-2">
                  <div className="flex items-center gap-2 text-xs text-[#60A5FA] font-medium">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>{VEO_REASSURING_MESSAGES[veoMessageIdx]}</span>
                  </div>
                  <div className="text-[11px] font-mono-tabular text-[#94A3B8]">
                    {veoStatusLog}
                  </div>
                </div>
              )}

              {/* Generated Veo 3 / Free Motion Synthesizer Video Player & Actions */}
              {(veoRenderResult || veoResultVideoUrl) && (
                <ExportResultPanel
                  blob={veoRenderResult?.blob}
                  objectUrl={veoRenderResult ? undefined : veoResultVideoUrl}
                  fileName={
                    veoRenderResult?.fileName ||
                    `${project.id}_veo3_${veoAspectRatio.replace(':', 'x')}.mp4`
                  }
                  mimeType={veoRenderResult?.mimeType || 'video/mp4'}
                  durationSec={veoRenderResult?.duration}
                  width={veoRenderResult?.width}
                  height={veoRenderResult?.height}
                  srtText={veoRenderResult?.srtText}
                  srtFileName={veoRenderResult?.srtFileName}
                  title={
                    veoStatusLog ||
                    'Saved Scene Video · ပြန်ကြည့်ရန်နှင့် ဒေါင်းလုဒ်လုပ်ရန် အသင့်ဖြစ်ပါပြီ'
                  }
                  extraActions={
                    <button
                      type="button"
                      onClick={() => {
                        const attachUrl =
                          veoResultVideoUrl ||
                          (veoRenderResult?.blob
                            ? URL.createObjectURL(veoRenderResult.blob)
                            : '');
                        if (attachUrl) {
                          onAttachGeneratedVeoVideo(attachUrl, veoPrompt);
                          onClose();
                        }
                      }}
                      className="px-3 py-1.5 bg-[#3B82F6] hover:bg-[#2563EB] text-white text-xs font-medium rounded-lg cursor-pointer"
                    >
                      Use as Studio Source Video
                    </button>
                  }
                />
              )}

              <div className="flex items-center justify-end gap-3 pt-2 border-t border-[#1E2430]">
                <button
                  onClick={handleGenerateVeoVideo}
                  disabled={isGeneratingVeo}
                  className="px-5 py-2.5 bg-[#3B82F6] hover:bg-[#2563EB] disabled:opacity-50 text-white text-xs font-semibold rounded-lg flex items-center gap-2 cursor-pointer"
                >
                  <Sparkles className="w-4 h-4" />
                  <span>
                    {isGeneratingVeo
                      ? 'Generating Veo 3 Video...'
                      : `Generate ${veoAspectRatio} Video with Veo 3`}
                  </span>
                </button>
              </div>
            </div>
          ) : (
            /* TAB 3: EXPORT HISTORY & FILE SIZE ANALYTICS */
            <ExportAnalyticsPanel
              project={project}
              history={projectHistory}
              onSwitchToExportTab={() => setActiveTab('export')}
            />
          )}
        </div>
      </div>
    </div>
  );
};
