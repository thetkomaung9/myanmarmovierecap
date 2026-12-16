import React, { useEffect, useRef, useState } from 'react';
import {
  X,
  Download,
  Film,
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

      if (result.updatedProject.series) {
        onUpdateProject({
          ...result.updatedProject,
          series: {
            ...result.updatedProject.series,
            parts: result.updatedProject.series.parts.map((pt) =>
              pt.projectId === result.updatedProject.id
                ? { ...pt, status: 'rendered' as const }
                : pt
            ),
          },
        });
      }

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

  const renderStepNum =
    renderProgressPercent >= 80 ? 3 : renderProgressPercent >= 25 ? 2 : 1;
  const previewThumbUrl =
    project.units.find((u) => Boolean(u.imageUrl))?.imageUrl ||
    project.thumbnailUrl ||
    null;

  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-2.5 sm:p-4 text-[13px]">
      <div className="w-full max-w-3xl border border-[#2C2F34] bg-[#17181B] rounded-[8px] overflow-hidden shadow-[0_12px_32px_rgba(0,0,0,0.55)] flex flex-col max-h-[94vh]">
        {/* Top Modal Header & Segmented Tab Switcher */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 sm:px-5 py-3 border-b border-[#2C2F34] bg-[#1F2125]">
          <div className="flex items-center gap-3 min-w-0">
            <span className="text-xs font-semibold text-[#E8E9EB] shrink-0">
              Render queue
            </span>

            <div
              role="tablist"
              aria-label="Export modal mode"
              className="inline-flex items-center bg-[#0F1012] border border-[#2C2F34] rounded-[6px] p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'export'}
                onClick={() => setActiveTab('export')}
                className={`px-2.5 py-1 rounded-[4px] text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
                  activeTab === 'export'
                    ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                    : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                }`}
              >
                <Download className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
                <span>MP4 export</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'veo'}
                onClick={() => setActiveTab('veo')}
                className={`px-2.5 py-1 rounded-[4px] text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
                  activeTab === 'veo'
                    ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                    : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                }`}
              >
                <Video className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
                <span>Veo clip</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'analytics'}
                onClick={() => setActiveTab('analytics')}
                className={`px-2.5 py-1 rounded-[4px] text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
                  activeTab === 'analytics'
                    ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                    : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                }`}
              >
                <BarChart3 className="w-3.5 h-3.5 shrink-0" strokeWidth={1.75} />
                <span>History ({projectHistory.length})</span>
              </button>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="text-[#9A9EA6] hover:text-[#E8E9EB] cursor-pointer p-1"
          >
            <X className="w-4 h-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-4 sm:p-5 space-y-4 overflow-y-auto flex-1">
          {activeTab === 'export' ? (
            /* TAB 1: RENDER QUEUE & FINAL MP4 EXPORT */
            <div className="space-y-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="text-[15px] font-semibold text-[#E8E9EB] font-myanmar truncate">
                    {project.englishTitle}
                    {project.myanmarTitle &&
                    project.myanmarTitle !== project.englishTitle ? (
                      <span className="text-xs font-normal text-[#6B7079] ml-2">
                        {project.myanmarTitle}
                      </span>
                    ) : null}
                  </h2>
                  <p className="text-xs text-[#9A9EA6]">
                    {project.units.length} sync units · H.264 MP4 + Burmese voice + subtitles
                  </p>
                </div>
              </div>

              {/* Preview Monitor (shown when final player isn't mounted yet) OR Finished ExportResultPanel */}
              {finalRenderResult || renderedVideoUrl ? (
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
                    'Saved render ready'
                  }
                />
              ) : (
                <div className="studio-panel overflow-hidden">
                  <div className="bg-black aspect-video max-h-56 w-full flex items-center justify-center overflow-hidden border-b border-[#2C2F34]">
                    {effectiveVideoUrl ? (
                      <video
                        src={effectiveVideoUrl}
                        muted
                        playsInline
                        preload="metadata"
                        className="w-full h-full object-contain"
                      />
                    ) : previewThumbUrl ? (
                      <img
                        src={previewThumbUrl}
                        alt={project.englishTitle}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-contain opacity-90"
                      />
                    ) : (
                      <div className="flex flex-col items-center gap-1.5 text-[#6B7079]">
                        <Film className="w-6 h-6" strokeWidth={1.75} />
                        <span className="text-xs">Preview monitor</span>
                      </div>
                    )}
                  </div>
                  <div className="px-3.5 py-2 bg-[#0F1012] flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono-tabular text-[#9A9EA6]">
                    <span>
                      00:00 / {formatShortTime(estimatedTotalDurationSec)}
                    </span>
                    <span className="text-[#6B7079]">
                      {exportResolution} · {exportOutputRatio} · ~{estimatedFileSizeMb} MB est.
                    </span>
                  </div>
                </div>
              )}

              {/* Thin Amber Render Progress Bar */}
              {isRenderingFinalVideo && (
                <div className="studio-panel p-3 space-y-2 bg-[#0F1012]">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="text-[#E8E9EB] font-medium flex items-center gap-2 min-w-0 truncate">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#E8833A] shrink-0" />
                      <span className="truncate">
                        Step {renderStepNum}/3 · {renderStageText || 'Rendering...'}
                      </span>
                    </span>
                    <div className="flex items-center gap-2.5 font-mono-tabular shrink-0 text-[11px]">
                      {renderEtaText && (
                        <span className="text-[#6B7079]">{renderEtaText}</span>
                      )}
                      <span className="text-[#E8833A] font-semibold">
                        {renderProgressPercent}%
                      </span>
                    </div>
                  </div>
                  <div className="w-full h-1 bg-[#26292D] rounded-full overflow-hidden">
                    <div
                      style={{ width: `${renderProgressPercent}%` }}
                      className="h-full bg-[#E8833A] transition-all duration-200"
                    />
                  </div>
                </div>
              )}

              {/* YouTube Source Missing Local Video Warning OR Attached Confirmation */}
              {isYoutubeMissingMp4 ? (
                <div className="p-3.5 rounded-[8px] bg-[#17181B] border border-[#2C2F34] border-l-[3px] border-l-[#D9A23A] space-y-2.5">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle className="w-4 h-4 text-[#D9A23A] shrink-0 mt-0.5" strokeWidth={1.75} />
                      <div className="space-y-0.5">
                        <div className="text-xs font-semibold text-[#E8E9EB]">
                          Source video file needed to render
                        </div>
                        <p className="text-[11px] text-[#9A9EA6] font-myanmar">
                          Attach the local MP4/MOV/WEBM file or retry server download without re-running analysis.
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {project.sourceYoutubeUrl && (
                        <button
                          type="button"
                          onClick={handleRetryServerDownload}
                          disabled={isRetryingServerDownload}
                          className="studio-btn-secondary px-2.5 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-50"
                        >
                          {isRetryingServerDownload ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          <span>
                            {isRetryingServerDownload
                              ? `Downloading (${retryDownloadPercent}%)...`
                              : 'Retry'}
                          </span>
                        </button>
                      )}

                      <label className="studio-btn-primary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap">
                        <Upload className="w-3.5 h-3.5" />
                        <span>Upload MP4</span>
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
                    <div className="text-[11px] font-mono-tabular text-[#9A9EA6] bg-[#0F1012] border border-[#2C2F34] rounded-[6px] px-2.5 py-1.5">
                      {retryDownloadStage} ({retryDownloadPercent}%)
                    </div>
                  )}

                  {project.sourceDownloadError && (
                    <div className="p-2.5 rounded-[6px] bg-[#0F1012] border border-[#2C2F34] border-l-[3px] border-l-[#E5534B] text-xs space-y-1">
                      <div className="font-medium text-[#E8E9EB]">
                        Server download failed: {project.sourceDownloadError}
                      </div>
                      {project.sourceDownloadErrorMm && (
                        <div className="text-[11px] text-[#9A9EA6] font-myanmar">
                          {project.sourceDownloadErrorMm}
                        </div>
                      )}
                      {project.sourceDownloadErrorDetail && (
                        <details>
                          <summary className="text-[11px] text-[#6B7079] cursor-pointer">
                            Details
                          </summary>
                          <div className="mt-1 text-[11px] font-mono-tabular text-[#9A9EA6] break-words">
                            {project.sourceDownloadErrorDetail}
                          </div>
                        </details>
                      )}
                    </div>
                  )}
                </div>
              ) : effectiveVideoUrl ? (
                <div className="px-3.5 py-2 rounded-[6px] bg-[#0F1012] border border-[#2C2F34] border-l-[3px] border-l-[#3FB37F] flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2 text-[#E8E9EB]">
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#3FB37F] shrink-0" strokeWidth={1.75} />
                    <span>
                      Source footage attached
                      {localAttachedName ? `: ${localAttachedName}` : ''}
                    </span>
                  </div>
                  <label className="text-[11px] text-[#9A9EA6] hover:text-[#E8E9EB] underline cursor-pointer">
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
                <div className="p-3 rounded-[6px] bg-[#17181B] border border-[#2C2F34] border-l-[3px] border-l-[#E5534B] flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-start gap-2 min-w-0 flex-1">
                    <AlertTriangle className="w-4 h-4 text-[#E5534B] shrink-0 mt-0.5" />
                    <div className="space-y-0.5 min-w-0">
                      <div className="font-medium text-[#E8E9EB]">Render error</div>
                      <div className="text-[#9A9EA6] break-words">{renderError}</div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {renderRateLimitUrl && (
                      <a
                        href={renderRateLimitUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="studio-btn-secondary px-2.5 py-1 text-[11px]"
                      >
                        Quota info
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={handleRenderAndExportFinalVideo}
                      disabled={isRenderingFinalVideo || isYoutubeMissingMp4}
                      className="studio-btn-secondary px-2.5 py-1 text-[11px] cursor-pointer"
                    >
                      Retry
                    </button>
                  </div>
                </div>
              )}

              {/* Export Quality, Format, Subtitle, Branding & Audio Controls */}
              <div className="space-y-3.5 border border-[#2C2F34] bg-[#0F1012] rounded-[8px] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[#2C2F34]">
                  <span className="text-xs font-semibold text-[#E8E9EB]">
                    Output settings
                  </span>
                  <span className="text-[11px] font-mono-tabular text-[#6B7079]">
                    H.264 + AAC · 30fps
                  </span>
                </div>

                {/* Row 1: Quality (Segmented) + Aspect Ratio (Segmented) + Timing Mode */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[11px] text-[#9A9EA6] mb-1">
                      Quality
                    </label>
                    <div className="grid grid-cols-2 bg-[#17181B] border border-[#2C2F34] rounded-[6px] p-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          setExportResolution('1080p');
                          persistBrandingOverlayChanges({ exportResolution: '1080p' });
                        }}
                        className={`py-1 px-2 rounded-[4px] text-xs font-mono-tabular cursor-pointer transition-colors ${
                          exportResolution === '1080p'
                            ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                            : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                        }`}
                      >
                        1080p
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setExportResolution('720p');
                          persistBrandingOverlayChanges({ exportResolution: '720p' });
                        }}
                        className={`py-1 px-2 rounded-[4px] text-xs font-mono-tabular cursor-pointer transition-colors ${
                          exportResolution === '720p'
                            ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                            : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                        }`}
                      >
                        720p
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] text-[#9A9EA6] mb-1">
                      Format
                    </label>
                    <div className="grid grid-cols-2 bg-[#17181B] border border-[#2C2F34] rounded-[6px] p-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          setExportOutputRatio('16:9');
                          persistBrandingOverlayChanges({ outputRatio: '16:9' });
                        }}
                        className={`py-1 px-2 rounded-[4px] text-xs font-mono-tabular cursor-pointer transition-colors ${
                          exportOutputRatio === '16:9'
                            ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                            : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                        }`}
                      >
                        16:9
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setExportOutputRatio('9:16');
                          persistBrandingOverlayChanges({ outputRatio: '9:16' });
                        }}
                        className={`py-1 px-2 rounded-[4px] text-xs font-mono-tabular cursor-pointer transition-colors ${
                          exportOutputRatio === '9:16'
                            ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                            : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                        }`}
                      >
                        9:16
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] text-[#9A9EA6] mb-1">
                      Timing mode
                    </label>
                    <select
                      value={exportDurationPerUnitCap}
                      onChange={(e) =>
                        setExportDurationPerUnitCap(
                          e.target.value as 'full' | 'fast_preview'
                        )
                      }
                      className="studio-select text-xs"
                    >
                      <option value="full">
                        Full Smart Sync ({project.jobMode === 'recap' && project.targetRecapMinutes ? `~${project.targetRecapMinutes}m` : 'Full TTS'})
                      </option>
                      <option value="fast_preview">
                        Fast preview (~2s/scene)
                      </option>
                    </select>
                  </div>
                </div>

                {/* Row 2: Burned-in Myanmar Subtitles & Style */}
                <div className="pt-3 border-t border-[#2C2F34] grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={burnSubtitles}
                      onChange={(e) => setBurnSubtitles(e.target.checked)}
                      className="mt-0.5 accent-[#E8833A]"
                    />
                    <span className="text-xs text-[#9A9EA6]">
                      Burn-in Myanmar subtitles
                    </span>
                  </label>

                  <div>
                    <label className="block text-[11px] text-[#9A9EA6] mb-1">
                      Subtitle size
                    </label>
                    <div className="grid grid-cols-3 bg-[#17181B] border border-[#2C2F34] rounded-[6px] p-0.5">
                      {(['S', 'M', 'L'] as SubtitleSize[]).map((sz) => (
                        <button
                          key={sz}
                          type="button"
                          disabled={!burnSubtitles}
                          onClick={() => {
                            setSubtitleSize(sz);
                            persistBrandingOverlayChanges({ subtitleSize: sz });
                          }}
                          className={`py-1 rounded-[4px] text-xs font-mono-tabular cursor-pointer disabled:opacity-40 ${
                            subtitleSize === sz
                              ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                              : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                          }`}
                        >
                          {sz}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] text-[#9A9EA6] mb-1">
                      Subtitle style
                    </label>
                    <div className="grid grid-cols-2 bg-[#17181B] border border-[#2C2F34] rounded-[6px] p-0.5">
                      <button
                        type="button"
                        disabled={!burnSubtitles}
                        onClick={() => {
                          setSubtitleStyle('outline');
                          persistBrandingOverlayChanges({ subtitleStyle: 'outline' });
                        }}
                        className={`py-1 px-2 rounded-[4px] text-xs cursor-pointer disabled:opacity-40 ${
                          subtitleStyle === 'outline'
                            ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                            : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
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
                        className={`py-1 px-2 rounded-[4px] text-xs cursor-pointer disabled:opacity-40 ${
                          subtitleStyle === 'box'
                            ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                            : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                        }`}
                      >
                        Box
                      </button>
                    </div>
                  </div>
                </div>

                {/* Row 3: Channel Branding */}
                <div className="pt-3 border-t border-[#2C2F34] space-y-2.5">
                  <div className="text-[11px] font-medium text-[#9A9EA6]">
                    Branding overlays
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-center">
                    <label className="flex items-center gap-2 text-xs text-[#9A9EA6] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={showTitleBanner}
                        onChange={(e) => setShowTitleBanner(e.target.checked)}
                        className="accent-[#E8833A]"
                      />
                      <span>Top title banner</span>
                    </label>

                    <label className="flex items-center gap-2 text-xs text-[#9A9EA6] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={introCardEnabled}
                        onChange={(e) => {
                          setIntroCardEnabled(e.target.checked);
                          persistBrandingOverlayChanges({
                            introCardEnabled: e.target.checked,
                          });
                        }}
                        className="accent-[#E8833A]"
                      />
                      <span>3s intro card</span>
                    </label>

                    <label className="flex items-center gap-2 text-xs text-[#9A9EA6] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={outroCardEnabled}
                        onChange={(e) => {
                          setOutroCardEnabled(e.target.checked);
                          persistBrandingOverlayChanges({
                            outroCardEnabled: e.target.checked,
                          });
                        }}
                        className="accent-[#E8833A]"
                      />
                      <span>2s outro card</span>
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5">
                    <label className="studio-btn-secondary px-2.5 py-1 text-xs flex items-center gap-1.5 cursor-pointer">
                      <ImageIcon className="w-3.5 h-3.5 text-[#9A9EA6]" />
                      <span>
                        {logoImageDataUrl ? 'Change PNG logo' : 'Upload PNG logo'}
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
                        className="studio-btn-secondary px-2 py-1 text-[11px] text-[#E5534B] cursor-pointer"
                      >
                        Remove logo
                      </button>
                    )}

                    <select
                      value={logoCorner}
                      onChange={(e) => {
                        const c = e.target.value as LogoCorner;
                        setLogoCorner(c);
                        persistBrandingOverlayChanges({ logoCorner: c });
                      }}
                      className="studio-select w-auto text-xs"
                    >
                      <option value="top-right">Logo: Top right</option>
                      <option value="top-left">Logo: Top left</option>
                      <option value="bottom-right">Logo: Bottom right</option>
                      <option value="bottom-left">Logo: Bottom left</option>
                    </select>
                  </div>

                  {outroCardEnabled && (
                    <div>
                      <label className="block text-[11px] text-[#9A9EA6] mb-1">
                        Outro card text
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
                        className="studio-input font-myanmar"
                      />
                    </div>
                  )}
                </div>

                {/* Row 4: Audio Mixing */}
                <div className="pt-3 border-t border-[#2C2F34] space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex items-center gap-2 text-xs text-[#9A9EA6] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={includeAutoTtsBeforeRender}
                        onChange={(e) =>
                          setIncludeAutoTtsBeforeRender(e.target.checked)
                        }
                        className="accent-[#E8833A]"
                      />
                      <span title="Synthesizes missing voice clips and normalizes to -14 LUFS">
                        Auto-TTS &amp; normalize (-14 LUFS)
                      </span>
                    </label>

                    <label className="flex items-center gap-2 text-xs text-[#9A9EA6] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={duckOriginalAudio}
                        onChange={(e) => {
                          setDuckOriginalAudio(e.target.checked);
                          persistBrandingOverlayChanges({
                            duckOriginalAudio: e.target.checked,
                          });
                        }}
                        className="accent-[#E8833A]"
                      />
                      <span>Duck source audio (10%)</span>
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <label className="studio-btn-secondary px-2.5 py-1 text-xs flex items-center gap-1.5 cursor-pointer">
                      <Music className="w-3.5 h-3.5 text-[#9A9EA6]" />
                      <span>{bgmFile ? bgmFile.name : 'Upload background music'}</span>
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
                          <span className="text-[#9A9EA6]">Volume:</span>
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
                            className="w-24 accent-[#E8833A]"
                          />
                          <span className="font-mono-tabular text-[#E8E9EB] w-8">
                            {bgmVolumePercent}%
                          </span>
                        </div>

                        <label className="flex items-center gap-1.5 text-xs text-[#9A9EA6] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={bgmFadeEnabled}
                            onChange={(e) => {
                              setBgmFadeEnabled(e.target.checked);
                              persistBrandingOverlayChanges({
                                bgmFadeEnabled: e.target.checked,
                              });
                            }}
                            className="accent-[#E8833A]"
                          />
                          <span>Fade in/out</span>
                        </label>

                        <button
                          type="button"
                          onClick={() => setBgmFile(null)}
                          className="text-[11px] text-[#E5534B] hover:underline cursor-pointer"
                        >
                          Clear
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Recent Export History Quick Strip */}
              {projectHistory.length > 0 && (
                <div className="border border-[#2C2F34] bg-[#0F1012] rounded-[6px] px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2 text-[#9A9EA6] font-mono-tabular min-w-0">
                    <Clock className="w-3.5 h-3.5 text-[#6B7079] shrink-0" />
                    <span className="text-[#E8E9EB] truncate max-w-[210px]">
                      {projectHistory[0].fileName}
                    </span>
                    <span className="text-[#6B7079]">
                      ({formatBytesReadable(projectHistory[0].fileSizeBytes)})
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('analytics')}
                    className="text-[#E8833A] hover:underline font-medium flex items-center gap-1 cursor-pointer shrink-0"
                  >
                    <span>History ({projectHistory.length})</span>
                  </button>
                </div>
              )}

              {/* Footer Action Buttons */}
              <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#2C2F34]">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleDownloadJobBundleFiles}
                    className="studio-btn-secondary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileText className="w-3.5 h-3.5 text-[#9A9EA6]" strokeWidth={1.75} />
                    <span>Download JSON + SRT</span>
                  </button>

                  {project.units.some((u) => Boolean(u.imageUrl)) && (
                    <button
                      type="button"
                      onClick={handleDownloadSceneImagesZip}
                      className="studio-btn-secondary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer"
                    >
                      <ImageIcon className="w-3.5 h-3.5 text-[#9A9EA6]" strokeWidth={1.75} />
                      <span>Images ZIP</span>
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  {isRenderingFinalVideo && (
                    <button
                      type="button"
                      onClick={() => {
                        cancelRenderRef.current = true;
                      }}
                      className="studio-btn-secondary px-3 py-1.5 text-xs text-[#E5534B] cursor-pointer"
                    >
                      Stop render
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={handleRenderAndExportFinalVideo}
                    disabled={isRenderingFinalVideo || isYoutubeMissingMp4}
                    className="studio-btn-primary px-4 py-2 text-xs flex items-center gap-2 cursor-pointer disabled:opacity-45"
                  >
                    <Download className="w-3.5 h-3.5" strokeWidth={1.75} />
                    <span>
                      {isRenderingFinalVideo
                        ? `Rendering (${renderProgressPercent}%)...`
                        : 'Render & download MP4'}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          ) : activeTab === 'veo' ? (
            /* TAB 2: VEO 3 VIDEO CLIP GENERATION */
            <div className="space-y-4">
              <div className="space-y-0.5">
                <h2 className="text-[15px] font-semibold text-[#E8E9EB]">
                  Generate scene clip (Veo 3)
                </h2>
                <p
                  title="Model: veo-3.1-fast-generate-preview"
                  className="text-xs text-[#9A9EA6]"
                >
                  Generate custom video footage from a scene prompt or use the free motion synthesizer.
                </p>
              </div>

              {veoError && (
                <div className="p-3 rounded-[6px] bg-[#17181B] border border-[#2C2F34] border-l-[3px] border-l-[#E5534B] flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-start gap-2 min-w-0 flex-1">
                    <AlertTriangle className="w-4 h-4 text-[#E5534B] shrink-0 mt-0.5" />
                    <div className="text-[#9A9EA6] break-words">{veoError}</div>
                  </div>
                  <button
                    type="button"
                    onClick={handleGenerateVeoVideo}
                    disabled={isGeneratingVeo}
                    className="studio-btn-secondary px-2.5 py-1 text-[11px] cursor-pointer"
                  >
                    Retry
                  </button>
                </div>
              )}

              {/* Segment Quick-Fill */}
              <div className="space-y-1.5">
                <span className="text-[11px] text-[#9A9EA6]">
                  Quick-fill from scene segments
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {project.units.slice(0, 5).map((u) => (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() =>
                        setVeoPrompt(`Cinematic movie scene: ${u.source_text}`)
                      }
                      className="studio-btn-secondary px-2 py-1 text-[11px] font-mono-tabular cursor-pointer"
                    >
                      Unit {String(u.id).padStart(2, '0')}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="block text-[11px] text-[#9A9EA6]">
                  Scene prompt
                </label>
                <textarea
                  rows={3}
                  value={veoPrompt}
                  onChange={(e) => setVeoPrompt(e.target.value)}
                  placeholder="Describe the scene, camera movement, lighting, and atmosphere..."
                  className="studio-input"
                />
              </div>

              {/* Aspect Ratio & Resolution Segmented Controls */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] text-[#9A9EA6] mb-1">
                    Format
                  </label>
                  <div className="grid grid-cols-2 bg-[#0F1012] border border-[#2C2F34] rounded-[6px] p-0.5">
                    {(['16:9', '9:16'] as const).map((r) => (
                      <button
                        key={r}
                        type="button"
                        onClick={() => setVeoAspectRatio(r)}
                        className={`py-1.5 px-2 rounded-[4px] text-xs font-mono-tabular cursor-pointer transition-colors ${
                          veoAspectRatio === r
                            ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                            : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                        }`}
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] text-[#9A9EA6] mb-1">
                    Quality
                  </label>
                  <div className="grid grid-cols-2 bg-[#0F1012] border border-[#2C2F34] rounded-[6px] p-0.5">
                    {(['720p', '1080p'] as const).map((res) => (
                      <button
                        key={res}
                        type="button"
                        onClick={() => setVeoResolution(res)}
                        className={`py-1.5 px-2 rounded-[4px] text-xs font-mono-tabular cursor-pointer transition-colors ${
                          veoResolution === res
                            ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                            : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                        }`}
                      >
                        {res}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {isGeneratingVeo && (
                <div className="studio-panel bg-[#0F1012] p-3 space-y-1.5">
                  <div className="flex items-center gap-2 text-xs text-[#E8E9EB] font-medium">
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#E8833A]" />
                    <span>{VEO_REASSURING_MESSAGES[veoMessageIdx]}</span>
                  </div>
                  <div className="text-[11px] font-mono-tabular text-[#9A9EA6]">
                    {veoStatusLog}
                  </div>
                </div>
              )}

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
                  title={veoStatusLog || 'Saved scene clip ready'}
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
                      className="studio-btn-secondary px-3 py-1.5 text-xs cursor-pointer"
                    >
                      Use in studio
                    </button>
                  }
                />
              )}

              <div className="flex items-center justify-end pt-2 border-t border-[#2C2F34]">
                <button
                  type="button"
                  onClick={handleGenerateVeoVideo}
                  disabled={isGeneratingVeo}
                  className="studio-btn-primary px-4 py-2 text-xs flex items-center gap-2 cursor-pointer disabled:opacity-45"
                >
                  <Film className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>
                    {isGeneratingVeo
                      ? 'Generating clip...'
                      : `Generate ${veoAspectRatio} clip`}
                  </span>
                </button>
              </div>
            </div>
          ) : (
            /* TAB 3: EXPORT HISTORY & SAVED RENDERS */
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
