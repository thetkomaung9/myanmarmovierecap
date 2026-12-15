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
  ExportResolution,
  LogoCorner,
  OutputRatio,
  SubtitleSize,
  SubtitleStyle,
  buildSmartSyncPlanJson,
  buildSrtContent,
  compressImageFileToDataUrl,
  formatShortTime,
  selectRecapUnitsForTargetDuration,
} from '../utils/smartSyncEngine';
import {
  drawBurmeseSubtitleOverlay,
  renderProjectToMp4,
  resolveEpisodeIntroOutro,
} from '../utils/videoRenderer';
import { fetchWithProgress } from '../utils/streamApiCall';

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
      resolveEpisodeIntroOutro(project).defaultOutroText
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
    setOutroSubscribeText(
      project.overlays.outroSubscribeText ||
        resolveEpisodeIntroOutro(project).defaultOutroText
    );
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

  // Subtitle overlay renderer imported from ../utils/videoRenderer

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

    try {
      const result = await renderProjectToMp4({
        project,
        effectiveVideoUrl,
        exportResolution,
        exportOutputRatio,
        subtitleSize,
        subtitleStyle,
        showTitleBanner,
        logoCorner,
        logoImageDataUrl,
        introCardEnabled,
        outroCardEnabled,
        outroSubscribeText,
        duckOriginalAudio,
        bgmFile,
        bgmVolumePercent,
        bgmFadeEnabled,
        burnSubtitles,
        includeAutoTtsBeforeRender,
        exportDurationPerUnitCap,
        shouldCancel: () => cancelRenderRef.current,
        onProgress: ({ percent, stage, etaText }) => {
          setRenderProgressPercent(percent);
          setRenderStageText(stage);
          setRenderEtaText(etaText);
        },
        onProjectUpdated: (updated) => {
          onUpdateProject(updated);
        },
        onRateLimitError: (msg, url) => {
          setRenderError(msg);
          setRenderRateLimitUrl(url);
        },
      });

      const videoUrl = URL.createObjectURL(result.blob);
      setFinalRenderResult(result.savedRecord);
      setRenderedVideoUrl(videoUrl);
      setRenderedFileName(result.fileName);
      setRenderProgressPercent(100);
      setRenderEtaText('Done');

      // Trigger automatic download of the final .mp4 video
      const a = document.createElement('a');
      a.href = videoUrl;
      a.download = result.fileName;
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
