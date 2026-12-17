import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  RefreshCw,
  Volume2,
  Download,
  Plus,
  Trash2,
  Film,
  Square,
  CheckCircle2,
  AlertTriangle,
  FlipHorizontal,
  Layers,
  Upload,
  Video,
  Mic,
  ChevronLeft,
  ChevronRight,
  Loader2,
  X,
} from 'lucide-react';
import {
  MovieRecapProject,
  MovieSeriesMeta,
  MovieSeriesPart,
  MovieSeriesPartStatus,
} from '../data/recapCatalog';
import { VideoExportAndVeoModal } from './VideoExportAndVeoModal';
import { ExportResultPanel } from './ExportResultPanel';
import {
  getActiveSeriesPart,
  updateSeriesPartStatus,
} from '../utils/movieSeriesHelpers';
import { generateSeriesPartProject } from '../utils/seriesPartPipeline';
import { renderProjectToMp4 } from '../utils/videoRenderer';
import {
  RENDERS_UPDATED_EVENT,
  SavedRenderRecord,
  deleteRender,
  listRenders,
} from '../utils/renderStore';
import {
  AtomicSyncUnit,
  BlurBox,
  EdgeVoiceId,
  FrameFillMode,
  OutputRatio,
  ProductionOverlays,
  buildSmartSyncPlanJson,
  buildSrtContent,
  formatShortTime,
  formatTimestampMs,
  getOutputCanvasSize,
  getProjectSyncWindow,
  mergeSegmentsForRecapWindowFit,
  mmNumber,
  recalculateSmartSyncUnits,
  volumePercentToDb,
} from '../utils/smartSyncEngine';
import { synthesizeUnitTtsWithFitCheck } from '../utils/ttsAutoFit';
import {
  extractApiErrorPayload,
  extractRateLimitUrl,
  fetchWithProgress,
} from '../utils/streamApiCall';

interface ProductionStudioViewProps {
  project: MovieRecapProject;
  projects: MovieRecapProject[];
  initialSegmentId?: number;
  attachedVideoUrl?: string | null;
  autoOpenRenderProjectId?: string | null;
  onClearAutoOpenRender?: () => void;
  onAttachLocalVideoFile?: (projectId: string, file: File) => void;
  onSelectProject: (projectId: string) => void;
  onUpdateProject: (updated: MovieRecapProject) => void;
  onUpdateProjectsBatch?: (projects: MovieRecapProject[]) => void;
  onOpenNewJobModal: () => void;
  onOpenLiveVoiceModal: () => void;
}

