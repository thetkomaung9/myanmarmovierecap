import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  Film,
  FolderArchive,
  Image as ImageIcon,
  Layers,
  Loader2,
  Pause,
  Play,
  Plus,
  Square,
  Trash2,
} from 'lucide-react';
import { MovieRecapProject, RecapCategory, StorySeriesMeta } from '../data/recapCatalog';
import { RENDERS_UPDATED_EVENT, SavedRenderRecord, listRenders } from '../utils/renderStore';
import {
  AtomicSyncUnit,
  ExportResolution,
  StoryBible,
  StoryCameraMotion,
  StoryShotType,
  buildEpisodeMp4FileName,
  formatShortTime,
  mmNumber,
  recalculateSmartSyncUnits,
  sanitizeFileSlug,
} from '../utils/smartSyncEngine';
import {
  extractApiErrorPayload,
  extractRateLimitUrl,
  fetchWithProgress,
} from '../utils/streamApiCall';
import { renderProjectToMp4 } from '../utils/videoRenderer';
import { ExportResultPanel } from './ExportResultPanel';

interface EpisodeSeriesPanelProps {
  seriesList: StorySeriesMeta[];
  selectedSeriesId: string;
  onSelectSeries: (seriesId: string) => void;
  onUpdateSeries: (updated: StorySeriesMeta) => void;
  storyProjects: MovieRecapProject[];
  onSaveEpisodeProject: (
    project: MovieRecapProject,
    options?: { selectAsActive?: boolean }
  ) => void;
  onOpenEpisodeInEditor: (projectId: string) => void;
  onSwitchToInputTab: () => void;
}

function buildEpisodeTimingUnits(units: AtomicSyncUnit[]): AtomicSyncUnit[] {
  let cursor = 0;
  const sequenced = units.map((u, idx) => {
    const dur = Math.max(
      2.5,
      Number(u.ttsDuration) || Math.max(3.5, (u.translation || '').length / 9)
    );
    const start = Number(cursor.toFixed(2));
    const end = Number((cursor + dur).toFixed(2));
    cursor = end;
    return {
      ...u,
      id: idx + 1,
      start,
      end,
      video_start: start,
      video_end: end,
      ttsDuration: dur,
      speedFactor: 1.0,
    };
  });
  return recalculateSmartSyncUnits(sequenced, {
    edgeRatePercent: 0,
    shortPauses: true,
    maxVideoSpeed: 1.05,
    maxVideoSlow: 1.0,
    recapMode: false,
  });
}

function buildFallbackSceneCardDataUrl(
  episodeNumber: number,
  sceneNumber: number,
  title: string,
  narrationPreview: string,
  ratio: '16:9' | '9:16'
): string {
  const width = ratio === '9:16' ? 720 : 1280;
  const height = ratio === '9:16' ? 1280 : 720;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const palettes = [
    ['#0F172A', '#1E3A8A', '#60A5FA'],
    ['#1E1B4B', '#581C87', '#F59E0B'],
    ['#064E3B', '#0F766E', '#34D399'],
    ['#3B0764', '#831843', '#FB7185'],
    ['#172554', '#0F172A', '#38BDF8'],
  ];
  const [c1, c2, accent] = palettes[(episodeNumber + sceneNumber - 1) % palettes.length];
  const grad = ctx.createLinearGradient(0, 0, width, height);
  grad.addColorStop(0, c1);
  grad.addColorStop(0.65, c2);
  grad.addColorStop(1, '#080B12');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  ctx.strokeStyle = `${accent}55`;
  ctx.lineWidth = 4;
  ctx.strokeRect(28, 28, width - 56, height - 56);

  ctx.fillStyle = accent;
  ctx.font = `700 ${Math.round(Math.min(width, height) * 0.028)}px "JetBrains Mono", monospace`;
  ctx.textAlign = 'center';
  ctx.fillText(
    `EP ${String(episodeNumber).padStart(2, '0')} · SCENE ${String(sceneNumber).padStart(2, '0')}`,
    width / 2,
    height * 0.36
  );

  ctx.fillStyle = '#FFFFFF';
  ctx.font = `700 ${Math.round(Math.min(width, height) * 0.042)}px "Noto Sans Myanmar", sans-serif`;
  ctx.fillText(title || 'Story Episode', width / 2, height * 0.46, width * 0.82);

  ctx.fillStyle = '#CBD5E1';
  ctx.font = `500 ${Math.round(Math.min(width, height) * 0.025)}px "Noto Sans Myanmar", sans-serif`;
  ctx.fillText(narrationPreview.slice(0, 64), width / 2, height * 0.56, width * 0.82);

  return canvas.toDataURL('image/png');
}