export const ProductionStudioView: React.FC<ProductionStudioViewProps> = ({
  project,
  projects,
  initialSegmentId,
  attachedVideoUrl = null,
  autoOpenRenderProjectId = null,
  onClearAutoOpenRender,
  onAttachLocalVideoFile,
  onSelectProject,
  onUpdateProject,
  onUpdateProjectsBatch,
  onOpenNewJobModal,
  onOpenLiveVoiceModal,
}) => {
  const [activeSegmentIdx, setActiveSegmentIdx] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [drawBlurMode, setDrawBlurMode] = useState<boolean>(false);
  const [selectedBlurId, setSelectedBlurId] = useState<string | null>(null);
  const [activeBottomTab, setActiveBottomTab] = useState<'segments' | 'logs'>('segments');
  const [isPipelineRunning, setIsPipelineRunning] = useState<boolean>(false);
  const [isMakingFiveMinMp4, setIsMakingFiveMinMp4] = useState<boolean>(false);
  const [pipelineStepLabel, setPipelineStepLabel] = useState<string>('Ready');
  const [pipelineError, setPipelineError] = useState<{
    message: string;
    messageMm?: string;
    rateLimitUrl?: string;
  } | null>(null);
  const [isSynthesizingSegmentId, setIsSynthesizingSegmentId] = useState<number | null>(null);
  const [customVideoObjectUrl, setCustomVideoObjectUrl] = useState<string | null>(
    attachedVideoUrl || project.sourceVideoUrl || null
  );
  const [videoModalState, setVideoModalState] = useState<{
    isOpen: boolean;
    mode: 'export' | 'veo';
    autoStart?: boolean;
  }>({ isOpen: false, mode: 'export', autoStart: false });
  const [logs, setLogs] = useState<string[]>([
    `[SYSTEM] Loaded "${project.englishTitle}" (${project.units.length} lines)`,
    `[SYNC] Profile: smart sync · Midpoint boundary`,
    `[VOICE] Voice: ${project.voicePersona} · Rate: ${project.edgeRatePercent >= 0 ? '+' : ''}${project.edgeRatePercent}%`,
  ]);

  const stopRequestedRef = useRef<boolean>(false);
  const previewContainerRef = useRef<HTMLDivElement | null>(null);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const latestProjectsRef = useRef<MovieRecapProject[]>(projects);

  const [isBatchGeneratingParts, setIsBatchGeneratingParts] = useState<boolean>(false);
  const [isBatchRenderingParts, setIsBatchRenderingParts] = useState<boolean>(false);
  const [batchPartStatusText, setBatchPartStatusText] = useState<string>('');
  const [seriesPartRenders, setSeriesPartRenders] = useState<
    Record<string, SavedRenderRecord>
  >({});
  const [previewRenderRecord, setPreviewRenderRecord] =
    useState<SavedRenderRecord | null>(null);
  const [regenerateConfirmState, setRegenerateConfirmState] = useState<{
    part: MovieSeriesPart;
    includeFollowing: boolean;
  } | null>(null);
  const partAbortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    latestProjectsRef.current = projects;
  }, [projects]);

  // Dragging state for interactive canvas overlays (Title, Logo, Extra Text, or Drawing Blur Box)
  const [dragState, setDragState] = useState<{
    kind: 'title' | 'logo' | 'extraText' | 'drawBlur' | 'moveBlur';
    blurId?: string;
    startX: number;
    startY: number;
    origPos: [number, number];
  } | null>(null);

  const [tempBlurRect, setTempBlurRect] = useState<{
    x: number;
    y: number;
    w: number;
    h: number;
  } | null>(null);

  useEffect(() => {
    setCustomVideoObjectUrl(attachedVideoUrl || project.sourceVideoUrl || null);
    if (attachedVideoUrl || project.sourceVideoUrl) {
      appendLog(`Source video attached and ready for preview and render`);
    }
  }, [project.id, attachedVideoUrl, project.sourceVideoUrl]);

  useEffect(() => {
    if (autoOpenRenderProjectId && autoOpenRenderProjectId === project.id) {
      setVideoModalState({ isOpen: true, mode: 'export', autoStart: true });
      onClearAutoOpenRender?.();
    }
  }, [autoOpenRenderProjectId, project.id, onClearAutoOpenRender]);

  useEffect(() => {
    if (initialSegmentId) {
      const idx = project.units.findIndex((u) => u.id === initialSegmentId);
      if (idx !== -1) setActiveSegmentIdx(idx);
    } else {
      setActiveSegmentIdx(0);
    }
  }, [project.id, initialSegmentId, project.units]);

  // Keep latest IndexedDB renders synced for all parts of the current series
  useEffect(() => {
    const parts = project.series?.parts;
    if (!parts || parts.length <= 1) {
      setSeriesPartRenders({});
      setPreviewRenderRecord(null);
      return;
    }

    let cancelled = false;
    const refreshRenders = async () => {
      const nextMap: Record<string, SavedRenderRecord> = {};
      await Promise.all(
        parts.map(async (part) => {
          try {
            const list = await listRenders(part.projectId);
            const finalRec = list.find((r) => r.kind === 'final') || list[0];
            if (finalRec) nextMap[part.projectId] = finalRec;
          } catch {
            // Ignore IndexedDB error
          }
        })
      );
      if (!cancelled) {
        setSeriesPartRenders(nextMap);
      }
    };

    void refreshRenders();
    const handler = () => {
      void refreshRenders();
    };
    window.addEventListener(RENDERS_UPDATED_EVENT, handler);
    return () => {
      cancelled = true;
      window.removeEventListener(RENDERS_UPDATED_EVENT, handler);
    };
  }, [project.series]);

  // Playback simulation timer through segments
  useEffect(() => {
    if (!isPlaying) return;
    const currentUnit = project.units[activeSegmentIdx];
    const intervalMs = Math.max(1800, (currentUnit?.ttsDuration || 4.0) * 1000);
    const timer = window.setTimeout(() => {
      if (activeSegmentIdx < project.units.length - 1) {
        setActiveSegmentIdx((prev) => prev + 1);
      } else {
        setIsPlaying(false);
      }
    }, intervalMs);
    return () => window.clearTimeout(timer);
  }, [isPlaying, activeSegmentIdx, project.units]);

  const appendLog = (line: string) => {
    const ts = new Date().toLocaleTimeString('en-GB', { hour12: false });
    setLogs((prev) => [`[${ts}] ${line}`, ...prev.slice(0, 119)]);
  };

  const currentUnit: AtomicSyncUnit | undefined =
    project.units[activeSegmentIdx] || project.units[0];

  const totalVideoDuration =
    project.units.length > 0 ? project.units[project.units.length - 1].video_end : 0;

  const isRecapMode = project.jobMode !== 'translate';

  const updateOverlays = (partial: Partial<ProductionOverlays>) => {
    const nextOverlays: ProductionOverlays = {
      ...project.overlays,
      ...partial,
    };
    const recomputedUnits = recalculateSmartSyncUnits(project.units, {
      edgeRatePercent: project.edgeRatePercent,
      shortPauses: nextOverlays.shortPauses,
      maxVideoSpeed: project.maxVideoSpeed,
      maxVideoSlow: project.maxVideoSlow,
      recapMode: isRecapMode,
      ...getProjectSyncWindow(project),
    });
    onUpdateProject({
      ...project,
      overlays: nextOverlays,
      units: recomputedUnits,
    });
  };

  const updateVoiceOrSyncSettings = (changes: Partial<MovieRecapProject>) => {
    const merged = { ...project, ...changes };
    const recomputed = recalculateSmartSyncUnits(merged.units, {
      edgeRatePercent: merged.edgeRatePercent,
      shortPauses: merged.overlays.shortPauses,
      maxVideoSpeed: merged.maxVideoSpeed,
      maxVideoSlow: merged.maxVideoSlow,
      recapMode: merged.jobMode !== 'translate',
      ...getProjectSyncWindow(merged),
    });
    onUpdateProject({
      ...merged,
      units: recomputed,
    });
  };

  // Interactive Canvas Pointer Handlers for dragging Myanmar Title, Logo, Extra Text & Drawing Blur Boxes
  const getNormalizedCanvasCoords = (e: React.MouseEvent): [number, number] => {
    const rect = previewContainerRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return [0.5, 0.5];
    const nx = Math.max(0.04, Math.min(0.96, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0.04, Math.min(0.96, (e.clientY - rect.top) / rect.height));
    return [Number(nx.toFixed(3)), Number(ny.toFixed(3))];
  };

  const handleCanvasMouseDown = (e: React.MouseEvent) => {
    if (!drawBlurMode) return;
    const [nx, ny] = getNormalizedCanvasCoords(e);
    setDragState({
      kind: 'drawBlur',
      startX: nx,
      startY: ny,
      origPos: [nx, ny],
    });
    setTempBlurRect({ x: nx, y: ny, w: 0.02, h: 0.02 });
  };

  const handleCanvasMouseMove = (e: React.MouseEvent) => {
    if (!dragState) return;
    const [nx, ny] = getNormalizedCanvasCoords(e);

    if (dragState.kind === 'title') {
      updateOverlays({ titlePos: [nx, ny] });
    } else if (dragState.kind === 'logo') {
      updateOverlays({ logoPos: [nx, ny] });
    } else if (dragState.kind === 'extraText') {
      updateOverlays({ extraTextPos: [nx, ny] });
    } else if (dragState.kind === 'moveBlur' && dragState.blurId) {
      const nextBoxes = project.overlays.blurBoxes.map((b) =>
        b.id === dragState.blurId ? { ...b, x: nx, y: ny } : b
      );
      updateOverlays({ blurBoxes: nextBoxes });
    } else if (dragState.kind === 'drawBlur') {
      const minX = Math.min(dragState.startX, nx);
      const maxX = Math.max(dragState.startX, nx);
      const minY = Math.min(dragState.startY, ny);
      const maxY = Math.max(dragState.startY, ny);
      const w = Math.max(0.06, maxX - minX);
      const h = Math.max(0.05, maxY - minY);
      setTempBlurRect({
        x: Number((minX + w / 2).toFixed(3)),
        y: Number((minY + h / 2).toFixed(3)),
        w: Number(w.toFixed(3)),
        h: Number(h.toFixed(3)),
      });
    }
  };

  const handleCanvasMouseUp = () => {
    if (dragState?.kind === 'drawBlur' && tempBlurRect) {
      const newBox: BlurBox = {
        id: `blur-${Date.now()}`,
        x: tempBlurRect.x,
        y: tempBlurRect.y,
        w: tempBlurRect.w,
        h: tempBlurRect.h,
        label: `Blur Box #${project.overlays.blurBoxes.length + 1}`,
      };
      updateOverlays({
        blurBoxes: [...project.overlays.blurBoxes, newBox],
      });
      setSelectedBlurId(newBox.id);
      setDrawBlurMode(false);
      setTempBlurRect(null);
      appendLog(
        `Added watermark blur box (${Math.round(newBox.w * 100)}% × ${Math.round(newBox.h * 100)}%) at (${newBox.x}, ${newBox.y})`
      );
    }
    setDragState(null);
  };

  const handleDeleteSelectedBlur = () => {
    if (!selectedBlurId) return;
    const filtered = project.overlays.blurBoxes.filter((b) => b.id !== selectedBlurId);
    updateOverlays({ blurBoxes: filtered });
    appendLog(`Deleted watermark blur box ${selectedBlurId}`);
    setSelectedBlurId(null);
  };

  // Run Full Step-1 & Step-2 AI Pipeline (Story Context -> Burmese Narrator Translation -> Audit -> Smart Sync)
  const handleRunFullPipeline = async () => {
    if (isPipelineRunning) return;
    stopRequestedRef.current = false;
    setIsPipelineRunning(true);
    setPipelineError(null);
    setActiveBottomTab('logs');

    try {
      // STEP 1: Build Story Context Memory
      setPipelineStepLabel('Step 1/3 · Story memory');
      appendLog(`Step 1 — Building story memory for "${project.englishTitle}"...`);
      const ctxData = await fetchWithProgress<{ memory?: MovieRecapProject['storyContext'] }>(
        '/api/recap/story-context',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            movieTitle: project.englishTitle,
            units: project.units,
            existingMemory: project.storyContext,
          }),
        },
        (msg) => setPipelineStepLabel(msg)
      );

      const updatedMemory = ctxData.memory || project.storyContext;
      appendLog(
        `Story memory updated — ${updatedMemory.characters?.length || 0} characters, ${updatedMemory.plot_state?.length || 0} plot states`
      );

      if (stopRequestedRef.current) {
        appendLog('Stopped safely after story memory pass.');
        setPipelineStepLabel('Stopped');
        setIsPipelineRunning(false);
        return;
      }

      // STEP 2: Context-Aware Burmese Narration Translation
      setPipelineStepLabel('Step 2/3 · Burmese narration');
      appendLog(
        `Step 2 — Translating ${project.units.length} lines into natural spoken Burmese...`
      );
      const trData = await fetchWithProgress<{
        warnings?: string[];
        items?: Array<{ id: number; translation: string }>;
      }>(
        '/api/recap/translate-batch',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            current: project.units,
            storyContext: updatedMemory,
            previousContext: [],
            nextContext: [],
            mode: project.jobMode || 'recap',
            targetMinutes: project.targetRecapMinutes,
            edgeRatePercent: project.edgeRatePercent,
          }),
        },
        (msg) => setPipelineStepLabel(msg)
      );

      if (Array.isArray(trData.warnings)) {
        for (const w of trData.warnings) {
          appendLog(`Warning: ${w}`);
        }
      }

      const translatedMap = new Map<number, string>();
      for (const item of trData.items || []) {
        translatedMap.set(Number(item.id), item.translation);
      }

      const mergedUnits: AtomicSyncUnit[] = project.units.map((u) => ({
        ...u,
        translation: translatedMap.get(u.id) || u.translation,
        auditStatus: 'VERIFIED',
      }));

      // STEP 3: Recompute V2 Midpoint & 30fps Smart Sync Plan (merging narrow Recap windows to keep 0.95x-1.10x)
      setPipelineStepLabel('Step 3/3 · Computing timing');
      const syncWin = getProjectSyncWindow(project);
      const syncedUnits = isRecapMode
        ? mergeSegmentsForRecapWindowFit(mergedUnits, {
            edgeRatePercent: project.edgeRatePercent,
            shortPauses: project.overlays.shortPauses,
            maxVideoSpeed: project.maxVideoSpeed,
            maxVideoSlow: project.maxVideoSlow,
            ...syncWin,
          })
        : recalculateSmartSyncUnits(mergedUnits, {
            edgeRatePercent: project.edgeRatePercent,
            shortPauses: project.overlays.shortPauses,
            maxVideoSpeed: project.maxVideoSpeed,
            maxVideoSlow: project.maxVideoSlow,
            ...syncWin,
          });

      onUpdateProject({
        ...project,
        storyContext: updatedMemory,
        units: syncedUnits,
        syncStatus: 'Smart Sync Verified',
      });

      appendLog(
        `Sync plan ready — ${syncedUnits.length} lines aligned @ 30fps`
      );
      setPipelineStepLabel('Sync ready');
    } catch (err: unknown) {
      const payload = extractApiErrorPayload(err);
      const msg = err instanceof Error ? err.message : 'Pipeline execution error';
      const rateLimitUrl = extractRateLimitUrl(payload, msg);
      setPipelineError({
        message: typeof payload?.error === 'string' ? payload.error : msg,
        messageMm: typeof payload?.errorMm === 'string' ? payload.errorMm : undefined,
        rateLimitUrl,
      });
      appendLog(`Error: ${msg}`);
      setPipelineStepLabel('Error · check logs');
    } finally {
      setIsPipelineRunning(false);
    }
  };

  // Synthesize Burmese TTS voice with automatic real-WAV fit check, 2x Gemini shorten & up to +25% TTS rate boost
  const handleSynthesizeSegmentVoice = async (unit: AtomicSyncUnit) => {
    if (isSynthesizingSegmentId !== null) return;
    setIsSynthesizingSegmentId(unit.id);
    appendLog(
      `Generating Burmese voice for ID ${String(unit.id).padStart(5, '0')} (${project.voicePersona})...`
    );

    try {
      const fitRes = await synthesizeUnitTtsWithFitCheck({
        unit,
        voicePersona: project.voicePersona,
        shortPauses: project.overlays.shortPauses,
        edgeRatePercent: project.edgeRatePercent,
        storyContext: project.storyContext,
        onStatus: (msg) => appendLog(msg),
      });

      const updatedUnits = project.units.map((u) =>
        u.id === unit.id
          ? {
              ...u,
              translation: fitRes.translation,
              audioDataUrl: fitRes.audioDataUrl,
              rawTtsDuration: fitRes.rawTtsDuration,
              ttsDuration: fitRes.ttsDuration,
              ttsRatePercent: fitRes.ttsRatePercent,
              fitStatus: fitRes.fitStatus,
            }
          : u
      );

      const syncWin = getProjectSyncWindow(project);
      const resynced = isRecapMode
        ? mergeSegmentsForRecapWindowFit(updatedUnits, {
            edgeRatePercent: project.edgeRatePercent,
            shortPauses: project.overlays.shortPauses,
            maxVideoSpeed: project.maxVideoSpeed,
            maxVideoSlow: project.maxVideoSlow,
            ...syncWin,
          })
        : recalculateSmartSyncUnits(updatedUnits, {
            edgeRatePercent: project.edgeRatePercent,
            shortPauses: project.overlays.shortPauses,
            maxVideoSpeed: project.maxVideoSpeed,
            maxVideoSlow: project.maxVideoSlow,
            ...syncWin,
          });

      onUpdateProject({
        ...project,
        ttsEngine: fitRes.engine || project.ttsEngine || 'edge',
        units: resynced,
      });

      const targetSeg = resynced.find((u) => u.id === unit.id);
      const rateBadge =
        fitRes.ttsRatePercent > 0 ? ` · TTS +${fitRes.ttsRatePercent}%` : '';
      const shortenNote =
        fitRes.shortenAttempts > 0
          ? ` · Shortened x${fitRes.shortenAttempts}`
          : '';
      appendLog(
        `Sync ${fitRes.fitStatus} ID ${String(unit.id).padStart(5, '0')} — Audio=${fitRes.ttsDuration}s${rateBadge}${shortenNote} | Speed=${targetSeg?.speedFactor}x | Frames=${targetSeg?.frameCount30fps}f`
      );

      if (activeAudioRef.current) {
        activeAudioRef.current.pause();
      }
      const audio = new Audio(fitRes.audioDataUrl);
      audio.playbackRate = 1 + (fitRes.ttsRatePercent || 0) / 100;
      activeAudioRef.current = audio;
      audio.play().catch(() => {});
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'TTS error';
      appendLog(`Voice error on ID ${String(unit.id).padStart(5, '0')}: ${msg}`);
    } finally {
      setIsSynthesizingSegmentId(null);
    }
  };

  // Download file helper
  const downloadFile = (filename: string, content: string, mimeType = 'application/json') => {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    appendLog(`Exported ${filename}`);
  };

  const handleExportSmartSyncPlan = () => {
    const plan = buildSmartSyncPlanJson(
      project.englishTitle,
      project.units,
      project.storyContext,
      project.overlays
    );
    downloadFile(
      `${project.id}_smart_sync_plan.json`,
      JSON.stringify(plan, null, 2),
      'application/json'
    );
  };

  const handleExportSrt = (mode: 'mm_only' | 'bilingual') => {
    const srt = buildSrtContent(project.units, mode);
    downloadFile(
      `${project.id}_${mode === 'bilingual' ? 'bilingual' : 'myanmar'}.srt`,
      srt,
      'text/plain;charset=utf-8'
    );
  };

  const effectiveStudioVideoUrl =
    customVideoObjectUrl || project.sourceVideoUrl || null;
  const isYoutubeProject =
    project.sourceType === 'youtube' || Boolean(project.sourceYoutubeUrl);

  const handleMakeFiveMinRecapMp4 = async () => {
    if (isMakingFiveMinMp4 || isPipelineRunning) return;
    setIsMakingFiveMinMp4(true);
    setActiveBottomTab('logs');

    try {
      let workingProject: MovieRecapProject = {
        ...project,
        jobMode: 'recap',
        targetRecapMinutes: 5,
      };
      let videoUrl = effectiveStudioVideoUrl;

      // 1. Download source MP4 on server if not already attached
      if (!videoUrl && workingProject.sourceYoutubeUrl) {
        setPipelineStepLabel('Downloading YouTube MP4...');
        appendLog(
          `Starting server YouTube download (max 720p MP4) for ${workingProject.sourceYoutubeUrl}...`
        );
        const startRes = await fetch('/api/source/youtube', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ youtubeUrl: workingProject.sourceYoutubeUrl }),
        });
        const startData = await startRes.json();
        if (!startRes.ok || !startData.jobId) {
          const errMsg = startData.error || 'Server video download failed.';
          appendLog(`Server download error: ${errMsg}`);
          onUpdateProject({
            ...workingProject,
            sourceDownloadError: errMsg,
            sourceDownloadErrorMm: startData.errorMm,
            sourceDownloadErrorDetail: startData.detail,
          });
          setPipelineStepLabel('Download failed · upload MP4');
          setVideoModalState({ isOpen: true, mode: 'export', autoStart: false });
          return;
        }

        const dlJobId = String(startData.jobId);
        let readyUrl: string | null =
          startData.status === 'ready' && startData.videoUrl
            ? String(startData.videoUrl)
            : null;

        if (!readyUrl) {
          for (let attempt = 0; attempt < 1500; attempt++) {
            await new Promise((r) => window.setTimeout(r, 750));
            const stRes = await fetch(
              `/api/source/youtube/${encodeURIComponent(dlJobId)}/status`
            );
            if (!stRes.ok) continue;
            const st = await stRes.json();
            const pct = Number(st.progressPercent) || 0;
            setPipelineStepLabel(`Downloading video (${pct}%)`);
            if (st.status === 'ready' && st.videoUrl) {
              readyUrl = String(st.videoUrl);
              break;
            }
            if (st.status === 'failed') {
              const errMsg = st.error || 'Server video download failed.';
              appendLog(`Server download error (${st.errorCode}): ${errMsg}`);
              if (st.detail) appendLog(`Detail: ${st.detail}`);
              onUpdateProject({
                ...workingProject,
                sourceDownloadJobId: dlJobId,
                sourceDownloadError: errMsg,
                sourceDownloadErrorMm: st.errorMm,
                sourceDownloadErrorDetail: st.detail,
              });
              setPipelineStepLabel('Download failed · upload MP4');
              setVideoModalState({ isOpen: true, mode: 'export', autoStart: false });
              return;
            }
          }
        }

        if (readyUrl) {
          videoUrl = readyUrl;
          setCustomVideoObjectUrl(readyUrl);
          workingProject = {
            ...workingProject,
            hasUploadedVideo: true,
            sourceDownloadJobId: dlJobId,
            sourceVideoUrl: readyUrl,
            sourceDownloadError: undefined,
            sourceDownloadErrorMm: undefined,
            sourceDownloadErrorDetail: undefined,
          };
          onUpdateProject(workingProject);
          appendLog(`YouTube 720p MP4 downloaded and attached (${readyUrl})`);
        }
      }

      // 2. Ensure Burmese narration is ready & fitted
      const needsTranslation = workingProject.units.some(
        (u) => !u.translation || u.translation.trim() === ''
      );
      if (needsTranslation) {
        setPipelineStepLabel('Fitting Burmese narration...');
        appendLog('Generating concise Burmese narration fitted to clip budgets...');
        try {
          const trData = await fetchWithProgress<{
            items?: Array<{ id: number; translation: string }>;
          }>(
            '/api/recap/translate-batch',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                current: workingProject.units,
                storyContext: workingProject.storyContext,
                previousContext: [],
                nextContext: [],
                mode: 'recap',
                targetMinutes: 5,
                edgeRatePercent: workingProject.edgeRatePercent,
              }),
            },
            (msg) => setPipelineStepLabel(msg)
          );
          if (Array.isArray(trData.items)) {
            const map = new Map<number, string>();
            for (const item of trData.items) {
              map.set(Number(item.id), String(item.translation || '').trim());
            }
            const fitted = mergeSegmentsForRecapWindowFit(
              workingProject.units.map((u) => ({
                ...u,
                translation: map.get(u.id) || u.translation || u.source_text,
                auditStatus: 'VERIFIED',
              })),
              {
                edgeRatePercent: workingProject.edgeRatePercent,
                shortPauses: workingProject.overlays.shortPauses,
                maxVideoSpeed: 1.1,
                maxVideoSlow: workingProject.maxVideoSlow,
                ...getProjectSyncWindow(workingProject),
              }
            );
            workingProject = { ...workingProject, units: fitted };
            onUpdateProject(workingProject);
          }
        } catch (trErr) {
          const payload = extractApiErrorPayload(trErr);
          const msg = trErr instanceof Error ? trErr.message : 'Translation failed';
          const rateLimitUrl = extractRateLimitUrl(payload, msg);
          setPipelineError({
            message: typeof payload?.error === 'string' ? payload.error : msg,
            messageMm: typeof payload?.errorMm === 'string' ? payload.errorMm : undefined,
            rateLimitUrl,
          });
          appendLog(`Narration error: ${msg}`);
          if (payload?.code === 'DAILY_QUOTA_EXCEEDED') {
            setPipelineStepLabel('Daily limit reached');
            return;
          }
        }
      } else {
        onUpdateProject(workingProject);
      }

      // 3. Launch Export Modal in auto-render mode (TTS + 5-min MP4 render + auto-download)
      setPipelineStepLabel('Rendering 5-min MP4...');
      setVideoModalState({
        isOpen: true,
        mode: 'export',
        autoStart: Boolean(videoUrl),
      });
    } finally {
      setIsMakingFiveMinMp4(false);
    }
  };

  const handleLocalVideoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (onAttachLocalVideoFile) {
      onAttachLocalVideoFile(project.id, file);
    } else {
      const url = URL.createObjectURL(file);
      setCustomVideoObjectUrl(url);
    }
    appendLog(`Attached local video source: ${file.name} (${(file.size / 1048576).toFixed(1)} MB)`);
  };

  // --- MOVIE SERIES MULTI-PART HANDLERS ---
  const activeSeries =
    project.series && project.series.parts.length > 1 ? project.series : undefined;
  const activeSeriesPart = activeSeries ? getActiveSeriesPart(project) : undefined;
  const activeSeriesPartIdx =
    activeSeries && activeSeriesPart
      ? activeSeries.parts.findIndex((p) => p.index === activeSeriesPart.index)
      : -1;
  const prevSeriesPart =
    activeSeries && activeSeriesPartIdx > 0
      ? activeSeries.parts[activeSeriesPartIdx - 1]
      : undefined;
  const nextSeriesPart =
    activeSeries &&
    activeSeriesPartIdx >= 0 &&
    activeSeriesPartIdx < activeSeries.parts.length - 1
      ? activeSeries.parts[activeSeriesPartIdx + 1]
      : undefined;

  const commitSeriesProjectsUpdate = (
    seriesId: string,
    nextSeries: MovieSeriesMeta,
    updatedPartProject?: MovieRecapProject
  ) => {
    const updatedList = latestProjectsRef.current
      .filter((p) => p.series?.seriesId === seriesId)
      .map((p) => {
        if (updatedPartProject && p.id === updatedPartProject.id) {
          return { ...updatedPartProject, series: nextSeries };
        }
        return { ...p, series: nextSeries };
      });

    if (updatedList.length === 0) return;

    latestProjectsRef.current = latestProjectsRef.current.map(
      (p) => updatedList.find((u) => u.id === p.id) || p
    );

    if (onUpdateProjectsBatch) {
      onUpdateProjectsBatch(updatedList);
    } else {
      for (const item of updatedList) {
        onUpdateProject(item);
      }
    }
  };

  const isPartAbortError = (err: unknown): boolean =>
    stopRequestedRef.current ||
    Boolean(partAbortControllerRef.current?.signal.aborted) ||
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error &&
      (err.name === 'AbortError' || err.message.toLowerCase() === 'cancelled'));

  const handleStopPartsWork = () => {
    stopRequestedRef.current = true;
    partAbortControllerRef.current?.abort(
      new DOMException('Stopped by user', 'AbortError')
    );
    setBatchPartStatusText('Stopping...');
    appendLog('Stop requested — cancelling active part request and halting queue.');
  };

  const runGenerateSinglePart = async (
    part: MovieSeriesPart,
    signal?: AbortSignal
  ): Promise<boolean> => {
    const currentList = latestProjectsRef.current;
    const partProj =
      currentList.find((p) => p.id === part.projectId) ||
      (project.id === part.projectId ? project : undefined);
    const seriesNow = partProj?.series || project.series;
    if (!partProj || !seriesNow) return false;

    const previousStatus: MovieSeriesPartStatus =
      part.status === 'ready' || part.status === 'rendered'
        ? part.status
        : 'pending';
    const isRegenerate =
      previousStatus === 'ready' || previousStatus === 'rendered';

    const analyzingSeries = updateSeriesPartStatus(seriesNow, part.index, {
      status: 'analyzing',
      previousStatus,
    });
    commitSeriesProjectsUpdate(seriesNow.seriesId, analyzingSeries);
    setPipelineError(null);
    setBatchPartStatusText(
      `${isRegenerate ? 'Regenerating' : 'Generating'} Part ${part.index}/${seriesNow.partCount} (${formatShortTime(part.startSec)}–${formatShortTime(part.endSec)})...`
    );
    appendLog(
      `${isRegenerate ? 'Regenerating' : 'Generating'} Part ${part.index}/${seriesNow.partCount} (${formatShortTime(part.startSec)}–${formatShortTime(part.endSec)})...`
    );

    try {
      const result = await generateSeriesPartProject({
        targetProject: { ...partProj, series: analyzingSeries },
        allProjects: latestProjectsRef.current,
        part,
        signal,
        shouldCancel: () => stopRequestedRef.current || Boolean(signal?.aborted),
        onStatus: (msg) => {
          setPipelineStepLabel(msg);
          setBatchPartStatusText(msg);
        },
      });

      if (isRegenerate) {
        try {
          const existingRenders = await listRenders(part.projectId);
          await Promise.all(existingRenders.map((r) => deleteRender(r.id)));
          setSeriesPartRenders((prev) => {
            if (!prev[part.projectId]) return prev;
            const next = { ...prev };
            delete next[part.projectId];
            return next;
          });
          setPreviewRenderRecord((prev) =>
            prev?.projectId === part.projectId ? null : prev
          );
        } catch {
          // Ignore render cleanup errors
        }
      }

      commitSeriesProjectsUpdate(
        seriesNow.seriesId,
        result.nextSeries,
        result.updatedPartProject
      );
      setPipelineStepLabel('Ready');
      setBatchPartStatusText(
        `Part ${part.index}/${seriesNow.partCount} ready (${result.updatedPartProject.units.length} scenes)`
      );
      appendLog(
        `Completed Part ${part.index}/${seriesNow.partCount} (${result.updatedPartProject.units.length} scenes).`
      );
      return true;
    } catch (err: unknown) {
      const latestSeries =
        latestProjectsRef.current.find((p) => p.series?.seriesId === seriesNow.seriesId)
          ?.series || seriesNow;
      const revertedSeries = updateSeriesPartStatus(latestSeries, part.index, {
        status: previousStatus,
        previousStatus: undefined,
      });
      commitSeriesProjectsUpdate(seriesNow.seriesId, revertedSeries);

      if (isPartAbortError(err)) {
        setPipelineStepLabel('Stopped');
        const stopMsg =
          previousStatus === 'pending'
            ? `Stopped Part ${part.index} — reset to pending.`
            : `Stopped Part ${part.index} regeneration — kept previous version.`;
        setBatchPartStatusText(stopMsg);
        appendLog(stopMsg);
        return false;
      }

      const payload = extractApiErrorPayload(err);
      const msg =
        err instanceof Error ? err.message : `Failed to generate Part ${part.index}`;
      setPipelineError({
        message: typeof payload?.error === 'string' ? payload.error : msg,
        messageMm: typeof payload?.errorMm === 'string' ? payload.errorMm : undefined,
        rateLimitUrl: extractRateLimitUrl(payload, msg),
      });
      setPipelineStepLabel(`Part ${part.index} failed`);
      setBatchPartStatusText(`Part ${part.index} error: ${msg}`);
      appendLog(`Part ${part.index} generation failed: ${msg}`);
      return false;
    }
  };

  const handleGeneratePartClick = async (part: MovieSeriesPart) => {
    if (isBatchGeneratingParts || isBatchRenderingParts || isPipelineRunning) return;
    stopRequestedRef.current = false;
    const controller = new AbortController();
    partAbortControllerRef.current = controller;
    setIsBatchGeneratingParts(true);
    try {
      await runGenerateSinglePart(part, controller.signal);
    } finally {
      if (partAbortControllerRef.current === controller) {
        partAbortControllerRef.current = null;
      }
      setIsBatchGeneratingParts(false);
    }
  };

  const handleExecuteRegenerate = async (
    targetPart: MovieSeriesPart,
    includeFollowing: boolean
  ) => {
    if (
      !activeSeries ||
      isBatchGeneratingParts ||
      isBatchRenderingParts ||
      isPipelineRunning
    ) {
      return;
    }
    setRegenerateConfirmState(null);
    const partsToRun = activeSeries.parts
      .filter((p) =>
        includeFollowing ? p.index >= targetPart.index : p.index === targetPart.index
      )
      .sort((a, b) => a.index - b.index);
    if (partsToRun.length === 0) return;

    stopRequestedRef.current = false;
    const controller = new AbortController();
    partAbortControllerRef.current = controller;
    setIsBatchGeneratingParts(true);
    setActiveBottomTab('logs');
    try {
      for (const candidate of partsToRun) {
        if (stopRequestedRef.current || controller.signal.aborted) {
          setBatchPartStatusText('Stopped part regeneration queue.');
          break;
        }
        const latestSeries =
          latestProjectsRef.current.find(
            (p) => p.series?.seriesId === activeSeries.seriesId
          )?.series || activeSeries;
        const freshPart =
          latestSeries.parts.find((p) => p.index === candidate.index) || candidate;
        onSelectProject(freshPart.projectId);
        const ok = await runGenerateSinglePart(freshPart, controller.signal);
        if (!ok) break;
      }
    } finally {
      if (partAbortControllerRef.current === controller) {
        partAbortControllerRef.current = null;
      }
      setIsBatchGeneratingParts(false);
    }
  };

  const handleGenerateNextPendingPart = async () => {
    if (!activeSeries || isBatchGeneratingParts || isBatchRenderingParts) return;
    const nextPending = activeSeries.parts
      .filter((p) => p.status === 'pending')
      .sort((a, b) => a.index - b.index)[0];
    if (!nextPending) return;
    onSelectProject(nextPending.projectId);
    stopRequestedRef.current = false;
    const controller = new AbortController();
    partAbortControllerRef.current = controller;
    setIsBatchGeneratingParts(true);
    try {
      await runGenerateSinglePart(nextPending, controller.signal);
    } finally {
      if (partAbortControllerRef.current === controller) {
        partAbortControllerRef.current = null;
      }
      setIsBatchGeneratingParts(false);
    }
  };

  const handleGenerateAllRemainingParts = async () => {
    if (!activeSeries || isBatchGeneratingParts || isBatchRenderingParts) return;
    const pendingList = activeSeries.parts
      .filter((p) => p.status === 'pending')
      .sort((a, b) => a.index - b.index);
    if (pendingList.length === 0) return;

    stopRequestedRef.current = false;
    const controller = new AbortController();
    partAbortControllerRef.current = controller;
    setIsBatchGeneratingParts(true);
    setActiveBottomTab('logs');
    try {
      for (const pendingPart of pendingList) {
        if (stopRequestedRef.current || controller.signal.aborted) {
          setBatchPartStatusText('Stopped remaining parts generation.');
          break;
        }
        onSelectProject(pendingPart.projectId);
        const ok = await runGenerateSinglePart(pendingPart, controller.signal);
        if (!ok) break;
      }
    } finally {
      if (partAbortControllerRef.current === controller) {
        partAbortControllerRef.current = null;
      }
      setIsBatchGeneratingParts(false);
    }
  };

  const handleRenderAllReadyParts = async () => {
    if (!activeSeries || isBatchRenderingParts || isBatchGeneratingParts) return;
    const renderableParts = activeSeries.parts
      .filter((p) => p.status === 'ready' || p.status === 'rendered')
      .sort((a, b) => a.index - b.index);
    if (renderableParts.length === 0) return;

    if (!effectiveStudioVideoUrl) {
      setPipelineError({
        message:
          'Attach or download the source MP4 video first before batch rendering all parts.',
        messageMm:
          'အပိုင်းအားလုံး MP4 မထုတ်မီ မူရင်း MP4 ဗီဒီယိုဖိုင်ကို တင်ထားပါ (သို့) ဒေါင်းလုဒ်ဆွဲပါ။',
      });
      return;
    }

    stopRequestedRef.current = false;
    setIsBatchRenderingParts(true);
    setPipelineError(null);
    setActiveBottomTab('logs');

    try {
      for (let i = 0; i < renderableParts.length; i++) {
        if (stopRequestedRef.current) {
          setBatchPartStatusText('Batch render stopped.');
          break;
        }
        const part = renderableParts[i];
        const partProj = latestProjectsRef.current.find(
          (p) => p.id === part.projectId
        );
        if (!partProj || partProj.units.length === 0) continue;

        onSelectProject(partProj.id);
        setBatchPartStatusText(
          `Rendering Part ${part.index}/${activeSeries.partCount} (${i + 1}/${renderableParts.length})...`
        );
        appendLog(
          `Rendering MP4 for Part ${part.index}/${activeSeries.partCount}...`
        );

        try {
          const res = await renderProjectToMp4({
            project: partProj,
            effectiveVideoUrl: effectiveStudioVideoUrl,
            shouldCancel: () => stopRequestedRef.current,
            onProgress: (info) => {
              setPipelineStepLabel(
                `Render Part ${part.index} · ${info.percent}%`
              );
              setBatchPartStatusText(
                `Rendering Part ${part.index}/${activeSeries.partCount} · ${info.percent}% — ${info.stage}`
              );
            },
            onProjectUpdated: (updated) => {
              onUpdateProject(updated);
            },
          });

          const latestSeries =
            latestProjectsRef.current.find(
              (p) => p.series?.seriesId === activeSeries.seriesId
            )?.series ||
            res.updatedProject.series ||
            activeSeries;
          const nextSeries = updateSeriesPartStatus(latestSeries, part.index, {
            status: 'rendered',
          });
          commitSeriesProjectsUpdate(
            activeSeries.seriesId,
            nextSeries,
            res.updatedProject
          );

          setSeriesPartRenders((prev) => ({
            ...prev,
            [part.projectId]: res.savedRecord,
          }));
          setPreviewRenderRecord(res.savedRecord);
          appendLog(
            `Finished MP4 render for Part ${part.index}: ${res.fileName}`
          );
        } catch (renderErr: unknown) {
          const msg =
            renderErr instanceof Error
              ? renderErr.message
              : `Render failed for Part ${part.index}`;
          setPipelineError({
            message: msg,
            messageMm: `Part ${part.index} MP4 ထုတ်ရာတွင် အမှားဖြစ်ပွားပါသည်။`,
          });
          appendLog(`Batch render error on Part ${part.index}: ${msg}`);
          break;
        }
      }
      setPipelineStepLabel('Ready');
    } finally {
      setIsBatchRenderingParts(false);
    }
  };

  const [canvasW, canvasH] = getOutputCanvasSize(project.overlays.outputRatio);
  const aspectStyle =
    project.overlays.outputRatio === '9:16'
      ? 'aspect-[9/16] max-h-[460px]'
      : project.overlays.outputRatio === '1:1'
      ? 'aspect-square max-h-[440px]'
      : 'aspect-video max-h-[440px]';

  return (
    <div className="max-w-[1440px] mx-auto px-3 sm:px-6 py-4 sm:py-5 space-y-4">
      {/* Top Studio Source & Job Control Bar */}
      <div className="studio-panel p-3.5 sm:p-4 flex flex-wrap items-center justify-between gap-3 sm:gap-4">
        <div className="flex flex-wrap items-center gap-2 min-w-0 w-full xl:w-auto">
          <label className="text-xs font-medium text-[#9A9EA6] whitespace-nowrap">
            Active job
          </label>
          <select
            value={project.id}
            onChange={(e) => onSelectProject(e.target.value)}
            className="studio-select w-full sm:w-auto max-w-full sm:max-w-[260px] px-3 py-1.5 text-xs font-myanmar"
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.englishTitle} — {p.myanmarTitle}
              </option>
            ))}
          </select>

          <label className="studio-btn-secondary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0">
            <Upload className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
            <span>{customVideoObjectUrl ? 'Replace video' : 'Load local MP4'}</span>
            <input
              type="file"
              accept="video/*"
              onChange={handleLocalVideoUpload}
              className="hidden"
            />
          </label>

          <button
            onClick={() => setVideoModalState({ isOpen: true, mode: 'veo' })}
            className="studio-btn-secondary px-3 py-1.5 text-xs flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Video className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
            <span>Generate clip (Veo 3)</span>
          </button>

          <button
            onClick={onOpenLiveVoiceModal}
            className="studio-btn-secondary px-3 py-1.5 text-xs flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Mic className="w-3.5 h-3.5 text-[#3FB37F]" strokeWidth={1.75} />
            <span>Live voice director</span>
          </button>

          <button
            onClick={onOpenNewJobModal}
            className="studio-btn-secondary px-3 py-1.5 text-xs flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
            <span>New job</span>
          </button>
        </div>

        {/* Pipeline Execution Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-mono-tabular text-[#9A9EA6]">
            {pipelineStepLabel}
          </span>

          <button
            onClick={handleRunFullPipeline}
            disabled={isPipelineRunning}
            className="studio-btn-primary px-3.5 py-1.5 text-xs flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <Film className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span>
              {isPipelineRunning ? 'Running pipeline...' : 'Start / Resume'}
            </span>
          </button>

          {isYoutubeProject && (
            <button
              onClick={handleMakeFiveMinRecapMp4}
              disabled={isMakingFiveMinMp4 || isPipelineRunning}
              className="studio-btn-secondary px-3.5 py-1.5 text-xs flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              <Film className="w-3.5 h-3.5 text-[#3FB37F]" strokeWidth={1.75} />
              <span>
                {isMakingFiveMinMp4
                  ? 'Preparing 5-min MP4...'
                  : 'Make 5-min recap MP4'}
              </span>
            </button>
          )}

          <button
            onClick={() =>
              setVideoModalState({ isOpen: true, mode: 'export', autoStart: false })
            }
            className="studio-btn-secondary px-3.5 py-1.5 text-xs flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5 text-[#3FB37F]" strokeWidth={1.75} />
            <span>Render video</span>
          </button>

          <button
            onClick={() => {
              if (isBatchGeneratingParts || isBatchRenderingParts) {
                handleStopPartsWork();
              } else {
                stopRequestedRef.current = true;
                appendLog('Stop requested — halting at next checkpoint.');
              }
            }}
            disabled={!isPipelineRunning && !isBatchGeneratingParts && !isBatchRenderingParts}
            className="studio-btn-secondary px-3 py-1.5 disabled:opacity-40 text-[#E5534B] text-xs flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Square className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span>Stop</span>
          </button>
        </div>
      </div>

      {/* MOVIE PARTS BAR (Multi-part Recap Workflow) */}
      {activeSeries && (
        <div className="studio-panel p-3 sm:p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              <button
                type="button"
                disabled={!prevSeriesPart || isBatchGeneratingParts || isBatchRenderingParts}
                onClick={() => prevSeriesPart && onSelectProject(prevSeriesPart.projectId)}
                className="studio-btn-secondary px-2 py-1 text-xs flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                title={
                  prevSeriesPart
                    ? `Part ${prevSeriesPart.index} (${formatShortTime(prevSeriesPart.startSec)}–${formatShortTime(prevSeriesPart.endSec)})`
                    : 'First part'
                }
              >
                <ChevronLeft className="w-3.5 h-3.5" strokeWidth={1.75} />
                <span>Prev part</span>
              </button>

              <div className="flex flex-wrap items-center gap-1 p-1 bg-[#0F1012] border border-[#2C2F34] rounded-md">
                {activeSeries.parts.map((part) => {
                  const isActive = part.projectId === project.id;
                  const rangeTooltip = `${formatShortTime(part.startSec)}–${formatShortTime(part.endSec)}`;
                  const isFallbackPart = Boolean(
                    part.usedFallbackModel ||
                      (part.model &&
                        part.model.toLowerCase().includes('flash') &&
                        !part.model.toLowerCase().includes('hydrogen'))
                  );
                  return (
                    <button
                      key={part.projectId}
                      type="button"
                      onClick={() => onSelectProject(part.projectId)}
                      title={
                        isFallbackPart
                          ? `Part ${part.index} · ${rangeTooltip} (${part.status}) · Made with fallback model — Regenerate for better quality`
                          : `Part ${part.index} · ${rangeTooltip} (${part.status})`
                      }
                      className={`px-2.5 py-1 rounded text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-[#1F2125] border border-[#E8833A] text-[#E8E9EB]'
                          : 'border border-transparent text-[#9A9EA6] hover:text-[#E8E9EB] hover:bg-[#17181B]'
                      }`}
                    >
                      {part.status === 'analyzing' ? (
                        <Loader2
                          className="w-3 h-3 animate-spin text-[#E8833A]"
                          strokeWidth={2}
                        />
                      ) : part.status === 'rendered' ? (
                        <CheckCircle2
                          className="w-3 h-3 text-[#3FB37F]"
                          strokeWidth={2}
                        />
                      ) : part.status === 'ready' ? (
                        <span className="w-2 h-2 rounded-full bg-[#3FB37F]" />
                      ) : (
                        <span className="w-2 h-2 rounded-full bg-[#6B7079]" />
                      )}
                      <span>Part {part.index}</span>
                      {isFallbackPart &&
                        (part.status === 'ready' || part.status === 'rendered') && (
                          <span
                            title="Made with fallback model — Regenerate for better quality"
                            className="px-1 py-0 rounded bg-[#26292D] border border-[#2C2F34] text-[10px] font-medium text-[#9A9EA6]"
                          >
                            Flash
                          </span>
                        )}
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                disabled={!nextSeriesPart || isBatchGeneratingParts || isBatchRenderingParts}
                onClick={() => nextSeriesPart && onSelectProject(nextSeriesPart.projectId)}
                className="studio-btn-secondary px-2 py-1 text-xs flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                title={
                  nextSeriesPart
                    ? `Part ${nextSeriesPart.index} (${formatShortTime(nextSeriesPart.startSec)}–${formatShortTime(nextSeriesPart.endSec)})`
                    : 'Last part'
                }
              >
                <span>Next part</span>
                <ChevronRight className="w-3.5 h-3.5" strokeWidth={1.75} />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {activeSeriesPart?.status === 'pending' && (
                <button
                  type="button"
                  disabled={isBatchGeneratingParts || isBatchRenderingParts || isPipelineRunning}
                  onClick={() => handleGeneratePartClick(activeSeriesPart)}
                  className="studio-btn-secondary px-2.5 py-1 text-xs flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
                  <span>Generate Part {activeSeriesPart.index}</span>
                </button>
              )}

              {activeSeriesPart &&
                (activeSeriesPart.status === 'ready' ||
                  activeSeriesPart.status === 'rendered') && (
                  <button
                    type="button"
                    disabled={isBatchGeneratingParts || isBatchRenderingParts || isPipelineRunning}
                    onClick={() =>
                      setRegenerateConfirmState({
                        part: activeSeriesPart,
                        includeFollowing: false,
                      })
                    }
                    className="studio-btn-secondary px-2.5 py-1 text-xs flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                    title={`Regenerate Part ${activeSeriesPart.index}`}
                  >
                    <RefreshCw className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
                    <span>Regenerate</span>
                  </button>
                )}

              {activeSeries.parts.some((p) => p.status === 'pending') && (
                <>
                  <button
                    type="button"
                    disabled={isBatchGeneratingParts || isBatchRenderingParts || isPipelineRunning}
                    onClick={handleGenerateNextPendingPart}
                    className="studio-btn-secondary px-2.5 py-1 text-xs flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                  >
                    {isBatchGeneratingParts ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#E8833A]" strokeWidth={1.75} />
                    ) : (
                      <Play className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
                    )}
                    <span>Generate next part</span>
                  </button>

                  <button
                    type="button"
                    disabled={isBatchGeneratingParts || isBatchRenderingParts || isPipelineRunning}
                    onClick={handleGenerateAllRemainingParts}
                    className="studio-btn-secondary px-2.5 py-1 text-xs flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                  >
                    <Layers className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
                    <span>Generate all remaining</span>
                  </button>
                </>
              )}

              {(isBatchGeneratingParts || isBatchRenderingParts) && (
                <button
                  type="button"
                  onClick={handleStopPartsWork}
                  className="studio-btn-secondary px-2.5 py-1 text-xs text-[#E5534B] flex items-center gap-1.5 cursor-pointer"
                  title="Stop running part generation or batch render"
                >
                  <Square className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>Stop</span>
                </button>
              )}

              <button
                type="button"
                disabled={
                  isBatchRenderingParts ||
                  isBatchGeneratingParts ||
                  !activeSeries.parts.some(
                    (p) => p.status === 'ready' || p.status === 'rendered'
                  )
                }
                onClick={handleRenderAllReadyParts}
                className="studio-btn-primary px-3 py-1 text-xs flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
              >
                {isBatchRenderingParts ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.75} />
                ) : (
                  <Film className="w-3.5 h-3.5" strokeWidth={1.75} />
                )}
                <span>Render all parts</span>
              </button>
            </div>
          </div>

          {regenerateConfirmState && (
            <div
              role="dialog"
              aria-label={`Regenerate Part ${regenerateConfirmState.part.index}`}
              className="p-3 bg-[#0F1012] border border-[#2C2F34] border-l-[3px] border-l-[#E8833A] rounded-md space-y-2.5 text-xs"
            >
              <div className="space-y-0.5">
                <div className="font-semibold text-[#E8E9EB]">
                  Regenerate Part {regenerateConfirmState.part.index}
                </div>
                <p className="text-[#9A9EA6] font-myanmar">
                  This replaces Part {regenerateConfirmState.part.index}'s script, voice and render · အပိုင်း{' '}
                  {regenerateConfirmState.part.index} ကို အသစ်ပြန်ထုတ်မည်
                </p>
              </div>

              {regenerateConfirmState.part.index < activeSeries.partCount && (
                <label className="flex items-start gap-2 cursor-pointer text-[#9A9EA6]">
                  <input
                    type="checkbox"
                    checked={regenerateConfirmState.includeFollowing}
                    onChange={(e) =>
                      setRegenerateConfirmState((prev) =>
                        prev
                          ? { ...prev, includeFollowing: e.target.checked }
                          : null
                      )
                    }
                    className="mt-0.5 accent-[#E8833A]"
                  />
                  <span className="leading-snug">
                    Regenerate from here (Parts {regenerateConfirmState.part.index}–
                    {activeSeries.partCount} sequentially) ·{' '}
                    <span className="text-[#6B7079] font-myanmar">
                      နောက်ပိုင်းအပိုင်းများကိုပါ ဆက်တိုက်အသစ်ပြန်ထုတ်မည်
                    </span>
                  </span>
                </label>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRegenerateConfirmState(null)}
                  className="studio-btn-secondary px-2.5 py-1 text-xs cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void handleExecuteRegenerate(
                      regenerateConfirmState.part,
                      regenerateConfirmState.includeFollowing
                    )
                  }
                  className="studio-btn-primary px-3 py-1 text-xs flex items-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>
                    {regenerateConfirmState.includeFollowing
                      ? `Regenerate Parts ${regenerateConfirmState.part.index}–${activeSeries.partCount}`
                      : `Regenerate Part ${regenerateConfirmState.part.index}`}
                  </span>
                </button>
              </div>
            </div>
          )}

          {(batchPartStatusText || Object.keys(seriesPartRenders).length > 0) && (
            <div className="pt-2 border-t border-[#2C2F34] flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="font-mono-tabular text-[#9A9EA6]">
                {activeSeriesPart && (
                  <span className="text-[#E8E9EB] mr-2">
                    Part {activeSeriesPart.index}/{activeSeries.partCount} (
                    {formatShortTime(activeSeriesPart.startSec)}–
                    {formatShortTime(activeSeriesPart.endSec)})
                  </span>
                )}
                {batchPartStatusText && (
                  <span className="text-[#E8833A]">{batchPartStatusText}</span>
                )}
              </div>

              {Object.keys(seriesPartRenders).length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[#6B7079]">Saved renders:</span>
                  {activeSeries.parts.map((part) => {
                    const rec = seriesPartRenders[part.projectId];
                    if (!rec) return null;
                    const isPreviewing = previewRenderRecord?.id === rec.id;
                    return (
                      <button
                        key={rec.id}
                        type="button"
                        onClick={() => {
                          onSelectProject(part.projectId);
                          setPreviewRenderRecord(isPreviewing ? null : rec);
                        }}
                        className={`px-2 py-0.5 rounded border text-[11px] flex items-center gap-1 cursor-pointer ${
                          isPreviewing
                            ? 'bg-[#1F2125] border-[#E8833A] text-[#E8E9EB]'
                            : 'bg-[#0F1012] border-[#2C2F34] text-[#3FB37F] hover:border-[#3FB37F]'
                        }`}
                      >
                        <Play className="w-3 h-3" strokeWidth={1.75} />
                        <span>Part {part.index} MP4</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {previewRenderRecord && (
            <div className="pt-2 border-t border-[#2C2F34] space-y-2">
              <div className="flex items-center justify-between text-xs text-[#9A9EA6]">
                <span>Rendered output preview · {previewRenderRecord.fileName}</span>
                <button
                  type="button"
                  onClick={() => setPreviewRenderRecord(null)}
                  aria-label="Close render preview"
                  className="p-1 rounded text-[#9A9EA6] hover:text-[#E8E9EB] hover:bg-[#26292D] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" strokeWidth={1.75} />
                </button>
              </div>
              <ExportResultPanel
                blob={previewRenderRecord.blob}
                fileName={previewRenderRecord.fileName}
                mimeType={previewRenderRecord.mimeType}
                durationSec={previewRenderRecord.duration}
                width={previewRenderRecord.width}
                height={previewRenderRecord.height}
                srtText={previewRenderRecord.srtText}
                srtFileName={previewRenderRecord.srtFileName}
              />
            </div>
          )}
        </div>
      )}

      {pipelineError && (
        <div className="studio-panel border-l-[3px] border-l-[#E5534B] p-3.5 text-xs flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1 flex-1 min-w-0">
            <div className="font-medium text-[#E8E9EB]">{pipelineError.message}</div>
            {pipelineError.messageMm && (
              <div className="text-[#9A9EA6] font-myanmar">{pipelineError.messageMm}</div>
            )}
            {pipelineError.rateLimitUrl && (
              <div>
                <a
                  href={pipelineError.rateLimitUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-[#E8833A] hover:text-[#F0954F] underline"
                >
                  Check free tier quota limits
                </a>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={handleRunFullPipeline}
            className="studio-btn-secondary px-3 py-1.5 text-xs cursor-pointer shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* YOUTUBE SERVER DOWNLOAD FALLBACK BANNER */}
      {isYoutubeProject && !effectiveStudioVideoUrl && (
        <div className="studio-panel border-l-[3px] border-l-[#D9A23A] px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-[#D9A23A] shrink-0 mt-0.5" strokeWidth={1.75} />
            <div className="space-y-1 text-xs">
              <div className="font-medium text-[#E8E9EB]">
                {project.sourceDownloadError
                  ? `YouTube server download failed: ${project.sourceDownloadError}`
                  : 'Upload the MP4 of this video to render, or retry server download'}
              </div>
              {project.sourceDownloadErrorDetail && (
                <details className="text-[11px] text-[#9A9EA6]">
                  <summary className="cursor-pointer hover:text-[#E8E9EB]">
                    Technical details
                  </summary>
                  <div className="mt-1 font-mono-tabular bg-[#0F1012] border border-[#2C2F34] rounded px-2 py-1 break-words">
                    {project.sourceDownloadErrorDetail}
                  </div>
                </details>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleMakeFiveMinRecapMp4}
              disabled={isMakingFiveMinMp4}
              className="studio-btn-secondary px-3 py-1.5 text-xs cursor-pointer"
            >
              Retry
            </button>
            <label className="studio-btn-primary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer">
              <Upload className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>Upload MP4</span>
              <input
                type="file"
                accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm"
                onChange={handleLocalVideoUpload}
                className="hidden"
              />
            </label>
          </div>
        </div>
      )}

      {/* 3-PANE STUDIO WORKSPACE */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* LEFT PANE (3 cols): Translation, Voice & Smart Sync Settings */}
        <div className="lg:col-span-3 studio-panel p-4 space-y-4">
          <div className="border-b border-[#2C2F34] pb-3">
            <h2 className="text-[13px] font-semibold text-[#E8E9EB]">
              Translation & voice
            </h2>
            <p className="text-xs text-[#9A9EA6] mt-0.5">
              English → Myanmar · Smart sync
            </p>
          </div>

          {/* Narrator Voice Persona */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="block text-xs font-medium text-[#9A9EA6]">
                Burmese narrator
              </label>
              <span
                className={`px-1.5 py-0.5 rounded text-[10px] font-mono-tabular border ${
                  project.ttsEngine === 'gemini'
                    ? 'bg-[#1F2125] border-[#D9A23A]/50 text-[#D9A23A]'
                    : 'bg-[#1F2125] border-[#3FB37F]/50 text-[#3FB37F]'
                }`}
              >
                {project.ttsEngine === 'gemini' ? 'Gemini TTS' : 'Edge TTS'}
              </span>
            </div>
            <select
              value={project.voicePersona}
              onChange={(e) =>
                updateVoiceOrSyncSettings({
                  voicePersona: e.target.value as EdgeVoiceId,
                })
              }
              className="studio-select w-full px-3 py-1.5 text-xs"
            >
              <option value="my-MM-ThihaNeural">
                Thiha (Male deep narrator)
              </option>
              <option value="my-MM-NilarNeural">
                Nilar (Female narrator)
              </option>
            </select>
          </div>

          {/* TTS Speed */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-[#9A9EA6]">Narrator speed</span>
              <span className="font-mono-tabular text-[#E8833A]">
                {project.edgeRatePercent >= 0
                  ? `+${project.edgeRatePercent}%`
                  : `${project.edgeRatePercent}%`}
              </span>
            </div>
            <input
              type="range"
              min={-50}
              max={100}
              step={1}
              value={project.edgeRatePercent}
              onChange={(e) =>
                updateVoiceOrSyncSettings({ edgeRatePercent: Number(e.target.value) })
              }
              className="w-full accent-[#E8833A]"
            />
          </div>

          {/* Voice Volume */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-[#9A9EA6]">Voice volume</span>
              <span className="font-mono-tabular text-[#E8833A]">
                {volumePercentToDb(project.overlays.voiceVolumePercent)}
              </span>
            </div>
            <input
              type="range"
              min={50}
              max={300}
              step={5}
              value={project.overlays.voiceVolumePercent}
              onChange={(e) =>
                updateOverlays({ voiceVolumePercent: Number(e.target.value) })
              }
              className="w-full accent-[#E8833A]"
            />
          </div>

          {/* Short Pauses Toggle */}
          <label className="flex items-start gap-2 cursor-pointer pt-1">
            <input
              type="checkbox"
              checked={project.overlays.shortPauses}
              onChange={(e) => updateOverlays({ shortPauses: e.target.checked })}
              className="mt-0.5 accent-[#E8833A]"
            />
            <span className="text-xs text-[#9A9EA6] leading-snug">
              Short pauses (~0.25s between lines)
            </span>
          </label>

          {/* Speed Constraints */}
          <div className="pt-3 border-t border-[#2C2F34] space-y-2.5">
            <h3
              className="text-xs font-semibold text-[#E8E9EB]"
              title="Boundary: Full Coverage Midpoint · Target: 4.2s–5.6s"
            >
              Video speed limits
            </h3>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] text-[#9A9EA6] mb-1">
                  Max speed
                </label>
                <select
                  value={project.maxVideoSpeed}
                  onChange={(e) =>
                    updateVoiceOrSyncSettings({
                      maxVideoSpeed: Number(e.target.value),
                    })
                  }
                  className="studio-select w-full px-2.5 py-1.5 text-xs font-mono-tabular"
                >
                  <option value={1.15}>1.15x</option>
                  <option value={1.25}>1.25x (Default)</option>
                  <option value={1.35}>1.35x</option>
                  <option value={1.5}>1.50x</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] text-[#9A9EA6] mb-1">
                  Max slow
                </label>
                <select
                  value={project.maxVideoSlow}
                  onChange={(e) =>
                    updateVoiceOrSyncSettings({
                      maxVideoSlow: Number(e.target.value),
                    })
                  }
                  className="studio-select w-full px-2.5 py-1.5 text-xs font-mono-tabular"
                >
                  <option value={1.2}>1.20x</option>
                  <option value={1.35}>1.35x (Default)</option>
                  <option value={1.5}>1.50x</option>
                </select>
              </div>
            </div>
          </div>

          {/* Story Context Quick Summary */}
          <div className="pt-3 border-t border-[#2C2F34] space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-[#E8E9EB]">
                Story memory
              </h3>
              <span className="text-[11px] font-mono-tabular text-[#9A9EA6]">
                {project.storyContext.characters.length} cast
              </span>
            </div>
            <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
              {project.storyContext.name_consistency.length === 0 ? (
                <div className="text-xs text-[#6B7079] py-1">
                  No character name rules yet.
                </div>
              ) : (
                project.storyContext.name_consistency.map((rule, i) => (
                  <div
                    key={i}
                    className="text-xs text-[#9A9EA6] font-myanmar bg-[#0F1012] border border-[#2C2F34] rounded-md px-2.5 py-1.5"
                  >
                    {rule}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        {/* CENTER PANE (6 cols): Interactive Frame Preview Canvas + Scrubber + Segment/Log Console */}
        <div className="lg:col-span-6 space-y-4">
          {activeSeriesPart &&
          (activeSeriesPart.status === 'pending' ||
            activeSeriesPart.status === 'analyzing') &&
          project.units.length === 0 ? (
            <div className="studio-panel p-6 sm:p-8 text-center space-y-4">
              <div className="mx-auto max-w-md space-y-2">
                <div className="text-xs font-mono-tabular text-[#E8833A]">
                  Part {activeSeriesPart.index} of {activeSeries?.partCount} ·{' '}
                  {formatShortTime(activeSeriesPart.startSec)}–
                  {formatShortTime(activeSeriesPart.endSec)}
                </div>
                <h3 className="text-[16px] font-semibold text-[#E8E9EB]">
                  {activeSeriesPart.status === 'analyzing'
                    ? `Generating Part ${activeSeriesPart.index}...`
                    : `Part ${activeSeriesPart.index} is ready to generate`}
                </h3>
                <p className="text-xs text-[#9A9EA6] font-myanmar">
                  {activeSeriesPart.status === 'analyzing'
                    ? batchPartStatusText ||
                      'Analyzing this video window with previous parts context...'
                    : `အပိုင်း (${mmNumber(activeSeriesPart.index)}) အတွက် ဗီဒီယိုပိုင်းခြား စိစစ်ပြီး မြန်မာနောက်ခံစကားပြော ဖန်တီးပါမည်။`}
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  disabled={activeSeriesPart.status === 'analyzing' || isBatchGeneratingParts}
                  onClick={() => handleGeneratePartClick(activeSeriesPart)}
                  className="studio-btn-primary px-4 py-2 text-xs flex items-center gap-2 disabled:opacity-50 cursor-pointer"
                >
                  {activeSeriesPart.status === 'analyzing' ? (
                    <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.75} />
                  ) : (
                    <Play className="w-4 h-4" strokeWidth={1.75} />
                  )}
                  <span>
                    Generate Part {activeSeriesPart.index} (
                    {formatShortTime(activeSeriesPart.startSec)}–
                    {formatShortTime(activeSeriesPart.endSec)})
                  </span>
                </button>
              </div>
            </div>
          ) : (
          <div className="studio-panel p-4 space-y-3.5">
            {/* Canvas Top Header */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 font-mono-tabular text-[#9A9EA6]">
                <span className="text-[#E8E9EB] font-semibold">
                  {project.overlays.outputRatio} ({canvasW}×{canvasH})
                </span>
                <span aria-hidden="true">·</span>
                <span>Fill: {project.overlays.frameFill}</span>
                <span aria-hidden="true">·</span>
                <span>Zoom: {project.overlays.zoomFactor.toFixed(2)}x</span>
                {project.overlays.mirrorVideo && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-[#E8833A]">Mirrored</span>
                  </>
                )}
              </div>

              <span className="text-[11px] text-[#6B7079]">
                {drawBlurMode
                  ? 'Drag on frame to draw blur box'
                  : 'Drag overlays on canvas'}
              </span>
            </div>

            {/* Interactive Aspect-Ratio Stage */}
            <div className="w-full bg-[#0A0B0D] border border-[#2C2F34] rounded-md p-3 flex items-center justify-center min-h-[320px]">
              <div
                ref={previewContainerRef}
                onMouseDown={handleCanvasMouseDown}
                onMouseMove={handleCanvasMouseMove}
                onMouseUp={handleCanvasMouseUp}
                className={`relative w-full ${aspectStyle} overflow-hidden rounded border border-[#2C2F34] select-none ${
                  drawBlurMode ? 'cursor-crosshair' : 'cursor-default'
                }`}
              >
                {/* 1. Background Fill Layer (Blur background vs Black bars vs Crop) */}
                {project.overlays.frameFill === 'blur' && (
                  <img
                    src={currentUnit?.imageUrl || project.thumbnailUrl}
                    alt=""
                    referrerPolicy="no-referrer"
                    className="absolute inset-0 w-full h-full object-cover scale-110 blur-xl opacity-60 pointer-events-none"
                  />
                )}
                {project.overlays.frameFill === 'black' && (
                  <div className="absolute inset-0 bg-black pointer-events-none" />
                )}

                {/* 2. Primary Source Video / Scene Image / Frame Layer with Zoom & Horizontal Mirror */}
                {currentUnit?.imageUrl ? (
                  <img
                    src={currentUnit.imageUrl}
                    alt={`Scene ${currentUnit.id}`}
                    style={{
                      transform: `scale(${(project.overlays.zoomFactor * 1.04).toFixed(3)}) scaleX(${
                        project.overlays.mirrorVideo ? -1 : 1
                      })`,
                    }}
                    className={`relative w-full h-full ${
                      project.overlays.frameFill === 'crop'
                        ? 'object-cover'
                        : 'object-contain'
                    } transition-transform duration-700 pointer-events-none`}
                  />
                ) : customVideoObjectUrl ? (
                  <video
                    src={customVideoObjectUrl}
                    muted
                    loop
                    autoPlay
                    playsInline
                    style={{
                      transform: `scale(${project.overlays.zoomFactor}) scaleX(${
                        project.overlays.mirrorVideo ? -1 : 1
                      })`,
                    }}
                    className={`relative w-full h-full ${
                      project.overlays.frameFill === 'crop'
                        ? 'object-cover'
                        : 'object-contain'
                    } transition-transform duration-150 pointer-events-none`}
                  />
                ) : (
                  <img
                    src={project.thumbnailUrl}
                    alt={project.englishTitle}
                    referrerPolicy="no-referrer"
                    style={{
                      transform: `scale(${project.overlays.zoomFactor}) scaleX(${
                        project.overlays.mirrorVideo ? -1 : 1
                      })`,
                    }}
                    className={`relative w-full h-full ${
                      project.overlays.frameFill === 'crop'
                        ? 'object-cover'
                        : 'object-contain'
                    } transition-transform duration-150 pointer-events-none`}
                  />
                )}

                {/* Scrim for readability */}
                <div className="absolute inset-0 bg-black/35 pointer-events-none" />

                {/* 3. Interactive Watermark Blur Boxes */}
                {project.overlays.blurBoxes.map((box) => {
                  const isSelected = box.id === selectedBlurId;
                  return (
                    <div
                      key={box.id}
                      onMouseDown={(e) => {
                        e.stopPropagation();
                        setSelectedBlurId(box.id);
                        setDragState({
                          kind: 'moveBlur',
                          blurId: box.id,
                          startX: box.x,
                          startY: box.y,
                          origPos: [box.x, box.y],
                        });
                      }}
                      style={{
                        left: `${(box.x - box.w / 2) * 100}%`,
                        top: `${(box.y - box.h / 2) * 100}%`,
                        width: `${box.w * 100}%`,
                        height: `${box.h * 100}%`,
                        backdropFilter: `blur(${project.overlays.blurStrength}px)`,
                      }}
                      className={`absolute rounded cursor-move flex items-center justify-center transition-colors ${
                        isSelected
                          ? 'border-2 border-[#E8833A] bg-black/35'
                          : 'border border-dashed border-white/45 bg-black/25 hover:border-white'
                      }`}
                      title="Drag to move Watermark Blur Box"
                    >
                      <span className="text-[10px] font-mono-tabular text-white/80 px-1 truncate pointer-events-none">
                        {box.label || 'BLUR'}
                      </span>
                    </div>
                  );
                })}

                {/* Temporary rectangle while drawing a new Blur Box */}
                {tempBlurRect && (
                  <div
                    style={{
                      left: `${(tempBlurRect.x - tempBlurRect.w / 2) * 100}%`,
                      top: `${(tempBlurRect.y - tempBlurRect.h / 2) * 100}%`,
                      width: `${tempBlurRect.w * 100}%`,
                      height: `${tempBlurRect.h * 100}%`,
                      backdropFilter: 'blur(16px)',
                    }}
                    className="absolute border-2 border-[#E8833A] bg-[#E8833A]/20 rounded pointer-events-none"
                  />
                )}

                {/* 4. Draggable Myanmar Title Overlay */}
                {project.overlays.titleText.trim() && (
                  <div
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      setDragState({
                        kind: 'title',
                        startX: project.overlays.titlePos[0],
                        startY: project.overlays.titlePos[1],
                        origPos: project.overlays.titlePos,
                      });
                    }}
                    style={{
                      left: `${project.overlays.titlePos[0] * 100}%`,
                      top: `${project.overlays.titlePos[1] * 100}%`,
                      transform: 'translate(-50%, -50%)',
                      fontSize: `${Math.max(13, Math.round(project.overlays.titleSize * 0.38))}px`,
                    }}
                    className="absolute px-3.5 py-1.5 rounded bg-black/80 border border-[#D9A23A]/50 text-[#D9A23A] font-myanmar font-bold shadow-md cursor-move whitespace-nowrap hover:border-[#D9A23A]"
                    title="Drag to reposition Myanmar Title"
                  >
                    {project.overlays.titleText}
                  </div>
                )}

                {/* 5. Draggable Channel Logo Overlay (PNG or Text) */}
                {(project.overlays.logoImageDataUrl ||
                  (project.overlays.logoEnabled && project.overlays.logoTextOrUrl)) && (
                  <div
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      setDragState({
                        kind: 'logo',
                        startX: project.overlays.logoPos[0],
                        startY: project.overlays.logoPos[1],
                        origPos: project.overlays.logoPos,
                      });
                    }}
                    style={{
                      left: `${project.overlays.logoPos[0] * 100}%`,
                      top: `${project.overlays.logoPos[1] * 100}%`,
                      transform: 'translate(-50%, -50%)',
                      opacity: project.overlays.logoOpacity,
                    }}
                    className="absolute cursor-move"
                    title="Drag to reposition Logo Watermark"
                  >
                    {project.overlays.logoImageDataUrl ? (
                      <img
                        src={project.overlays.logoImageDataUrl}
                        alt="Channel Logo"
                        className="h-9 sm:h-11 w-auto object-contain drop-shadow pointer-events-none"
                      />
                    ) : (
                      <div className="px-2.5 py-1 rounded bg-black/70 border border-white/25 text-white font-mono-tabular text-xs font-semibold tracking-wider whitespace-nowrap hover:border-[#E8833A]">
                        {project.overlays.logoTextOrUrl}
                      </div>
                    )}
                  </div>
                )}

                {/* 6. Draggable Extra Text / Episode Badge Overlay */}
                {project.overlays.extraText.trim() && (
                  <div
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      setDragState({
                        kind: 'extraText',
                        startX: project.overlays.extraTextPos[0],
                        startY: project.overlays.extraTextPos[1],
                        origPos: project.overlays.extraTextPos,
                      });
                    }}
                    style={{
                      left: `${project.overlays.extraTextPos[0] * 100}%`,
                      top: `${project.overlays.extraTextPos[1] * 100}%`,
                      transform: 'translate(-50%, -50%)',
                      opacity: project.overlays.extraTextOpacity,
                      fontSize: `${Math.max(11, Math.round(project.overlays.extraTextSize * 0.42))}px`,
                    }}
                    className="absolute px-3 py-1 rounded bg-[#1F2125]/90 border border-[#E8833A]/50 text-[#E8E9EB] font-myanmar font-semibold cursor-move whitespace-nowrap hover:border-[#E8833A]"
                    title="Drag to reposition Extra Episode Text"
                  >
                    {project.overlays.extraText}
                  </div>
                )}

                {/* 7. Active Burmese Narrator Subtitle Monitor at Bottom of Canvas */}
                {currentUnit && (
                  <div className="absolute bottom-3 inset-x-4 pointer-events-none">
                    <div className="bg-black/85 border border-white/15 rounded-md px-3.5 py-2 text-center">
                      <p className="text-xs sm:text-sm text-white font-myanmar leading-relaxed">
                        {currentUnit.translation || currentUnit.source_text}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Preview Transport & Scrubber Bar */}
            <div className="space-y-3 pt-1">
              <div className="flex items-center gap-3">
                <span className="text-xs font-mono-tabular text-[#9A9EA6] w-24 shrink-0">
                  {formatShortTime(currentUnit?.video_start || 0)} /{' '}
                  {formatShortTime(totalVideoDuration)}
                </span>
                <input
                  type="range"
                  min={0}
                  max={Math.max(0, project.units.length - 1)}
                  value={activeSegmentIdx}
                  onChange={(e) => setActiveSegmentIdx(Number(e.target.value))}
                  className="w-full accent-[#E8833A]"
                />
                <span className="text-xs font-mono-tabular text-[#E8833A] w-24 text-right shrink-0">
                  {activeSegmentIdx + 1}/{project.units.length}
                </span>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() =>
                      setActiveSegmentIdx((prev) => Math.max(0, prev - 1))
                    }
                    className="studio-btn-secondary px-2.5 py-1.5 text-xs flex items-center gap-1 cursor-pointer"
                  >
                    <SkipBack className="w-3.5 h-3.5" strokeWidth={1.75} />
                    <span>Prev</span>
                  </button>

                  <button
                    onClick={() => setIsPlaying((p) => !p)}
                    className="studio-btn-primary px-3.5 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer"
                  >
                    {isPlaying ? (
                      <>
                        <Pause className="w-3.5 h-3.5" strokeWidth={1.75} />
                        <span>Pause</span>
                      </>
                    ) : (
                      <>
                        <Play className="w-3.5 h-3.5" strokeWidth={1.75} />
                        <span>Play preview</span>
                      </>
                    )}
                  </button>

                  <button
                    onClick={() =>
                      setActiveSegmentIdx((prev) =>
                        Math.min(project.units.length - 1, prev + 1)
                      )
                    }
                    className="studio-btn-secondary px-2.5 py-1.5 text-xs flex items-center gap-1 cursor-pointer"
                  >
                    <span>Next</span>
                    <SkipForward className="w-3.5 h-3.5" strokeWidth={1.75} />
                  </button>
                </div>

                {currentUnit && (
                  <button
                    onClick={() => handleSynthesizeSegmentVoice(currentUnit)}
                    disabled={isSynthesizingSegmentId === currentUnit.id}
                    className="studio-btn-secondary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <Volume2 className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
                    <span>
                      {isSynthesizingSegmentId === currentUnit.id
                        ? 'Generating...'
                        : `Speak #${String(currentUnit.id).padStart(5, '0')}`}
                    </span>
                  </button>
                )}
              </div>
            </div>
          </div>
          )}

          {/* Bottom Console: Switchable Segments Strip vs Run Logs */}
          <div className="studio-panel overflow-hidden">
            <div className="flex items-center justify-between px-4 py-2 border-b border-[#2C2F34] bg-[#1F2125]">
              <div className="flex items-center gap-1">
                <button
                  onClick={() => setActiveBottomTab('segments')}
                  className={`px-3 py-1 text-xs font-medium rounded transition-colors cursor-pointer ${
                    activeBottomTab === 'segments'
                      ? 'bg-[#E8833A] text-[#120E0B]'
                      : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                  }`}
                >
                  Timeline ({project.units.length})
                </button>
                <button
                  onClick={() => setActiveBottomTab('logs')}
                  className={`px-3 py-1 text-xs font-medium rounded transition-colors cursor-pointer ${
                    activeBottomTab === 'logs'
                      ? 'bg-[#E8833A] text-[#120E0B]'
                      : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                  }`}
                >
                  Activity ({logs.length})
                </button>
              </div>

              <span
                className="text-[11px] font-mono-tabular text-[#6B7079]"
                title="30fps Cumulative Lock · Drift ≤ 0.5 frame"
              >
                30fps sync
              </span>
            </div>

            {activeBottomTab === 'segments' ? (
              <div className="max-h-72 overflow-y-auto divide-y divide-[#2C2F34]">
                {project.units.length === 0 ? (
                  <div className="px-4 py-8 text-center text-xs text-[#6B7079]">
                    No timeline units loaded.
                  </div>
                ) : (
                  project.units.map((unit, idx) => {
                    const isActive = idx === activeSegmentIdx;
                    const winDur = Math.max(0.5, unit.video_end - unit.video_start);
                    const isFitOk =
                      unit.fitStatus
                        ? unit.fitStatus === 'OK'
                        : unit.ttsDuration <= winDur * 1.1;
                    return (
                      <div
                        key={unit.id}
                        onClick={() => setActiveSegmentIdx(idx)}
                        className={`p-3 flex items-start justify-between gap-3 cursor-pointer transition-colors ${
                          isActive ? 'bg-[#1F2125] border-l-[2px] border-l-[#E8833A]' : 'hover:bg-[#1F2125]/60'
                        }`}
                      >
                        <div className="space-y-1 flex-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2 text-xs font-mono-tabular text-[#9A9EA6]">
                            <span className="text-[#E8E9EB] font-semibold">
                              ID {String(unit.id).padStart(5, '0')}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                                isFitOk
                                  ? 'bg-[#1F2125] text-[#3FB37F] border-[#3FB37F]/40'
                                  : 'bg-[#1F2125] text-[#E5534B] border-[#E5534B]/40'
                              }`}
                            >
                              {isFitOk ? 'OK' : 'Long'}
                            </span>
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-[#1F2125] text-[#E8833A] border border-[#2C2F34]">
                              {unit.speedFactor.toFixed(2)}x
                            </span>
                            {unit.ttsRatePercent && unit.ttsRatePercent > 0 ? (
                              <span className="px-1.5 py-0.5 rounded text-[10px] bg-[#1F2125] text-[#D9A23A] border border-[#D9A23A]/40">
                                +{unit.ttsRatePercent}% TTS
                              </span>
                            ) : null}
                            <span aria-hidden="true">·</span>
                            <span>
                              {formatTimestampMs(unit.video_start)} →{' '}
                              {formatTimestampMs(unit.video_end)}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span className="text-[#9A9EA6]">
                              {winDur.toFixed(1)}s / {unit.ttsDuration}s
                            </span>
                          </div>
                          <p className="text-xs sm:text-[13px] text-[#E8E9EB] font-myanmar">
                            {unit.translation || unit.source_text}
                          </p>
                          <p className="text-xs text-[#6B7079] truncate">
                            {unit.source_text}
                          </p>
                        </div>

                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSynthesizeSegmentVoice(unit);
                          }}
                          disabled={isSynthesizingSegmentId === unit.id}
                          className="studio-btn-secondary px-2.5 py-1.5 text-xs shrink-0 cursor-pointer flex items-center gap-1"
                          title="Generate Burmese voice & auto-fit duration"
                        >
                          <Volume2 className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
                          {!isFitOk && (
                            <span className="text-[10px] font-medium">Fit</span>
                          )}
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            ) : (
              <div className="p-3 bg-[#0F1012] font-mono-tabular text-xs text-[#9A9EA6] max-h-64 overflow-y-auto space-y-1.5">
                {logs.map((line, i) => (
                  <div key={i} className="leading-relaxed">
                    {line}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* RIGHT PANE (3 cols): Production Tools & Export */}
        <div className="lg:col-span-3 studio-panel p-4 space-y-4">
          <div className="border-b border-[#2C2F34] pb-3">
            <h2 className="text-[13px] font-semibold text-[#E8E9EB]">
              Video & overlays
            </h2>
            <p className="text-xs text-[#9A9EA6] mt-0.5">
              Aspect, watermark blur, title & export
            </p>
          </div>

          {/* 1. Video Transform */}
          <div className="space-y-3">
            <h3 className="text-xs font-semibold text-[#E8E9EB]">Frame & ratio</h3>
            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] text-[#9A9EA6] mb-1">
                  Output ratio
                </label>
                <select
                  value={project.overlays.outputRatio}
                  onChange={(e) =>
                    updateOverlays({ outputRatio: e.target.value as OutputRatio })
                  }
                  className="studio-select w-full px-2.5 py-1.5 text-xs font-mono-tabular"
                >
                  <option value="16:9">16:9 (1920×1080)</option>
                  <option value="9:16">9:16 (1080×1920)</option>
                  <option value="1:1">1:1 (1080×1080)</option>
                  <option value="Original">Original</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] text-[#9A9EA6] mb-1">
                  Frame fill
                </label>
                <select
                  value={project.overlays.frameFill}
                  onChange={(e) =>
                    updateOverlays({ frameFill: e.target.value as FrameFillMode })
                  }
                  className="studio-select w-full px-2.5 py-1.5 text-xs"
                >
                  <option value="blur">Blur background</option>
                  <option value="black">Black bars</option>
                  <option value="crop">Crop to fill</option>
                </select>
              </div>
            </div>

            {/* Zoom Slider */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[#9A9EA6]">Zoom factor</span>
                <span className="font-mono-tabular text-[#E8833A]">
                  {project.overlays.zoomFactor.toFixed(2)}x
                </span>
              </div>
              <input
                type="range"
                min={1.0}
                max={1.25}
                step={0.01}
                value={project.overlays.zoomFactor}
                onChange={(e) =>
                  updateOverlays({ zoomFactor: Number(e.target.value) })
                }
                className="w-full accent-[#E8833A]"
              />
            </div>

            {/* Horizontal Mirror Flip */}
            <button
              onClick={() =>
                updateOverlays({ mirrorVideo: !project.overlays.mirrorVideo })
              }
              className={`w-full px-3 py-1.5 rounded-md border text-xs font-medium flex items-center justify-between transition-colors cursor-pointer ${
                project.overlays.mirrorVideo
                  ? 'bg-[#1F2125] border-[#E8833A] text-[#E8E9EB]'
                  : 'bg-[#0F1012] border-[#2C2F34] text-[#9A9EA6]'
              }`}
            >
              <span className="flex items-center gap-2">
                <FlipHorizontal className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
                <span>Flip horizontal</span>
              </span>
              <span className="font-mono-tabular">
                {project.overlays.mirrorVideo ? 'ON' : 'OFF'}
              </span>
            </button>
          </div>

          {/* 2. Blur Watermark Area */}
          <div className="pt-3 border-t border-[#2C2F34] space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-[#E8E9EB]">
                Watermark blur
              </h3>
              <span className="text-[11px] font-mono-tabular text-[#9A9EA6]">
                {project.overlays.blurBoxes.length} box(es)
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                onClick={() => setDrawBlurMode((prev) => !prev)}
                className={`flex-1 px-2.5 py-1.5 rounded-md text-xs font-medium border transition-colors cursor-pointer ${
                  drawBlurMode
                    ? 'bg-[#E8833A] border-[#E8833A] text-[#120E0B]'
                    : 'bg-[#1F2125] border-[#2C2F34] text-[#E8E9EB] hover:bg-[#26292D]'
                }`}
              >
                {drawBlurMode ? 'Drawing on canvas...' : '+ Draw blur box'}
              </button>

              <button
                onClick={handleDeleteSelectedBlur}
                disabled={!selectedBlurId}
                className="studio-btn-secondary px-2.5 py-1.5 disabled:opacity-40 text-xs text-[#E5534B] cursor-pointer"
                title="Delete selected blur box"
              >
                <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
              </button>
            </div>
          </div>

          {/* 3. Myanmar Title Overlay */}
          <div className="pt-3 border-t border-[#2C2F34] space-y-2">
            <h3 className="text-xs font-semibold text-[#E8E9EB]">
              Myanmar title overlay
            </h3>
            <input
              type="text"
              value={project.overlays.titleText}
              onChange={(e) => updateOverlays({ titleText: e.target.value })}
              placeholder="မြန်မာခေါင်းစဉ် ရေးပါ..."
              className="studio-input w-full px-3 py-1.5 text-xs font-myanmar"
            />
            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[#9A9EA6]">Title size</span>
                <span className="font-mono-tabular text-[#E8E9EB]">
                  {project.overlays.titleSize}px
                </span>
              </div>
              <input
                type="range"
                min={24}
                max={96}
                value={project.overlays.titleSize}
                onChange={(e) =>
                  updateOverlays({ titleSize: Number(e.target.value) })
                }
                className="w-full accent-[#E8833A]"
              />
            </div>
          </div>

          {/* 4. Episode Badge Text */}
          <div className="pt-3 border-t border-[#2C2F34] space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-[#E8E9EB]">
                Episode label
              </h3>
              <span className="text-[11px] font-myanmar text-[#E8833A]">
                {project.overlays.extraText ||
                  `အပိုင်း (${mmNumber(project.overlays.currentEpisodeIndex)})`}
              </span>
            </div>

            <input
              type="text"
              value={project.overlays.extraText}
              onChange={(e) => updateOverlays({ extraText: e.target.value })}
              placeholder="အပိုင်း (၁)"
              className="studio-input w-full px-3 py-1.5 text-xs font-myanmar"
            />

            <div className="flex flex-wrap items-center gap-1.5">
              {Array.from(
                { length: activeSeries ? activeSeries.partCount : 4 },
                (_, idx) => idx + 1
              ).map((epNum) => {
                const labelText = `အပိုင်း (${mmNumber(epNum)})`;
                const isSelected = project.overlays.extraText === labelText;
                return (
                  <button
                    key={epNum}
                    type="button"
                    onClick={() =>
                      updateOverlays({
                        currentEpisodeIndex: epNum,
                        extraText: labelText,
                      })
                    }
                    className={`px-2 py-1 rounded text-[11px] font-myanmar cursor-pointer border transition-colors ${
                      isSelected
                        ? 'bg-[#1F2125] border-[#E8833A] text-[#E8E9EB]'
                        : 'bg-[#0F1012] hover:bg-[#1F2125] border-[#2C2F34] text-[#9A9EA6] hover:text-[#E8E9EB]'
                    }`}
                  >
                    {labelText}
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => updateOverlays({ extraText: 'ဇာတ်သိမ်းပိုင်း' })}
                className={`px-2 py-1 rounded text-[11px] font-myanmar cursor-pointer border transition-colors ${
                  project.overlays.extraText === 'ဇာတ်သိမ်းပိုင်း'
                    ? 'bg-[#1F2125] border-[#E8833A] text-[#E8E9EB]'
                    : 'bg-[#0F1012] hover:bg-[#1F2125] border-[#2C2F34] text-[#9A9EA6] hover:text-[#E8E9EB]'
                }`}
              >
                ဇာတ်သိမ်းပိုင်း
              </button>
            </div>
          </div>

          {/* 5. Export Actions */}
          <div className="pt-3 border-t border-[#2C2F34] space-y-2">
            <h3 className="text-xs font-semibold text-[#E8E9EB]">
              Export & render
            </h3>
            <button
              onClick={() => setVideoModalState({ isOpen: true, mode: 'export' })}
              className="studio-btn-primary w-full px-3 py-2 text-xs flex items-center justify-center gap-2 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>Render & download MP4</span>
            </button>

            <button
              onClick={() => setVideoModalState({ isOpen: true, mode: 'veo' })}
              className="studio-btn-secondary w-full px-3 py-2 text-xs flex items-center justify-center gap-2 cursor-pointer"
            >
              <Video className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
              <span>Generate clip (Veo 3)</span>
            </button>

            <button
              onClick={handleExportSmartSyncPlan}
              className="studio-btn-secondary w-full px-3 py-2 text-xs flex items-center justify-center gap-2 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>Export sync JSON</span>
            </button>

            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={() => handleExportSrt('mm_only')}
                className="studio-btn-secondary px-2.5 py-1.5 text-xs cursor-pointer"
              >
                Myanmar .SRT
              </button>
              <button
                onClick={() => handleExportSrt('bilingual')}
                className="studio-btn-secondary px-2.5 py-1.5 text-xs cursor-pointer"
              >
                Bilingual .SRT
              </button>
            </div>
          </div>
        </div>
      </div>

      <VideoExportAndVeoModal
        isOpen={videoModalState.isOpen}
        initialMode={videoModalState.mode}
        autoStartRender={videoModalState.autoStart}
        onAutoStartConsumed={() =>
          setVideoModalState((prev) => ({ ...prev, autoStart: false }))
        }
        project={project}
        customVideoUrl={effectiveStudioVideoUrl}
        onAttachLocalVideoFile={(projectId, file) => {
          if (onAttachLocalVideoFile) {
            onAttachLocalVideoFile(projectId, file);
          } else {
            const objUrl = URL.createObjectURL(file);
            setCustomVideoObjectUrl(objUrl);
          }
          appendLog(
            `Attached source MP4 for render: ${file.name} (${(file.size / 1048576).toFixed(1)} MB)`
          );
        }}
        onClose={() =>
          setVideoModalState((prev) => ({ ...prev, isOpen: false, autoStart: false }))
        }
        onUpdateProject={onUpdateProject}
        onAttachGeneratedVeoVideo={(videoUrl, promptUsed) => {
          setCustomVideoObjectUrl(videoUrl);
          appendLog(
            `Attached Veo 3 clip to studio canvas ("${promptUsed.slice(0, 60)}...")`
          );
        }}
      />
    </div>
  );
};