export const EpisodeSeriesPanel: React.FC<EpisodeSeriesPanelProps> = ({
  seriesList,
  selectedSeriesId,
  onSelectSeries,
  onUpdateSeries,
  storyProjects,
  onSaveEpisodeProject,
  onOpenEpisodeInEditor,
  onSwitchToInputTab,
}) => {
  const activeSeries = useMemo(
    () =>
      seriesList.find((s) => s.id === selectedSeriesId) || seriesList[0] || null,
    [seriesList, selectedSeriesId]
  );

  const episodes = useMemo(() => {
    if (!activeSeries) return [];
    return storyProjects
      .filter((p) => p.seriesId === activeSeries.id)
      .sort((a, b) => (a.episodeNumber || 1) - (b.episodeNumber || 1));
  }, [activeSeries, storyProjects]);

  const [exportResolution, setExportResolution] =
    useState<ExportResolution>('1080p');
  const [bibleExpanded, setBibleExpanded] = useState<boolean>(false);
  const [bibleDraft, setBibleDraft] = useState<StoryBible>(
    activeSeries?.storyBible || {
      characters: [],
      locations: [],
      era: '',
      globalStyleLine: '',
      summary: '',
    }
  );

  const [episodeRendersMap, setEpisodeRendersMap] = useState<
    Record<string, SavedRenderRecord | null>
  >({});
  const [epBusyMap, setEpBusyMap] = useState<Record<string, string>>({});
  const [epErrorMap, setEpErrorMap] = useState<
    Record<string, { message: string; rateLimitUrl?: string }>
  >({});

  const [batchStoryboardState, setBatchStoryboardState] = useState<{
    running: boolean;
    done: number;
    total: number;
    stage: string;
  }>({ running: false, done: 0, total: 0, stage: '' });

  const [renderQueueState, setRenderQueueState] = useState<{
    running: boolean;
    paused: boolean;
    currentEpNum: number;
    doneCount: number;
    totalCount: number;
    stage: string;
    percent: number;
    etaText: string;
  }>({
    running: false,
    paused: false,
    currentEpNum: 0,
    doneCount: 0,
    totalCount: 0,
    stage: '',
    percent: 0,
    etaText: '',
  });

  const [isZippingAll, setIsZippingAll] = useState<boolean>(false);

  const cancelBatchRef = useRef<boolean>(false);
  const pauseQueueRef = useRef<boolean>(false);
  const cancelQueueRef = useRef<boolean>(false);

  useEffect(() => {
    if (activeSeries) {
      setBibleDraft(
        activeSeries.storyBible || {
          characters: [],
          locations: [],
          era: '',
          globalStyleLine: '',
          summary: '',
        }
      );
    }
  }, [activeSeries?.id, activeSeries?.storyBible]);

  const refreshEpisodeRenders = useCallback(async () => {
    if (episodes.length === 0) {
      setEpisodeRendersMap({});
      return;
    }
    const entries = await Promise.all(
      episodes.map(async (ep) => {
        const list = await listRenders(ep.id);
        return [ep.id, list[0] || null] as const;
      })
    );
    const map: Record<string, SavedRenderRecord | null> = {};
    for (const [id, rec] of entries) {
      map[id] = rec;
    }
    setEpisodeRendersMap(map);
  }, [episodes]);

  useEffect(() => {
    void refreshEpisodeRenders();
    const onUpdated = () => {
      void refreshEpisodeRenders();
    };
    window.addEventListener(RENDERS_UPDATED_EVENT, onUpdated);
    return () => {
      window.removeEventListener(RENDERS_UPDATED_EVENT, onUpdated);
    };
  }, [refreshEpisodeRenders]);

  const waitIfQueuePaused = async () => {
    while (pauseQueueRef.current && !cancelQueueRef.current) {
      await new Promise((r) => window.setTimeout(r, 350));
    }
  };

  // Sync ONE shared Story Bible across series + all episodes
  const handleSyncSharedBible = (nextBible: StoryBible = bibleDraft) => {
    if (!activeSeries) return;
    const updatedSeries: StorySeriesMeta = {
      ...activeSeries,
      storyBible: nextBible,
    };
    onUpdateSeries(updatedSeries);

    episodes.forEach((ep) => {
      const updatedUnits = ep.units.map((u) => {
        const presentChars = nextBible.characters.filter((c) =>
          (u.charactersPresent || []).some(
            (name) => name.toLowerCase() === c.name.toLowerCase()
          )
        );
        const charClause = presentChars
          .map((c) => `${c.name} (${c.age}, ${c.visualDescription})`)
          .join('; ');
        const basePrompt = String(u.imagePrompt || u.source_text || '').trim();
        const rebuiltPrompt = `${
          nextBible.globalStyleLine ? `${nextBible.globalStyleLine}. ` : ''
        }${charClause ? `Characters: ${charClause}. ` : ''}${basePrompt}`;
        return {
          ...u,
          imagePrompt: rebuiltPrompt.slice(0, 1200),
        };
      });

      const updatedEp: MovieRecapProject = {
        ...ep,
        storyBible: nextBible,
        storyContext: {
          ...ep.storyContext,
          characters: nextBible.characters.map(
            (c) => `${c.name} (${c.age}): ${c.visualDescription}`
          ),
          places: nextBible.locations,
          terms: [nextBible.era, nextBible.globalStyleLine].filter(Boolean),
          name_consistency: nextBible.characters.map((c) => c.name),
        },
        units: updatedUnits,
      };
      onSaveEpisodeProject(updatedEp, { selectAsActive: false });
    });
  };

  // Generate storyboard for a single episode using the shared series Story Bible
  const generateEpisodeStoryboard = async (
    ep: MovieRecapProject,
    sharedBibleOverride?: StoryBible
  ): Promise<{ updatedEp: MovieRecapProject; nextSharedBible: StoryBible }> => {
    if (!activeSeries) {
      throw new Error('No active series selected.');
    }

    const cleanText = (ep.storyRawText || '').trim();
    if (cleanText.length < 10) {
      throw new Error('Episode source text is empty.');
    }

    const activeBible = sharedBibleOverride || activeSeries.storyBible;
    const hasSeedChars = (activeBible?.characters?.length || 0) > 0;

    setEpErrorMap((prev) => {
      const copy = { ...prev };
      delete copy[ep.id];
      return copy;
    });
    setEpBusyMap((prev) => ({
      ...prev,
      [ep.id]: `Generating storyboard (EP ${ep.episodeNumber || 1})...`,
    }));

    try {
      const data = await fetchWithProgress<{
        englishTitle?: string;
        myanmarTitle?: string;
        category?: RecapCategory;
        myanmarCategory?: string;
        detectedLanguage?: 'Burmese' | 'English' | 'Other';
        storyBible: StoryBible;
        scenes?: Array<{
          id: number;
          burmeseNarration: string;
          sourceExcerpt: string;
          charactersPresent: string[];
          shotType: StoryShotType;
          motion: StoryCameraMotion;
          imagePrompt: string;
          estimatedSeconds: number;
        }>;
      }>(
        '/api/story/storyboard',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            storyText: cleanText,
            titleHint: ep.englishTitle,
            targetMinutes:
              ep.targetRecapMinutes || activeSeries.minutesPerEpisode || 3,
            adaptMode: ep.storyAdaptMode || activeSeries.adaptMode || 'adapt',
            stylePreset:
              ep.storyStylePreset ||
              activeSeries.stylePreset ||
              'watercolor_storybook',
            customStyleText:
              ep.storyCustomStyle || activeSeries.customStyleText || '',
            aspectRatio: ep.overlays.outputRatio === '9:16' ? '9:16' : '16:9',
            sharedStoryBible: hasSeedChars ? activeBible : undefined,
            episodeInfo: {
              seriesTitle: activeSeries.titleEn || activeSeries.titleMm,
              episodeNumber: ep.episodeNumber || 1,
              totalEpisodes:
                ep.totalEpisodes || activeSeries.episodeCount || episodes.length,
              summary: ep.episodeSummary || '',
            },
          }),
        },
        (msg) => {
          setEpBusyMap((prev) => ({
            ...prev,
            [ep.id]: msg,
          }));
        }
      );

      const returnedBible: StoryBible = data.storyBible || activeBible;
      // Merge new characters into the shared series Story Bible while preserving locked visual descriptions
      const mergedChars = [...(activeBible?.characters || [])];
      const existingNames = new Set(
        mergedChars.map((c) => c.name.trim().toLowerCase())
      );
      for (const rc of returnedBible.characters || []) {
        const key = rc.name.trim().toLowerCase();
        if (key && !existingNames.has(key)) {
          existingNames.add(key);
          mergedChars.push(rc);
        }
      }
      const nextSharedBible: StoryBible = {
        characters: mergedChars,
        locations: Array.from(
          new Set([
            ...(activeBible?.locations || []),
            ...(returnedBible.locations || []),
          ])
        ),
        era: activeBible?.era || returnedBible.era || '',
        globalStyleLine:
          activeBible?.globalStyleLine || returnedBible.globalStyleLine || '',
        summary: activeBible?.summary || returnedBible.summary || '',
      };

      const rawScenes = Array.isArray(data.scenes) ? data.scenes : [];
      const builtUnits = buildEpisodeTimingUnits(
        rawScenes.map((s, idx) => ({
          id: idx + 1,
          start: 0,
          end: s.estimatedSeconds || 6,
          video_start: 0,
          video_end: s.estimatedSeconds || 6,
          source_text: s.sourceExcerpt || `Scene ${idx + 1}`,
          translation: s.burmeseNarration,
          ttsDuration: Math.max(3, Number(s.estimatedSeconds) || 6),
          speedFactor: 1.0,
          frameCount30fps: Math.round((s.estimatedSeconds || 6) * 30),
          syncDriftMs: 0,
          syncAction: 'EXACT_LOCK',
          auditStatus: 'VERIFIED',
          imagePrompt: s.imagePrompt,
          shotType: s.shotType,
          motion: s.motion,
          charactersPresent: s.charactersPresent || [],
          imageStatus: 'idle',
        }))
      );

      const totalSec =
        builtUnits.length > 0 ? builtUnits[builtUnits.length - 1].video_end : 0;
      const validCategories: RecapCategory[] = [
        'Sci-Fi & Thriller',
        'Horror & Mystery',
        'Crime & Heist',
        'K-Drama Suspense',
        'Survival & Disaster',
      ];
      const cat: RecapCategory =
        data.category && validCategories.includes(data.category)
          ? data.category
          : ep.category;

      const epNum = Math.max(1, ep.episodeNumber || 1);
      const totalEps = Math.max(
        epNum,
        ep.totalEpisodes || activeSeries.episodeCount || episodes.length
      );

      const updatedEp: MovieRecapProject = {
        ...ep,
        category: cat,
        myanmarCategory: data.myanmarCategory || ep.myanmarCategory,
        sourceDurationMinutes: Number(Math.max(0.1, totalSec / 60).toFixed(2)),
        recapDurationMinutes: Number(Math.max(0.1, totalSec / 60).toFixed(2)),
        storyBible: nextSharedBible,
        storyContext: {
          characters: nextSharedBible.characters.map(
            (c) => `${c.name} (${c.age}): ${c.visualDescription}`
          ),
          relationships: [],
          places: nextSharedBible.locations,
          terms: [nextSharedBible.era, nextSharedBible.globalStyleLine].filter(
            Boolean
          ),
          plot_state: [ep.episodeSummary || nextSharedBible.summary || 'Episode'],
          name_consistency: nextSharedBible.characters.map((c) => c.name),
          unresolved: [],
        },
        overlays: {
          ...ep.overlays,
          extraText: ep.overlays.extraText?.trim() || `အပိုင်း (${mmNumber(epNum)})`,
          introCardEnabled: true,
          outroCardEnabled: true,
          outroSubscribeText:
            ep.overlays.outroSubscribeText?.trim() ||
            (epNum >= totalEps ? 'ဇာတ်သိမ်းပိုင်း' : 'နောက်အပိုင်း ဆက်ကြည့်ပါ'),
        },
        units: builtUnits,
      };

      onUpdateSeries({
        ...activeSeries,
        storyBible: nextSharedBible,
      });
      setBibleDraft(nextSharedBible);
      onSaveEpisodeProject(updatedEp, { selectAsActive: false });
      return { updatedEp, nextSharedBible };
    } catch (err: unknown) {
      const payload = extractApiErrorPayload(err);
      const msg =
        err instanceof Error ? err.message : 'Storyboard generation failed.';
      setEpErrorMap((prev) => ({
        ...prev,
        [ep.id]: {
          message:
            typeof payload?.error === 'string' ? payload.error : msg,
          rateLimitUrl: extractRateLimitUrl(payload, msg),
        },
      }));
      throw err;
    } finally {
      setEpBusyMap((prev) => {
        const copy = { ...prev };
        delete copy[ep.id];
        return copy;
      });
    }
  };

  // Optional AI illustration generation for a single episode right from the card
  const handleGenerateEpisodeAiImages = async (ep: MovieRecapProject) => {
    if (ep.units.length === 0 || epBusyMap[ep.id]) return;
    const ratio: '16:9' | '9:16' =
      ep.overlays.outputRatio === '9:16' ? '9:16' : '16:9';
    const bible = ep.storyBible || activeSeries?.storyBible;
    const working = [...ep.units];
    const charRefMap = new Map<string, string>();
    working.forEach((s) => {
      if (s.imageStatus === 'done' && s.imageUrl) {
        (s.charactersPresent || []).forEach((cn) => {
          if (!charRefMap.has(cn.toLowerCase())) {
            charRefMap.set(cn.toLowerCase(), s.imageUrl!);
          }
        });
      }
    });

    setEpErrorMap((prev) => {
      const copy = { ...prev };
      delete copy[ep.id];
      return copy;
    });

    for (let i = 0; i < working.length; i++) {
      const sc = working[i];
      if (sc.imageStatus === 'done' && sc.imageUrl) continue;
      setEpBusyMap((prev) => ({
        ...prev,
        [ep.id]: `Generating AI scene image ${i + 1}/${working.length}...`,
      }));
      let refImg: string | undefined;
      for (const cn of sc.charactersPresent || []) {
        const found = charRefMap.get(cn.toLowerCase());
        if (found) {
          refImg = found;
          break;
        }
      }
      const charDescriptions = (bible?.characters || [])
        .filter((c) =>
          (sc.charactersPresent || []).some(
            (n) => n.toLowerCase() === c.name.toLowerCase()
          )
        )
        .map((c) => `${c.name} (${c.age}): ${c.visualDescription}`);

      try {
        const data = await fetchWithProgress<{ imageDataUrl?: string }>(
          '/api/story/generate-image',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              prompt:
                sc.imagePrompt ||
                `${bible?.globalStyleLine || ''}. ${sc.source_text || sc.translation}`,
              aspectRatio: ratio,
              styleLine: bible?.globalStyleLine || '',
              referenceImageDataUrl: refImg,
              characterDescriptions: charDescriptions,
            }),
          },
          (msg) =>
            setEpBusyMap((prev) => ({
              ...prev,
              [ep.id]: `Scene ${i + 1}/${working.length}: ${msg}`,
            }))
        );
        if (data.imageDataUrl) {
          working[i] = {
            ...sc,
            imageUrl: String(data.imageDataUrl),
            imageStatus: 'done',
          };
          (sc.charactersPresent || []).forEach((cn) => {
            if (!charRefMap.has(cn.toLowerCase())) {
              charRefMap.set(cn.toLowerCase(), String(data.imageDataUrl));
            }
          });
        }
      } catch (err: unknown) {
        const payload = extractApiErrorPayload(err);
        const msg = err instanceof Error ? err.message : 'Image generation error';
        if (payload?.code === 'DAILY_QUOTA_EXCEEDED') {
          setEpErrorMap((prev) => ({
            ...prev,
            [ep.id]: {
              message: msg,
              rateLimitUrl: extractRateLimitUrl(payload, msg),
            },
          }));
          break;
        }
      }
    }

    const firstImg = working.find((u) => u.imageUrl)?.imageUrl || ep.thumbnailUrl;
    onSaveEpisodeProject(
      { ...ep, thumbnailUrl: firstImg, units: working },
      { selectAsActive: false }
    );
    setEpBusyMap((prev) => {
      const copy = { ...prev };
      delete copy[ep.id];
      return copy;
    });
  };

  // Render a single episode (generates storyboard if missing + ensures visuals + TTS + 30fps MP4)
  const renderSingleEpisode = async (
    epInput: MovieRecapProject,
    options?: {
      sharedBible?: StoryBible;
      shouldCancel?: () => boolean;
      onQueueProgress?: (pct: number, stage: string, etaText: string) => void;
    }
  ): Promise<{
    renderedProject: MovieRecapProject;
    nextSharedBible: StoryBible;
  }> => {
    let ep = epInput;
    let currentBible =
      options?.sharedBible || ep.storyBible || activeSeries?.storyBible || bibleDraft;

    if (ep.units.length === 0) {
      const sbRes = await generateEpisodeStoryboard(ep, currentBible);
      ep = sbRes.updatedEp;
      currentBible = sbRes.nextSharedBible;
    }

    // Ensure every scene has a visual (either AI image or styled fallback card) so video never renders blank
    const ratio: '16:9' | '9:16' =
      ep.overlays.outputRatio === '9:16' ? '9:16' : '16:9';
    let visualsPopulated = false;
    const unitsWithVisuals = ep.units.map((u, idx) => {
      if (u.imageUrl || u.veoClipUrl) return u;
      visualsPopulated = true;
      const cardUrl = buildFallbackSceneCardDataUrl(
        ep.episodeNumber || 1,
        idx + 1,
        ep.myanmarTitle || ep.englishTitle,
        u.translation || u.source_text,
        ratio
      );
      return {
        ...u,
        imageUrl: cardUrl,
        imageStatus: 'placeholder' as const,
      };
    });

    if (visualsPopulated) {
      ep = {
        ...ep,
        thumbnailUrl:
          ep.thumbnailUrl || unitsWithVisuals.find((u) => u.imageUrl)?.imageUrl || '',
        units: unitsWithVisuals,
      };
      onSaveEpisodeProject(ep, { selectAsActive: false });
    }

    setEpErrorMap((prev) => {
      const copy = { ...prev };
      delete copy[ep.id];
      return copy;
    });

    const epNum = Math.max(1, ep.episodeNumber || 1);
    const totalEps = Math.max(
      epNum,
      ep.totalEpisodes || activeSeries?.episodeCount || episodes.length
    );

    const renderRes = await renderProjectToMp4({
      project: ep,
      exportResolution,
      exportOutputRatio: ratio,
      subtitleSize: ep.overlays.subtitleSize || 'M',
      subtitleStyle: ep.overlays.subtitleStyle || 'outline',
      showTitleBanner: true,
      logoCorner: ep.overlays.logoCorner || 'top-right',
      logoImageDataUrl: ep.overlays.logoImageDataUrl,
      introCardEnabled: true,
      outroCardEnabled: true,
      outroSubscribeText:
        ep.overlays.outroSubscribeText?.trim() ||
        (epNum >= totalEps ? 'ဇာတ်သိမ်းပိုင်း' : 'နောက်အပိုင်း ဆက်ကြည့်ပါ'),
      duckOriginalAudio: true,
      bgmVolumePercent: ep.overlays.bgmVolumePercent ?? 18,
      bgmFadeEnabled: ep.overlays.bgmFadeEnabled ?? true,
      burnSubtitles: true,
      includeAutoTtsBeforeRender: true,
      exportDurationPerUnitCap: 'full',
      shouldCancel: options?.shouldCancel || (() => false),
      onProgress: ({ percent, stage, etaText }) => {
        setEpBusyMap((prev) => ({
          ...prev,
          [ep.id]: `${percent}% · ${stage}`,
        }));
        options?.onQueueProgress?.(percent, stage, etaText);
      },
      onProjectUpdated: (updated) => {
        onSaveEpisodeProject(updated, { selectAsActive: false });
      },
      onRateLimitError: (msg, url) => {
        setEpErrorMap((prev) => ({
          ...prev,
          [ep.id]: { message: msg, rateLimitUrl: url },
        }));
      },
    });

    onSaveEpisodeProject(renderRes.updatedProject, { selectAsActive: false });
    await refreshEpisodeRenders();

    setEpBusyMap((prev) => {
      const copy = { ...prev };
      delete copy[ep.id];
      return copy;
    });

    return {
      renderedProject: renderRes.updatedProject,
      nextSharedBible: currentBible,
    };
  };

  const handleGenerateAllStoryboards = async () => {
    if (!activeSeries || episodes.length === 0 || batchStoryboardState.running) {
      return;
    }
    const pending = episodes.filter((ep) => ep.units.length === 0);
    const targets = pending.length > 0 ? pending : episodes;

    cancelBatchRef.current = false;
    setBatchStoryboardState({
      running: true,
      done: 0,
      total: targets.length,
      stage: `Generating ${targets.length} episode storyboards sequentially...`,
    });

    let sharedBibleCursor: StoryBible = activeSeries.storyBible;
    let doneCount = 0;

    for (const ep of targets) {
      if (cancelBatchRef.current) break;
      setBatchStoryboardState({
        running: true,
        done: doneCount,
        total: targets.length,
        stage: `Generating Storyboard for Episode ${ep.episodeNumber || 1}/${episodes.length}...`,
      });

      try {
        const res = await generateEpisodeStoryboard(ep, sharedBibleCursor);
        sharedBibleCursor = res.nextSharedBible;
      } catch {
        // Continue to next episode even if one fails
      }
      doneCount++;
      setBatchStoryboardState({
        running: true,
        done: doneCount,
        total: targets.length,
        stage: `Completed ${doneCount}/${targets.length} storyboards`,
      });
    }

    setBatchStoryboardState((prev) => ({
      ...prev,
      running: false,
      stage: cancelBatchRef.current
        ? 'Batch storyboard generation cancelled.'
        : `Generated ${doneCount}/${targets.length} episode storyboards.`,
    }));
  };

  const handleRenderAllEpisodes = async () => {
    if (
      !activeSeries ||
      episodes.length === 0 ||
      renderQueueState.running
    ) {
      return;
    }

    cancelQueueRef.current = false;
    pauseQueueRef.current = false;

    setRenderQueueState({
      running: true,
      paused: false,
      currentEpNum: episodes[0]?.episodeNumber || 1,
      doneCount: 0,
      totalCount: episodes.length,
      stage: 'Starting sequential episode render queue...',
      percent: 1,
      etaText: 'Estimating...',
    });

    let sharedBibleCursor: StoryBible = activeSeries.storyBible;
    let completed = 0;
    let failedCount = 0;

    for (let idx = 0; idx < episodes.length; idx++) {
      await waitIfQueuePaused();
      if (cancelQueueRef.current) break;

      const ep = episodes[idx];
      const epNum = ep.episodeNumber || idx + 1;

      setRenderQueueState((prev) => ({
        ...prev,
        currentEpNum: epNum,
        doneCount: completed,
        stage: `Episode ${epNum}/${episodes.length} · Preparing...`,
        percent: Math.round((completed / episodes.length) * 100),
      }));

      try {
        const res = await renderSingleEpisode(ep, {
          sharedBible: sharedBibleCursor,
          shouldCancel: () => cancelQueueRef.current,
          onQueueProgress: (epPct, epStage, etaText) => {
            const overallPct = Math.round(
              ((completed + epPct / 100) / episodes.length) * 100
            );
            setRenderQueueState((prev) => ({
              ...prev,
              currentEpNum: epNum,
              percent: overallPct,
              stage: `Episode ${epNum}/${episodes.length} · ${epStage}`,
              etaText,
            }));
          },
        });
        sharedBibleCursor = res.nextSharedBible;
      } catch (err: unknown) {
        failedCount++;
        const msg =
          err instanceof Error ? err.message : 'Episode render failed.';
        setEpErrorMap((prev) => ({
          ...prev,
          [ep.id]: { message: msg },
        }));
        setEpBusyMap((prev) => {
          const copy = { ...prev };
          delete copy[ep.id];
          return copy;
        });
        // Continue on failure unless user explicitly cancelled the queue
        if (cancelQueueRef.current) break;
      }

      completed++;
    }

    setRenderQueueState((prev) => ({
      ...prev,
      running: false,
      paused: false,
      doneCount: completed,
      percent: cancelQueueRef.current ? prev.percent : 100,
      stage: cancelQueueRef.current
        ? `Render queue cancelled at ${completed}/${episodes.length}.`
        : failedCount > 0
        ? `Finished queue (${completed - failedCount}/${episodes.length} succeeded, ${failedCount} failed).`
        : `All ${episodes.length} episodes rendered & saved!`,
      etaText: '',
    }));
  };

  const handleDownloadAllZip = async () => {
    if (!activeSeries || episodes.length === 0 || isZippingAll) return;
    setIsZippingAll(true);
    try {
      const zip = new JSZip();
      let addedCount = 0;

      for (const ep of episodes) {
        const renders = await listRenders(ep.id);
        const latest = renders[0];
        if (!latest || !latest.blob) continue;

        const expectedName =
          latest.fileName ||
          buildEpisodeMp4FileName({
            seriesTitle: activeSeries.titleEn || activeSeries.titleMm,
            episodeNumber: ep.episodeNumber || 1,
            episodeTitle: ep.englishTitle || ep.myanmarTitle,
          });
        zip.file(expectedName, latest.blob);
        if (latest.srtText) {
          zip.file(
            latest.srtFileName || expectedName.replace(/\.mp4$/i, '.srt'),
            latest.srtText
          );
        }
        addedCount++;
      }

      if (addedCount === 0) return;

      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(zipBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${sanitizeFileSlug(
        activeSeries.titleEn || activeSeries.titleMm,
        'series'
      )}_episodes.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    } finally {
      setIsZippingAll(false);
    }
  };

  const renderedCount = episodes.filter((ep) => Boolean(episodeRendersMap[ep.id])).length;
  const storyboardedCount = episodes.filter((ep) => ep.units.length > 0).length;

  return (
    <div className="space-y-4 text-[13px]">
      {!activeSeries ? (
        <div className="studio-panel p-8 text-center space-y-3">
          <Layers className="w-5 h-5 text-[#6B7079] mx-auto" strokeWidth={1.75} />
          <p className="text-xs text-[#9A9EA6]">
            No episode series created yet. Upload a story and split it into episodes to get started.
          </p>
          <button
            type="button"
            onClick={onSwitchToInputTab}
            className="studio-btn-primary px-3.5 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer"
          >
            <BookOpen className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span>Open source editor</span>
          </button>
        </div>
      ) : (
        <>
          {/* Series Header & Toolbar */}
          <section className="studio-panel p-4 space-y-3">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-baseline gap-2">
                  <h2 className="text-[16px] font-semibold text-[#E8E9EB] font-myanmar truncate">
                    {activeSeries.titleEn || activeSeries.titleMm}
                  </h2>
                  {activeSeries.titleMm &&
                    activeSeries.titleMm !== activeSeries.titleEn && (
                      <span className="text-xs text-[#6B7079] font-myanmar truncate">
                        {activeSeries.titleMm}
                      </span>
                    )}
                </div>

                <div className="text-xs text-[#9A9EA6] font-mono-tabular">
                  {episodes.length} episodes · {activeSeries.minutesPerEpisode} min each ·{' '}
                  {activeSeries.outputRatio} ·{' '}
                  {activeSeries.voicePersona.includes('Nilar') ? 'Nilar' : 'Thiha'}
                  {activeSeries.sourcePageCount
                    ? ` · ${activeSeries.sourcePageCount} pages`
                    : ''}
                  {activeSeries.sourceCharCount
                    ? ` · ${activeSeries.sourceCharCount.toLocaleString()} chars`
                    : ''}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {seriesList.length > 1 && (
                  <select
                    value={activeSeries.id}
                    onChange={(e) => onSelectSeries(e.target.value)}
                    className="studio-select max-w-[200px]"
                    aria-label="Select series"
                  >
                    {seriesList.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.titleEn || s.titleMm} ({s.episodeCount} ep)
                      </option>
                    ))}
                  </select>
                )}

                {/* 1080p / 720p segmented control */}
                <div
                  role="group"
                  aria-label="Series export resolution"
                  className="inline-flex items-center bg-[#0F1012] border border-[#2C2F34] rounded-[6px] p-0.5"
                >
                  {(['1080p', '720p'] as ExportResolution[]).map((res) => (
                    <button
                      key={res}
                      type="button"
                      disabled={renderQueueState.running}
                      onClick={() => setExportResolution(res)}
                      className={`px-2.5 py-1 rounded-[4px] text-xs font-mono-tabular cursor-pointer disabled:opacity-50 transition-colors ${
                        exportResolution === res
                          ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                          : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                      }`}
                    >
                      {res}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={handleGenerateAllStoryboards}
                  disabled={
                    batchStoryboardState.running || renderQueueState.running
                  }
                  className="studio-btn-secondary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {batchStoryboardState.running ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#E8833A]" strokeWidth={1.75} />
                  ) : (
                    <Film className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
                  )}
                  <span>
                    Generate all storyboards ({storyboardedCount}/{episodes.length})
                  </span>
                </button>

                <button
                  type="button"
                  onClick={handleRenderAllEpisodes}
                  disabled={
                    renderQueueState.running || batchStoryboardState.running
                  }
                  className="studio-btn-secondary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {renderQueueState.running ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#3FB37F]" strokeWidth={1.75} />
                  ) : (
                    <Film className="w-3.5 h-3.5 text-[#3FB37F]" strokeWidth={1.75} />
                  )}
                  <span>
                    Render all ({renderedCount}/{episodes.length})
                  </span>
                </button>

                <button
                  type="button"
                  onClick={handleDownloadAllZip}
                  disabled={renderedCount === 0 || isZippingAll}
                  className="studio-btn-primary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                >
                  {isZippingAll ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.75} />
                  ) : (
                    <FolderArchive className="w-3.5 h-3.5" strokeWidth={1.75} />
                  )}
                  <span>Download all ZIP</span>
                </button>
              </div>
            </div>

            {/* Batch Storyboard Progress */}
            {(batchStoryboardState.running || batchStoryboardState.stage) && (
              <div className="p-2.5 rounded-[6px] bg-[#0F1012] border border-[#2C2F34] space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#9A9EA6]">
                  <span className="text-[#E8833A]">{batchStoryboardState.stage}</span>
                  <div className="flex items-center gap-2 font-mono-tabular">
                    <span>
                      {batchStoryboardState.done}/{batchStoryboardState.total}
                    </span>
                    {batchStoryboardState.running && (
                      <button
                        type="button"
                        onClick={() => {
                          cancelBatchRef.current = true;
                        }}
                        className="studio-btn-secondary px-2 py-0.5 text-[11px] text-[#E5534B] cursor-pointer"
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </div>
                {batchStoryboardState.total > 0 && (
                  <div className="w-full h-1 bg-[#26292D] rounded-full overflow-hidden">
                    <div
                      style={{
                        width: `${Math.round(
                          (batchStoryboardState.done /
                            Math.max(1, batchStoryboardState.total)) *
                            100
                        )}%`,
                      }}
                      className="h-full bg-[#E8833A] transition-all"
                    />
                  </div>
                )}
              </div>
            )}

            {/* Sequential Render Queue Progress + Pause / Resume / Cancel */}
            {(renderQueueState.running || renderQueueState.stage) && (
              <div className="p-3 rounded-[6px] bg-[#0F1012] border border-[#2C2F34] space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="text-[#E8E9EB] font-medium truncate">
                    {renderQueueState.paused
                      ? `Paused at Episode ${renderQueueState.currentEpNum}/${renderQueueState.totalCount}`
                      : renderQueueState.stage}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {renderQueueState.etaText && (
                      <span className="text-[11px] text-[#6B7079] font-mono-tabular">
                        {renderQueueState.etaText}
                      </span>
                    )}
                    <span className="text-[11px] font-mono-tabular text-[#E8E9EB]">
                      {renderQueueState.percent}%
                    </span>

                    {renderQueueState.running && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            const nextPaused = !pauseQueueRef.current;
                            pauseQueueRef.current = nextPaused;
                            setRenderQueueState((prev) => ({
                              ...prev,
                              paused: nextPaused,
                            }));
                          }}
                          className="studio-btn-secondary px-2 py-1 text-xs flex items-center gap-1 cursor-pointer"
                        >
                          {renderQueueState.paused ? (
                            <>
                              <Play className="w-3 h-3 text-[#3FB37F]" />
                              <span>Resume</span>
                            </>
                          ) : (
                            <>
                              <Pause className="w-3 h-3 text-[#D9A23A]" />
                              <span>Pause</span>
                            </>
                          )}
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            cancelQueueRef.current = true;
                            pauseQueueRef.current = false;
                          }}
                          className="studio-btn-secondary px-2 py-1 text-xs text-[#E5534B] flex items-center gap-1 cursor-pointer"
                        >
                          <Square className="w-3 h-3" />
                          <span>Cancel</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <div className="w-full h-1 bg-[#26292D] rounded-full overflow-hidden">
                  <div
                    style={{ width: `${renderQueueState.percent}%` }}
                    className={`h-full transition-all duration-200 ${
                      renderQueueState.paused ? 'bg-[#D9A23A]' : 'bg-[#E8833A]'
                    }`}
                  />
                </div>
              </div>
            )}
          </section>

          {/* Shared Story Bible (Collapsible Panel) */}
          <section className="studio-panel overflow-hidden">
            <button
              type="button"
              onClick={() => setBibleExpanded((prev) => !prev)}
              className="w-full px-4 py-2.5 bg-[#1F2125] flex items-center justify-between gap-3 text-left cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0">
                {bibleExpanded ? (
                  <ChevronUp className="w-4 h-4 text-[#9A9EA6] shrink-0" />
                ) : (
                  <ChevronDown className="w-4 h-4 text-[#9A9EA6] shrink-0" />
                )}
                <span className="text-xs font-semibold text-[#E8E9EB]">
                  Shared story bible
                </span>
                <span className="text-[11px] font-mono-tabular text-[#6B7079] truncate">
                  {bibleDraft.characters.length} characters · shared across {episodes.length} episodes
                </span>
              </div>
              <span className="text-[11px] text-[#6B7079] hidden sm:inline">
                {bibleExpanded ? 'Hide' : 'Edit characters & style'}
              </span>
            </button>

            {bibleExpanded && (
              <div className="p-4 border-t border-[#2C2F34] space-y-3">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div className="md:col-span-2">
                    <label className="block text-[11px] text-[#9A9EA6] mb-1">
                      Global visual style line
                    </label>
                    <input
                      type="text"
                      value={bibleDraft.globalStyleLine}
                      onChange={(e) =>
                        setBibleDraft((prev) => ({
                          ...prev,
                          globalStyleLine: e.target.value,
                        }))
                      }
                      className="studio-input"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-[#9A9EA6] mb-1">
                      Era / atmosphere
                    </label>
                    <input
                      type="text"
                      value={bibleDraft.era}
                      onChange={(e) =>
                        setBibleDraft((prev) => ({ ...prev, era: e.target.value }))
                      }
                      className="studio-input"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] text-[#9A9EA6] mb-1">
                    Shared locations (comma-separated)
                  </label>
                  <input
                    type="text"
                    value={bibleDraft.locations.join(', ')}
                    onChange={(e) =>
                      setBibleDraft((prev) => ({
                        ...prev,
                        locations: e.target.value
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean),
                      }))
                    }
                    className="studio-input"
                  />
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                  {bibleDraft.characters.map((ch, idx) => (
                    <div
                      key={ch.id}
                      className="p-2.5 bg-[#0F1012] border border-[#2C2F34] rounded-[6px] space-y-1.5"
                    >
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={ch.name}
                          onChange={(e) => {
                            const val = e.target.value;
                            setBibleDraft((prev) => ({
                              ...prev,
                              characters: prev.characters.map((c, i) =>
                                i === idx ? { ...c, name: val } : c
                              ),
                            }));
                          }}
                          className="studio-input py-1 px-2 text-xs font-semibold flex-1"
                        />
                        <input
                          type="text"
                          value={ch.age}
                          onChange={(e) => {
                            const val = e.target.value;
                            setBibleDraft((prev) => ({
                              ...prev,
                              characters: prev.characters.map((c, i) =>
                                i === idx ? { ...c, age: val } : c
                              ),
                            }));
                          }}
                          className="studio-input py-1 px-2 text-xs text-[#E8833A] w-16"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setBibleDraft((prev) => ({
                              ...prev,
                              characters: prev.characters.filter(
                                (_, i) => i !== idx
                              ),
                            }))
                          }
                          className="text-[#6B7079] hover:text-[#E5534B] cursor-pointer p-1"
                          aria-label="Remove character"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <textarea
                        rows={2}
                        value={ch.visualDescription}
                        onChange={(e) => {
                          const val = e.target.value;
                          setBibleDraft((prev) => ({
                            ...prev,
                            characters: prev.characters.map((c, i) =>
                              i === idx ? { ...c, visualDescription: val } : c
                            ),
                          }));
                        }}
                        className="studio-input py-1.5 px-2 text-xs text-[#9A9EA6]"
                      />
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setBibleDraft((prev) => ({
                        ...prev,
                        characters: [
                          ...prev.characters,
                          {
                            id: `char_${Date.now()}`,
                            name: 'New Character',
                            age: 'Young',
                            visualDescription:
                              'Face, hair, outfit, and exact colors...',
                          },
                        ],
                      }))
                    }
                    className="studio-btn-secondary px-2.5 py-1 text-xs flex items-center gap-1 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add character</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleSyncSharedBible(bibleDraft)}
                    className="studio-btn-secondary px-2.5 py-1 text-xs text-[#E8833A] cursor-pointer"
                  >
                    Sync story bible to episodes
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* Horizontal Episode Row Cards */}
          <section className="space-y-2.5">
            {episodes.map((ep, idx) => {
              const epNum = ep.episodeNumber || idx + 1;
              const epCode = `EP ${String(epNum).padStart(2, '0')}`;
              const mmEpLabel = `အပိုင်း (${mmNumber(epNum)})`;
              const hasStoryboard = ep.units.length > 0;
              const ttsDoneCount = ep.units.filter((u) =>
                Boolean(u.audioDataUrl)
              ).length;
              const hasAllTts = hasStoryboard && ttsDoneCount === ep.units.length;
              const savedRender = episodeRendersMap[ep.id] || null;
              const busyText = epBusyMap[ep.id];
              const epError = epErrorMap[ep.id];
              const targetFileName = buildEpisodeMp4FileName({
                seriesTitle: activeSeries.titleEn || activeSeries.titleMm,
                episodeNumber: epNum,
                episodeTitle: ep.englishTitle || ep.myanmarTitle,
              });
              const estDurSec = ep.units.reduce(
                (sum, u) => sum + Math.max(2.5, u.ttsDuration || 5),
                0
              );

              return (
                <article
                  key={ep.id}
                  className="studio-panel p-4 space-y-3"
                >
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                    {/* Left: Badge, Titles, Summary, 3-step Dot Pipeline */}
                    <div className="space-y-1.5 flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="studio-badge bg-[#1F2125] border-[#2C2F34] text-[#E8E9EB] font-mono-tabular font-myanmar">
                          {epCode} · {mmEpLabel}
                        </span>
                        {hasStoryboard && (
                          <span className="text-[11px] font-mono-tabular text-[#6B7079]">
                            {ep.units.length} scenes · {formatShortTime(estDurSec)}
                          </span>
                        )}
                        <span
                          title={targetFileName}
                          className="text-[11px] font-mono-tabular text-[#6B7079] truncate max-w-[260px]"
                        >
                          {targetFileName}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-baseline gap-2">
                        <h3 className="text-sm font-semibold text-[#E8E9EB] font-myanmar">
                          {ep.englishTitle || ep.myanmarTitle}
                        </h3>
                        {ep.myanmarTitle &&
                          ep.myanmarTitle !== ep.englishTitle && (
                            <span className="text-xs text-[#6B7079] font-myanmar">
                              {ep.myanmarTitle}
                            </span>
                          )}
                      </div>

                      {ep.episodeSummary && (
                        <p className="text-xs text-[#9A9EA6] font-myanmar line-clamp-1">
                          {ep.episodeSummary}
                        </p>
                      )}

                      {/* 3-Step Pipeline Indicator: Storyboard -> Voice -> Render */}
                      <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] text-[#9A9EA6]">
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            className={`w-2 h-2 rounded-full ${
                              hasStoryboard
                                ? 'bg-[#3FB37F]'
                                : busyText
                                ? 'bg-[#E8833A]'
                                : 'bg-[#6B7079]'
                            }`}
                          />
                          <span>
                            Storyboard
                            {hasStoryboard ? ` (${ep.units.length})` : ''}
                          </span>
                        </span>

                        <span className="text-[#6B7079]">→</span>

                        <span className="inline-flex items-center gap-1.5">
                          <span
                            className={`w-2 h-2 rounded-full ${
                              hasAllTts
                                ? 'bg-[#3FB37F]'
                                : ttsDoneCount > 0
                                ? 'bg-[#E8833A]'
                                : 'bg-[#6B7079]'
                            }`}
                          />
                          <span>
                            Voice
                            {hasStoryboard
                              ? ` (${ttsDoneCount}/${ep.units.length})`
                              : ''}
                          </span>
                        </span>

                        <span className="text-[#6B7079]">→</span>

                        <span className="inline-flex items-center gap-1.5">
                          <span
                            className={`w-2 h-2 rounded-full ${
                              savedRender
                                ? 'bg-[#3FB37F]'
                                : busyText
                                ? 'bg-[#E8833A]'
                                : 'bg-[#6B7079]'
                            }`}
                          />
                          <span>
                            Render
                            {savedRender
                              ? ` (${(savedRender.size / 1048576).toFixed(1)} MB)`
                              : ''}
                          </span>
                        </span>
                      </div>
                    </div>

                    {/* Right-aligned Actions */}
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => void generateEpisodeStoryboard(ep)}
                        disabled={Boolean(busyText) || renderQueueState.running}
                        className="studio-btn-secondary px-2.5 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                      >
                        <Film className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
                        <span>
                          {hasStoryboard
                            ? 'Regenerate storyboard'
                            : 'Generate storyboard'}
                        </span>
                      </button>

                      {hasStoryboard && (
                        <button
                          type="button"
                          onClick={() => void handleGenerateEpisodeAiImages(ep)}
                          disabled={Boolean(busyText) || renderQueueState.running}
                          className="studio-btn-secondary px-2.5 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                        >
                          <ImageIcon className="w-3.5 h-3.5 text-[#9A9EA6]" strokeWidth={1.75} />
                          <span>AI images</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => onOpenEpisodeInEditor(ep.id)}
                        className="studio-btn-secondary px-2.5 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer"
                      >
                        <ExternalLink className="w-3.5 h-3.5 text-[#9A9EA6]" strokeWidth={1.75} />
                        <span>Open</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          void renderSingleEpisode(ep).catch(() => {});
                        }}
                        disabled={Boolean(busyText) || renderQueueState.running}
                        className="studio-btn-primary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                      >
                        {busyText ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.75} />
                        ) : (
                          <Download className="w-3.5 h-3.5" strokeWidth={1.75} />
                        )}
                        <span>Render</span>
                      </button>
                    </div>
                  </div>

                  {busyText && (
                    <div className="px-3 py-1.5 rounded-[6px] bg-[#0F1012] border border-[#2C2F34] border-l-[3px] border-l-[#E8833A] text-xs text-[#9A9EA6] font-mono-tabular flex items-center gap-2">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#E8833A] shrink-0" />
                      <span>{busyText}</span>
                    </div>
                  )}

                  {epError && (
                    <div className="px-3 py-2.5 rounded-[6px] bg-[#17181B] border border-[#2C2F34] border-l-[3px] border-l-[#E5534B] flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex items-start gap-2 min-w-0 flex-1">
                        <AlertTriangle className="w-4 h-4 text-[#E5534B] shrink-0 mt-0.5" />
                        <div className="space-y-0.5 min-w-0">
                          <div className="text-[#E8E9EB] font-medium">
                            Episode generation paused
                          </div>
                          <div className="text-[#9A9EA6] break-words">
                            {epError.message}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {epError.rateLimitUrl && (
                          <a
                            href={epError.rateLimitUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="studio-btn-secondary px-2.5 py-1 text-[11px]"
                          >
                            Quota info
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => void generateEpisodeStoryboard(ep)}
                          className="studio-btn-secondary px-2.5 py-1 text-[11px] cursor-pointer"
                        >
                          Retry
                        </button>
                      </div>
                    </div>
                  )}

                  {savedRender && (
                    <ExportResultPanel
                      blob={savedRender.blob}
                      fileName={savedRender.fileName || targetFileName}
                      mimeType={savedRender.mimeType}
                      durationSec={savedRender.duration}
                      width={savedRender.width}
                      height={savedRender.height}
                      srtText={savedRender.srtText}
                      srtFileName={savedRender.srtFileName}
                      title={`${epCode} · ${mmEpLabel}`}
                    />
                  )}
                </article>
              );
            })}
          </section>
        </>
      )}
    </div>
  );
};
