import React, { useEffect, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  BookOpen,
  Upload,
  Sparkles,
  Image as ImageIcon,
  Volume2,
  Play,
  Square,
  Trash2,
  Plus,
  RefreshCw,
  Download,
  FileText,
  Film,
  Loader2,
  AlertTriangle,
  GripVertical,
  CheckCircle2,
  ArrowUp,
  ArrowDown,
  Wand2,
  Save,
  Layers,
} from 'lucide-react';
import {
  MovieRecapProject,
  RecapCategory,
  StorySeriesMeta,
} from '../data/recapCatalog';
import {
  AtomicSyncUnit,
  EdgeVoiceId,
  StoryBible,
  StoryCameraMotion,
  StoryShotType,
  buildSrtContent,
  compressImageFileToDataUrl,
  formatShortTime,
  mmNumber,
  recalculateSmartSyncUnits,
} from '../utils/smartSyncEngine';
import {
  loadStorySeriesFromLocal,
  mergeSeriesWithProjects,
  saveStorySeriesToLocal,
} from '../utils/projectStorage';
import { synthesizeUnitTtsWithFitCheck } from '../utils/ttsAutoFit';
import {
  extractApiErrorPayload,
  extractRateLimitUrl,
  fetchWithProgress,
} from '../utils/streamApiCall';
import { EpisodeSeriesPanel } from './EpisodeSeriesPanel';
import { VideoExportAndVeoModal } from './VideoExportAndVeoModal';

const SAMPLE_SHORT_STORY_MM =
  'တစ်ခါက တောအုပ်ထဲမှာ ယုန်ကလေးတစ်ကောင်နဲ့ လိပ်ကြီးတစ်ကောင် ပြေးပွဲပြိုင်ကြတယ်။ ယုန်က မြန်လွန်းလို့ လမ်းတစ်ဝက်မှာ သစ်ပင်အောက် အိပ်ပျော်သွားတယ်။ လိပ်ကတော့ ဖြည်းဖြည်းချင်း မရပ်မနား ဆက်လျှောက်ပြီး နောက်ဆုံးမှာ ပန်းတိုင်ကို အရင်ရောက်သွားတယ်။';

const VISUAL_STYLE_PRESETS: Array<{
  id: string;
  label: string;
  labelMm: string;
  desc: string;
}> = [
  {
    id: 'realistic_cinematic',
    label: 'Realistic Cinematic',
    labelMm: 'ရုပ်ရှင်အစစ်အတိုင်း',
    desc: '35mm film grain & dramatic cinema lighting',
  },
  {
    id: 'anime',
    label: 'Anime',
    labelMm: 'ဂျပန် Anime စတိုင်',
    desc: 'Crisp anime linework & painted skies',
  },
  {
    id: 'pixar_3d',
    label: 'Pixar-like 3D',
    labelMm: '3D ကာတွန်းရုပ်ရှင်',
    desc: 'Expressive 3D animated film characters',
  },
  {
    id: 'watercolor_storybook',
    label: 'Watercolor Storybook',
    labelMm: 'ရေဆေးပုံပြင်စာအုပ်',
    desc: 'Warm hand-painted ink & paper texture',
  },
  {
    id: 'myanmar_traditional',
    label: 'Myanmar Traditional Painting',
    labelMm: 'မြန်မာ့ရိုးရာပန်းချီ',
    desc: 'Classical Bagan & Mandalay fine art motifs',
  },
  {
    id: 'comic_book',
    label: 'Comic Book',
    labelMm: 'ကာတွန်းစာအုပ်စတိုင်',
    desc: 'Bold graphic novel ink & halftone shading',
  },
];

interface BilingualError {
  code?: string;
  en: string;
  mm: string;
  detail?: string;
  rateLimitUrl?: string;
}

interface StoryStudioViewProps {
  activeProject?: MovieRecapProject;
  storyProjects: MovieRecapProject[];
  onCreateOrUpdateStoryProject: (
    project: MovieRecapProject,
    options?: { selectAsActive?: boolean }
  ) => void;
  onSelectStoryProject: (projectId: string) => void;
}

function detectLanguageClient(text: string): 'Burmese' | 'English' | 'Other' {
  const sample = String(text || '').slice(0, 4000);
  let myanmar = 0;
  let latin = 0;
  let other = 0;
  for (const ch of sample) {
    const code = ch.codePointAt(0) || 0;
    if (!/\p{L}/u.test(ch)) continue;
    if (
      (code >= 0x1000 && code <= 0x109f) ||
      (code >= 0xa9e0 && code <= 0xa9ff) ||
      (code >= 0xaa60 && code <= 0xaa7f)
    ) {
      myanmar++;
    } else if (code <= 0x024f || (code >= 0x1e00 && code <= 0x1eff)) {
      latin++;
    } else {
      other++;
    }
  }
  const total = myanmar + latin + other;
  if (total === 0) return 'English';
  if (myanmar / total >= 0.25) return 'Burmese';
  if (latin / total >= 0.55) return 'English';
  return 'Other';
}

function buildStyledPlaceholderCardDataUrl(
  sceneNumber: number,
  storyTitle: string,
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
  const [c1, c2, accent] = palettes[(sceneNumber - 1) % palettes.length];
  const grad = ctx.createLinearGradient(0, 0, width, height);
  grad.addColorStop(0, c1);
  grad.addColorStop(0.65, c2);
  grad.addColorStop(1, '#080B12');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  ctx.strokeStyle = `${accent}66`;
  ctx.lineWidth = 4;
  ctx.strokeRect(28, 28, width - 56, height - 56);

  ctx.fillStyle = accent;
  ctx.font = `700 ${Math.round(Math.min(width, height) * 0.03)}px "JetBrains Mono", monospace`;
  ctx.textAlign = 'center';
  ctx.fillText(`SCENE ${String(sceneNumber).padStart(2, '0')}`, width / 2, height * 0.36);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = `700 ${Math.round(Math.min(width, height) * 0.045)}px "Noto Sans Myanmar", sans-serif`;
  ctx.fillText(storyTitle || 'Story Studio', width / 2, height * 0.46, width * 0.8);

  ctx.fillStyle = '#CBD5E1';
  ctx.font = `500 ${Math.round(Math.min(width, height) * 0.025)}px "Noto Sans Myanmar", sans-serif`;
  ctx.fillText(narrationPreview.slice(0, 64), width / 2, height * 0.56, width * 0.82);

  return canvas.toDataURL('image/png');
}

function buildStoryProjectTimingUnits(units: AtomicSyncUnit[]): AtomicSyncUnit[] {
  let cursor = 0;
  const sequenced = units.map((u, idx) => {
    const dur = Math.max(2.5, Number(u.ttsDuration) || Math.max(3.5, (u.translation || '').length / 9));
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

export const StoryStudioView: React.FC<StoryStudioViewProps> = ({
  activeProject,
  storyProjects,
  onCreateOrUpdateStoryProject,
  onSelectStoryProject,
}) => {
  const activeStory =
    activeProject?.jobMode === 'story' ? activeProject : storyProjects[0];

  // Setup & Input State
  const [storyText, setStoryText] = useState<string>(
    activeStory?.storyRawText || SAMPLE_SHORT_STORY_MM
  );
  const [titleHint, setTitleHint] = useState<string>(
    activeStory?.englishTitle || ''
  );
  const [myanmarTitleInput, setMyanmarTitleInput] = useState<string>(
    activeStory?.myanmarTitle || ''
  );
  const [targetMinutes, setTargetMinutes] = useState<number>(
    activeStory?.targetRecapMinutes || 5
  );
  const [adaptMode, setAdaptMode] = useState<'adapt' | 'exact'>(
    activeStory?.storyAdaptMode || 'adapt'
  );
  const [voicePersona, setVoicePersona] = useState<EdgeVoiceId>(
    activeStory?.voicePersona || 'my-MM-ThihaNeural'
  );
  const [ttsEngine, setTtsEngine] = useState<'edge' | 'gemini'>(
    activeStory?.ttsEngine || 'edge'
  );
  const [aspectRatio, setAspectRatio] = useState<'16:9' | '9:16'>(
    activeStory?.overlays.outputRatio === '9:16' ? '9:16' : '16:9'
  );
  const [stylePreset, setStylePreset] = useState<string>(
    activeStory?.storyStylePreset || 'watercolor_storybook'
  );
  const [customStyleText, setCustomStyleText] = useState<string>(
    activeStory?.storyCustomStyle || ''
  );

  const [storyTab, setStoryTab] = useState<'single' | 'episodes'>('single');
  const [uploadedDocName, setUploadedDocName] = useState<string>('');
  const [uploadedDocPageCount, setUploadedDocPageCount] = useState<number | null>(
    null
  );
  const [isEstimatedPageCount, setIsEstimatedPageCount] =
    useState<boolean>(false);
  const [isExtractingDoc, setIsExtractingDoc] = useState<boolean>(false);
  const [isBuildingStoryboard, setIsBuildingStoryboard] = useState<boolean>(false);
  const [storyboardStatusText, setStoryboardStatusText] = useState<string>('');
  const [episodeSplitCount, setEpisodeSplitCount] = useState<number>(5);
  const [episodeMinutesPerEp, setEpisodeMinutesPerEp] = useState<number>(3);
  const [isSplittingEpisodes, setIsSplittingEpisodes] = useState<boolean>(false);
  const [splitStatusText, setSplitStatusText] = useState<string>('');
  const [seriesList, setSeriesList] = useState<StorySeriesMeta[]>(() =>
    mergeSeriesWithProjects(loadStorySeriesFromLocal(), storyProjects)
  );
  const [selectedSeriesId, setSelectedSeriesId] = useState<string>(() => {
    const initial = mergeSeriesWithProjects(
      loadStorySeriesFromLocal(),
      storyProjects
    );
    return initial[0]?.id || '';
  });
  const [errorBox, setErrorBox] = useState<BilingualError | null>(null);

  // Active Story Bible & Scenes Editor State
  const [currentProject, setCurrentProject] = useState<MovieRecapProject | null>(
    activeStory || null
  );
  const [storyBible, setStoryBible] = useState<StoryBible>(
    activeStory?.storyBible || {
      characters: [],
      locations: [],
      era: '',
      globalStyleLine: '',
      summary: '',
    }
  );
  const [scenes, setScenes] = useState<AtomicSyncUnit[]>(
    activeStory?.units || []
  );

  // Batch Image, TTS, Preview & Veo State
  const [isGeneratingImages, setIsGeneratingImages] = useState<boolean>(false);
  const [imageGenProgress, setImageGenProgress] = useState<{
    done: number;
    total: number;
    stage: string;
  }>({ done: 0, total: 0, stage: '' });
  const [regeneratingSceneId, setRegeneratingSceneId] = useState<number | null>(
    null
  );
  const [isSynthesizingAllTts, setIsSynthesizingAllTts] =
    useState<boolean>(false);
  const [ttsProgressText, setTtsProgressText] = useState<string>('');
  const [previewingSceneId, setPreviewingSceneId] = useState<number | null>(
    null
  );
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  // Veo availability & per-scene animation
  const [hasGeminiKey, setHasGeminiKey] = useState<boolean>(true);
  const [veoPaidDisabledReason, setVeoPaidDisabledReason] = useState<
    string | null
  >(null);
  const [animatingVeoSceneId, setAnimatingVeoSceneId] = useState<number | null>(
    null
  );
  const [veoSceneStatusMap, setVeoSceneStatusMap] = useState<
    Record<number, string>
  >({});

  // Drag-reorder state
  const [draggedIdx, setDraggedIdx] = useState<number | null>(null);

  // Export Modal state
  const [exportModalState, setExportModalState] = useState<{
    isOpen: boolean;
    autoStart: boolean;
  }>({ isOpen: false, autoStart: false });

  useEffect(() => {
    fetch('/api/story/capabilities')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && data.hasGeminiKey === false) {
          setHasGeminiKey(false);
          setVeoPaidDisabledReason(
            'No paid GEMINI_API_KEY configured in Settings > Secrets. Smooth 30fps Ken Burns + 0.5s crossfades will be used.'
          );
        }
      })
      .catch(() => {});
  }, []);

  // Sync when switching saved story project
  useEffect(() => {
    if (activeProject && activeProject.jobMode === 'story') {
      setCurrentProject(activeProject);
      if (activeProject.storyRawText) setStoryText(activeProject.storyRawText);
      setTitleHint(activeProject.englishTitle);
      setMyanmarTitleInput(activeProject.myanmarTitle);
      setTargetMinutes(activeProject.targetRecapMinutes || 5);
      setAdaptMode(activeProject.storyAdaptMode || 'adapt');
      setVoicePersona(activeProject.voicePersona);
      setTtsEngine(activeProject.ttsEngine || 'edge');
      setAspectRatio(
        activeProject.overlays.outputRatio === '9:16' ? '9:16' : '16:9'
      );
      setStylePreset(
        activeProject.storyStylePreset || 'watercolor_storybook'
      );
      setCustomStyleText(activeProject.storyCustomStyle || '');
      setStoryBible(
        activeProject.storyBible || {
          characters: [],
          locations: [],
          era: '',
          globalStyleLine: '',
          summary: '',
        }
      );
      setScenes(activeProject.units || []);
    }
  }, [activeProject?.id]);

  // Keep series list merged with server-hydrated & updated storyProjects
  useEffect(() => {
    setSeriesList((prev) => {
      const merged = mergeSeriesWithProjects(prev, storyProjects);
      saveStorySeriesToLocal(merged);
      return merged;
    });
  }, [storyProjects]);

  const handleUpdateSeries = (updatedSeries: StorySeriesMeta) => {
    setSeriesList((prev) => {
      const exists = prev.some((s) => s.id === updatedSeries.id);
      const next = exists
        ? prev.map((s) => (s.id === updatedSeries.id ? updatedSeries : s))
        : [updatedSeries, ...prev];
      saveStorySeriesToLocal(next);
      return next;
    });
  };

  const detectedLanguage = detectLanguageClient(storyText);
  const effectivePageCount =
    uploadedDocPageCount ??
    Math.max(1, Math.ceil(Math.max(1, storyText.trim().length) / 1800));

  const persistStoryUpdates = (
    nextScenes: AtomicSyncUnit[],
    nextBible: StoryBible = storyBible,
    overrides?: Partial<MovieRecapProject>
  ) => {
    const timedUnits = buildStoryProjectTimingUnits(nextScenes);
    const totalSec =
      timedUnits.length > 0 ? timedUnits[timedUnits.length - 1].video_end : 0;
    const firstImg =
      timedUnits.find((u) => u.imageUrl)?.imageUrl ||
      currentProject?.thumbnailUrl ||
      '';

    const baseProject: MovieRecapProject = currentProject || {
      id: `story_${Date.now()}`,
      englishTitle: titleHint.trim() || 'Untitled Story',
      myanmarTitle: myanmarTitleInput.trim() || 'မြန်မာပုံပြင်',
      category: 'Sci-Fi & Thriller',
      myanmarCategory: 'ပုံပြင်နှင့် ဝတ္ထု',
      subgenres: ['Story Studio', stylePreset],
      releaseYear: new Date().getFullYear(),
      director: 'Story Studio AI',
      originCountry: 'Myanmar',
      sourceDurationMinutes: Number((totalSec / 60).toFixed(2)),
      recapDurationMinutes: Number(Math.max(0.2, totalSec / 60).toFixed(2)),
      episodeCount: 1,
      voicePersona,
      ttsEngine,
      edgeRatePercent: 0,
      maxVideoSpeed: 1.05,
      maxVideoSlow: 1.0,
      syncStatus: 'Published Ready',
      syncAccuracyPercent: 100,
      thumbnailUrl: firstImg,
      loglineEn: nextBible.summary || 'AI-illustrated Burmese narrated story video.',
      loglineMm: myanmarTitleInput.trim() || 'မြန်မာနောက်ခံစကားပြော ပုံပြင်ဗီဒီယို',
      storyContext: {
        characters: nextBible.characters.map(
          (c) => `${c.name} (${c.age}): ${c.visualDescription}`
        ),
        relationships: [],
        places: nextBible.locations,
        terms: [nextBible.era, nextBible.globalStyleLine].filter(Boolean),
        plot_state: [nextBible.summary || 'Chronological story arc'],
        name_consistency: nextBible.characters.map((c) => c.name),
        unresolved: [],
      },
      overlays: {
        zoomFactor: 1.0,
        mirrorVideo: false,
        voiceVolumePercent: 130,
        shortPauses: true,
        outputRatio: aspectRatio,
        frameFill: 'crop',
        blurStrength: 18,
        blurBoxes: [],
        titleText: myanmarTitleInput.trim() || titleHint.trim() || 'မြန်မာပုံပြင်',
        titleSize: 48,
        titlePos: [0.5, 0.08],
        logoEnabled: false,
        logoTextOrUrl: 'Story Studio',
        logoPos: [0.88, 0.08],
        logoWidthFrac: 0.14,
        logoOpacity: 0.9,
        extraText: '',
        extraTextSize: 30,
        extraTextOpacity: 0.9,
        extraTextPos: [0.15, 0.88],
        episodeSplitMinutes: 0,
        currentEpisodeIndex: 1,
        exportResolution: '1080p',
        subtitleSize: 'M',
        subtitleStyle: 'outline',
        introCardEnabled: true,
        outroCardEnabled: true,
        outroSubscribeText:
          'Subscribe & Like · နောက်ထပ် ပုံပြင်နှင့် ဝတ္ထုများအတွက် Subscribe လုပ်ထားပါ',
        duckOriginalAudio: true,
        bgmVolumePercent: 18,
        bgmFadeEnabled: true,
      },
      units: timedUnits,
      isDemo: false,
      jobMode: 'story',
      targetRecapMinutes: targetMinutes,
      autoDubbing: true,
      sourceType: 'story',
      storyBible: nextBible,
      storyStylePreset: stylePreset,
      storyCustomStyle: customStyleText,
      storyAdaptMode: adaptMode,
      storyDetectedLanguage: detectedLanguage,
      storyRawText: storyText,
    };

    const updated: MovieRecapProject = {
      ...baseProject,
      ...overrides,
      englishTitle:
        overrides?.englishTitle ?? (titleHint.trim() || baseProject.englishTitle),
      myanmarTitle:
        overrides?.myanmarTitle ??
        (myanmarTitleInput.trim() || baseProject.myanmarTitle),
      voicePersona,
      sourceDurationMinutes: Number(Math.max(0.1, totalSec / 60).toFixed(2)),
      recapDurationMinutes: Number(Math.max(0.1, totalSec / 60).toFixed(2)),
      thumbnailUrl: firstImg || baseProject.thumbnailUrl,
      overlays: {
        ...baseProject.overlays,
        ...(overrides?.overlays || {}),
        outputRatio: aspectRatio,
        titleText:
          overrides?.myanmarTitle ??
          (myanmarTitleInput.trim() || baseProject.myanmarTitle),
      },
      storyBible: nextBible,
      storyStylePreset: stylePreset,
      storyCustomStyle: customStyleText,
      storyAdaptMode: adaptMode,
      storyDetectedLanguage: detectedLanguage,
      storyRawText: storyText,
      units: timedUnits,
    };

    setScenes(timedUnits);
    setStoryBible(nextBible);
    setCurrentProject(updated);
    onCreateOrUpdateStoryProject(updated, { selectAsActive: true });

    // If editing an episode inside a series, keep the shared Story Bible synced across the whole series
    if (updated.seriesId) {
      const parentSeries = seriesList.find((s) => s.id === updated.seriesId);
      if (parentSeries) {
        handleUpdateSeries({ ...parentSeries, storyBible: nextBible });
      }
      storyProjects
        .filter(
          (p) => p.seriesId === updated.seriesId && p.id !== updated.id
        )
        .forEach((sib) => {
          onCreateOrUpdateStoryProject(
            {
              ...sib,
              storyBible: nextBible,
              storyContext: {
                ...sib.storyContext,
                characters: nextBible.characters.map(
                  (c) => `${c.name} (${c.age}): ${c.visualDescription}`
                ),
                places: nextBible.locations,
                terms: [nextBible.era, nextBible.globalStyleLine].filter(Boolean),
                name_consistency: nextBible.characters.map((c) => c.name),
              },
            },
            { selectAsActive: false }
          );
        });
    }

    return updated;
  };

  // 1. Handle .txt / .docx / .pdf / .epub document upload
  const handleDocumentUpload = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorBox(null);
    setIsExtractingDoc(true);
    setUploadedDocName(file.name);

    try {
      const res = await fetch('/api/story/extract-document', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'x-file-name': encodeURIComponent(file.name),
        },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorBox({
          code: data.code,
          en: data.error || 'Document text extraction failed.',
          mm: data.errorMm || 'စာအုပ်ဖိုင်မှ စာသားထုတ်ယူ၍မရပါ။',
          detail: data.detail,
        });
        return;
      }
      const extractedText = String(data.text || '');
      setStoryText(extractedText);
      const parsedPages = Number(data.pageCount);
      setUploadedDocPageCount(
        Number.isFinite(parsedPages) && parsedPages > 0
          ? parsedPages
          : Math.max(1, Math.ceil(extractedText.length / 1800))
      );
      setIsEstimatedPageCount(Boolean(data.isEstimatedPageCount));
      if (!titleHint.trim()) {
        const cleanTitle = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
        setTitleHint(cleanTitle);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Upload failed';
      setErrorBox({
        code: 'UPLOAD_ERROR',
        en: msg,
        mm: 'စာအုပ်ဖိုင် တင်သွင်းရာတွင် အမှားဖြစ်ပေါ်ခဲ့ပါသည်။',
        detail: msg,
      });
    } finally {
      setIsExtractingDoc(false);
    }
  };

  // 1B. Split full story/book into N consecutive episodes & create linked StorySeriesMeta
  const handleSplitIntoEpisodes = async () => {
    const cleanText = storyText.trim();
    if (cleanText.length < 20) {
      setErrorBox({
        code: 'STORY_TEXT_REQUIRED',
        en: 'Please paste a story or upload a .txt / .docx / .pdf / .epub book first.',
        mm: 'အပိုင်းခွဲရန် ပုံပြင် သို့မဟုတ် ဝတ္ထုစာသားကို ဦးစွာ ထည့်သွင်းပေးပါ။',
      });
      return;
    }

    const safeCount = Math.max(1, Math.min(20, Math.round(episodeSplitCount || 5)));
    const safeMinutes = Math.max(1, Math.min(15, Math.round(episodeMinutesPerEp || 3)));

    setErrorBox(null);
    setIsSplittingEpisodes(true);
    setSplitStatusText(
      `Splitting full story into ${safeCount} consecutive episodes (${safeMinutes} min/ep)...`
    );

    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => {
      controller.abort(
        new Error('Episode splitting timed out after 120 seconds.')
      );
    }, 120_000);

    try {
      const episodes = await fetchWithProgress<
        Array<{
          number: number;
          titleMm: string;
          titleEn: string;
          summary: string;
          text: string;
        }>
      >(
        '/api/story/episodes',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            text: cleanText,
            episodeCount: safeCount,
            minutesPerEpisode: safeMinutes,
            language: detectedLanguage,
          }),
        },
        (msg) => setSplitStatusText(msg)
      );

      if (!Array.isArray(episodes) || episodes.length === 0) {
        throw new Error('Server did not return any episodes.');
      }

      const seriesId = `series_${Date.now()}`;
      const fallbackEn =
        titleHint.trim() ||
        uploadedDocName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ') ||
        'Story Series';
      const fallbackMm =
        myanmarTitleInput.trim() ||
        (detectedLanguage === 'Burmese' ? fallbackEn : `${fallbackEn} (ဇာတ်လမ်းတွဲ)`);

      const presetObj = VISUAL_STYLE_PRESETS.find((p) => p.id === stylePreset);
      const initialStyleLine = [
        presetObj ? `${presetObj.label} (${presetObj.desc})` : stylePreset,
        customStyleText.trim(),
      ]
        .filter(Boolean)
        .join(', ');

      const sharedBible: StoryBible = {
        characters: [],
        locations: [],
        era: '',
        globalStyleLine: initialStyleLine,
        summary: episodes.map((e) => e.summary).filter(Boolean).slice(0, 3).join(' · '),
      };

      const newSeries: StorySeriesMeta = {
        id: seriesId,
        titleEn: fallbackEn,
        titleMm: fallbackMm,
        sourceFileName: uploadedDocName || undefined,
        sourceCharCount: cleanText.length,
        sourcePageCount: effectivePageCount,
        episodeCount: episodes.length,
        minutesPerEpisode: safeMinutes,
        detectedLanguage,
        adaptMode,
        voicePersona,
        ttsEngine,
        outputRatio: aspectRatio,
        stylePreset,
        customStyleText,
        storyBible: sharedBible,
        createdAt: new Date().toISOString(),
      };

      const totalEps = episodes.length;
      for (const ep of episodes) {
        const epNum = Math.max(1, Number(ep.number) || 1);
        const mmEpTag = `အပိုင်း (${mmNumber(epNum)})`;
        const isLastEp = epNum >= totalEps;
        const epProject: MovieRecapProject = {
          id: `${seriesId}_ep_${String(epNum).padStart(2, '0')}`,
          englishTitle: ep.titleEn || `Episode ${epNum}`,
          myanmarTitle: ep.titleMm || mmEpTag,
          category: 'Sci-Fi & Thriller',
          myanmarCategory: 'ပုံပြင်နှင့် ဝတ္ထု',
          subgenres: ['Story Series', stylePreset],
          releaseYear: new Date().getFullYear(),
          director: 'Story Studio AI',
          originCountry: detectedLanguage === 'Burmese' ? 'Myanmar' : 'Global',
          sourceDurationMinutes: safeMinutes,
          recapDurationMinutes: safeMinutes,
          episodeCount: 1,
          voicePersona,
          ttsEngine,
          edgeRatePercent: 0,
          maxVideoSpeed: 1.05,
          maxVideoSlow: 1.0,
          syncStatus: 'Published Ready',
          syncAccuracyPercent: 100,
          thumbnailUrl: '',
          loglineEn: ep.summary || ep.titleEn,
          loglineMm: ep.summary || ep.titleMm,
          storyContext: {
            characters: [],
            relationships: [],
            places: [],
            terms: [initialStyleLine].filter(Boolean),
            plot_state: [ep.summary].filter(Boolean),
            name_consistency: [],
            unresolved: [],
          },
          overlays: {
            zoomFactor: 1.0,
            mirrorVideo: false,
            voiceVolumePercent: 130,
            shortPauses: true,
            outputRatio: aspectRatio,
            frameFill: 'crop',
            blurStrength: 18,
            blurBoxes: [],
            titleText: `${fallbackMm} · ${mmEpTag}`,
            titleSize: 48,
            titlePos: [0.5, 0.08],
            logoEnabled: false,
            logoTextOrUrl: 'Story Studio',
            logoPos: [0.88, 0.08],
            logoWidthFrac: 0.14,
            logoOpacity: 0.9,
            extraText: mmEpTag,
            extraTextSize: 30,
            extraTextOpacity: 0.95,
            extraTextPos: [0.14, 0.86],
            episodeSplitMinutes: safeMinutes,
            currentEpisodeIndex: epNum,
            exportResolution: '1080p',
            subtitleSize: 'M',
            subtitleStyle: 'outline',
            introCardEnabled: true,
            outroCardEnabled: true,
            outroSubscribeText: isLastEp
              ? 'ဇာတ်သိမ်းပိုင်း'
              : 'နောက်အပိုင်း ဆက်ကြည့်ပါ',
            duckOriginalAudio: true,
            bgmVolumePercent: 18,
            bgmFadeEnabled: true,
          },
          units: [],
          isDemo: false,
          jobMode: 'story',
          targetRecapMinutes: safeMinutes,
          autoDubbing: true,
          sourceType: 'story',
          storyBible: sharedBible,
          storyStylePreset: stylePreset,
          storyCustomStyle: customStyleText,
          storyAdaptMode: adaptMode,
          storyDetectedLanguage: detectedLanguage,
          storyRawText: ep.text,
          seriesId,
          seriesTitleEn: fallbackEn,
          seriesTitleMm: fallbackMm,
          episodeNumber: epNum,
          totalEpisodes: totalEps,
          episodeSummary: ep.summary,
        };
        onCreateOrUpdateStoryProject(epProject, { selectAsActive: false });
      }

      handleUpdateSeries(newSeries);
      setSelectedSeriesId(seriesId);
      setSplitStatusText(
        `Created ${episodes.length}-episode series "${fallbackEn}".`
      );
      setStoryTab('episodes');
    } catch (err: unknown) {
      const timedOut =
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError');
      const payload = extractApiErrorPayload(err);
      const rawMsg =
        err instanceof Error ? err.message : 'Episode splitting failed';
      const msg = timedOut
        ? 'Splitting into episodes timed out after 120 seconds. Please retry or use fewer episodes.'
        : rawMsg;
      setSplitStatusText(msg);
      setErrorBox({
        code: timedOut
          ? 'TIMEOUT'
          : typeof payload?.code === 'string'
          ? payload.code
          : 'EPISODES_ERROR',
        en: !timedOut && typeof payload?.error === 'string' ? payload.error : msg,
        mm: timedOut
          ? 'အပိုင်းခွဲခြင်း ၁၂၀ စက္ကန့်ကျော်လွန်၍ အချိန်ကုန်သွားပါသည်။ ထပ်မံကြိုးစားကြည့်ပါ။'
          : typeof payload?.errorMm === 'string'
          ? payload.errorMm
          : 'ဇာတ်လမ်းအပိုင်းခွဲခြင်း မအောင်မြင်ပါ။',
        detail: typeof payload?.detail === 'string' ? payload.detail : rawMsg,
        rateLimitUrl: extractRateLimitUrl(payload, rawMsg),
      });
    } finally {
      window.clearTimeout(timeoutId);
      setIsSplittingEpisodes(false);
    }
  };

  // 2. Build Story Bible + Chronological Storyboard
  const handleGenerateStoryboard = async () => {
    const cleanText = storyText.trim();
    if (cleanText.length < 10) {
      setErrorBox({
        code: 'STORY_TEXT_REQUIRED',
        en: 'Please paste a story or upload a .txt / .docx / .pdf / .epub book first.',
        mm: 'ပုံပြင် သို့မဟုတ် ဝတ္ထုစာသားကို ဦးစွာ ထည့်သွင်းပေးပါ။',
      });
      return;
    }

    setErrorBox(null);
    setIsBuildingStoryboard(true);
    setStoryboardStatusText(
      cleanText.length > 14000
        ? 'Summarizing long novel chapters in chronological order & building Story Bible...'
        : 'Analyzing story characters, locations & building Burmese narration storyboard...'
    );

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
            titleHint,
            targetMinutes,
            adaptMode,
            stylePreset,
            customStyleText,
            aspectRatio,
          }),
        },
        (msg) => setStoryboardStatusText(msg)
      );

      const nextBible: StoryBible = data.storyBible;
      const nextEnTitle = String(data.englishTitle || titleHint || 'Untitled Story');
      const nextMmTitle = String(data.myanmarTitle || myanmarTitleInput || nextEnTitle);
      setTitleHint(nextEnTitle);
      setMyanmarTitleInput(nextMmTitle);

      interface ApiStoryScene {
        id: number;
        burmeseNarration: string;
        sourceExcerpt: string;
        charactersPresent: string[];
        shotType: StoryShotType;
        motion: StoryCameraMotion;
        imagePrompt: string;
        estimatedSeconds: number;
      }

      const rawScenes: ApiStoryScene[] = Array.isArray(data.scenes)
        ? data.scenes
        : [];
      const builtUnits: AtomicSyncUnit[] = rawScenes.map((s, idx) => ({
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
      }));

      const newId = `story_${Date.now()}`;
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
          : 'Sci-Fi & Thriller';

      const freshProject: MovieRecapProject = {
        id: newId,
        englishTitle: nextEnTitle,
        myanmarTitle: nextMmTitle,
        category: cat,
        myanmarCategory: data.myanmarCategory || 'ပုံပြင်နှင့် ဝတ္ထု',
        subgenres: ['Story Studio', stylePreset],
        releaseYear: new Date().getFullYear(),
        director: 'Story Studio AI',
        originCountry: detectedLanguage === 'Burmese' ? 'Myanmar' : 'Global',
        sourceDurationMinutes: Number(
          (
            builtUnits.reduce((acc, u) => acc + u.ttsDuration, 0) / 60
          ).toFixed(2)
        ),
        recapDurationMinutes: Number(
          (
            builtUnits.reduce((acc, u) => acc + u.ttsDuration, 0) / 60
          ).toFixed(2)
        ),
        episodeCount: 1,
        voicePersona,
        ttsEngine,
        edgeRatePercent: 0,
        maxVideoSpeed: 1.05,
        maxVideoSlow: 1.0,
        syncStatus: 'Published Ready',
        syncAccuracyPercent: 100,
        thumbnailUrl: '',
        loglineEn: nextBible.summary || nextEnTitle,
        loglineMm: nextMmTitle,
        storyContext: {
          characters: nextBible.characters.map(
            (c) => `${c.name} (${c.age}): ${c.visualDescription}`
          ),
          relationships: [],
          places: nextBible.locations,
          terms: [nextBible.era, nextBible.globalStyleLine].filter(Boolean),
          plot_state: [nextBible.summary || 'Story arc'],
          name_consistency: nextBible.characters.map((c) => c.name),
          unresolved: [],
        },
        overlays: {
          zoomFactor: 1.0,
          mirrorVideo: false,
          voiceVolumePercent: 130,
          shortPauses: true,
          outputRatio: aspectRatio,
          frameFill: 'crop',
          blurStrength: 18,
          blurBoxes: [],
          titleText: nextMmTitle,
          titleSize: 48,
          titlePos: [0.5, 0.08],
          logoEnabled: false,
          logoTextOrUrl: 'Story Studio',
          logoPos: [0.88, 0.08],
          logoWidthFrac: 0.14,
          logoOpacity: 0.9,
          extraText: '',
          extraTextSize: 30,
          extraTextOpacity: 0.9,
          extraTextPos: [0.15, 0.88],
          episodeSplitMinutes: 0,
          currentEpisodeIndex: 1,
          exportResolution: '1080p',
          subtitleSize: 'M',
          subtitleStyle: 'outline',
          introCardEnabled: true,
          outroCardEnabled: true,
          outroSubscribeText:
            'Subscribe & Like · နောက်ထပ် ပုံပြင်နှင့် ဝတ္ထုများအတွက် Subscribe လုပ်ထားပါ',
          duckOriginalAudio: true,
          bgmVolumePercent: 18,
          bgmFadeEnabled: true,
        },
        units: builtUnits,
        isDemo: false,
        jobMode: 'story',
        targetRecapMinutes: targetMinutes,
        autoDubbing: true,
        sourceType: 'story',
        storyBible: nextBible,
        storyStylePreset: stylePreset,
        storyCustomStyle: customStyleText,
        storyAdaptMode: adaptMode,
        storyDetectedLanguage: data.detectedLanguage || detectedLanguage,
        storyRawText: cleanText,
      };

      setCurrentProject(freshProject);
      persistStoryUpdates(builtUnits, nextBible, freshProject);
      setStoryboardStatusText(
        `Built Story Bible (${nextBible.characters.length} characters) & ${builtUnits.length} chronological scenes.`
      );
    } catch (err: unknown) {
      const payload = extractApiErrorPayload(err);
      const msg = err instanceof Error ? err.message : 'Storyboard generation failed';
      setErrorBox({
        code: typeof payload?.code === 'string' ? payload.code : 'STORYBOARD_ERROR',
        en: typeof payload?.error === 'string' ? payload.error : msg,
        mm:
          typeof payload?.errorMm === 'string'
            ? payload.errorMm
            : 'Storyboard ဖန်တီးရာတွင် ချိတ်ဆက်မှု အမှားဖြစ်ပေါ်ခဲ့ပါသည်။',
        detail: typeof payload?.detail === 'string' ? payload.detail : msg,
        rateLimitUrl: extractRateLimitUrl(payload, msg),
      });
    } finally {
      setIsBuildingStoryboard(false);
    }
  };

  // Apply edited Story Bible character descriptions + style line into scene prompts
  const handleSyncBibleToScenePrompts = () => {
    const nextScenes = scenes.map((u) => {
      const presentChars = storyBible.characters.filter((c) =>
        (u.charactersPresent || []).some(
          (name) => name.toLowerCase() === c.name.toLowerCase()
        )
      );
      const charClause = presentChars
        .map((c) => `${c.name} (${c.age}, ${c.visualDescription})`)
        .join('; ');
      const basePrompt = String(u.imagePrompt || u.source_text || '').trim();
      const updatedPrompt = `${storyBible.globalStyleLine ? `${storyBible.globalStyleLine}. ` : ''}${charClause ? `Characters: ${charClause}. ` : ''}${u.shotType ? `${u.shotType} shot. ` : ''}${basePrompt}`;
      return {
        ...u,
        imagePrompt: updatedPrompt.slice(0, 1200),
      };
    });
    persistStoryUpdates(nextScenes, storyBible);
  };

  // Helper to generate 1 scene image with character reference consistency
  const generateSingleSceneImage = async (
    targetScene: AtomicSyncUnit,
    sceneIndex: number,
    refImageDataUrl?: string
  ): Promise<{ unit: AtomicSyncUnit; isDailyQuota?: boolean }> => {
    const charDescriptions = storyBible.characters
      .filter((c) =>
        (targetScene.charactersPresent || []).some(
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
              targetScene.imagePrompt ||
              `${storyBible.globalStyleLine}. ${targetScene.source_text || targetScene.translation}`,
            aspectRatio,
            styleLine: storyBible.globalStyleLine,
            referenceImageDataUrl: refImageDataUrl,
            characterDescriptions: charDescriptions,
          }),
        },
        (msg) =>
          setImageGenProgress((prev) => ({
            ...prev,
            stage: `Scene ${sceneIndex + 1}: ${msg}`,
          }))
      );
      if (!data.imageDataUrl) {
        const placeholder = buildStyledPlaceholderCardDataUrl(
          sceneIndex + 1,
          myanmarTitleInput || titleHint || 'Story Studio',
          targetScene.translation,
          aspectRatio
        );
        return {
          unit: {
            ...targetScene,
            imageUrl: placeholder,
            imageStatus: 'placeholder',
            imageError: 'Image model returned empty image payload.',
            imageErrorMm:
              'AI ပုံဖန်တီးမှု မအောင်မြင်ပါ — Placeholder ကတ်ကို အသုံးပြုထားပါသည်။',
          },
        };
      }

      return {
        unit: {
          ...targetScene,
          imageUrl: String(data.imageDataUrl),
          imageStatus: 'done',
          imageError: undefined,
          imageErrorMm: undefined,
        },
      };
    } catch (err: unknown) {
      const payload = extractApiErrorPayload(err);
      const msg = err instanceof Error ? err.message : 'Network error generating image';
      const isDailyQuota = payload?.code === 'DAILY_QUOTA_EXCEEDED';
      if (isDailyQuota) {
        setErrorBox({
          code: 'DAILY_QUOTA_EXCEEDED',
          en:
            typeof payload?.error === 'string'
              ? payload.error
              : msg,
          mm:
            typeof payload?.errorMm === 'string'
              ? payload.errorMm
              : 'ယနေ့အတွက် Gemini Free Tier နေ့စဉ် Quota ကုန်သွားပါပြီ။',
          detail: typeof payload?.detail === 'string' ? payload.detail : msg,
          rateLimitUrl: extractRateLimitUrl(payload, msg),
        });
      }
      const placeholder = buildStyledPlaceholderCardDataUrl(
        sceneIndex + 1,
        myanmarTitleInput || titleHint || 'Story Studio',
        targetScene.translation,
        aspectRatio
      );
      return {
        isDailyQuota,
        unit: {
          ...targetScene,
          imageUrl: placeholder,
          imageStatus: 'placeholder',
          imageError: typeof payload?.error === 'string' ? payload.error : msg,
          imageErrorMm:
            typeof payload?.errorMm === 'string'
              ? payload.errorMm
              : 'AI ပုံဖန်တီးမှု ချိတ်ဆက်မရပါ — Placeholder ကတ်ကို အသုံးပြုထားပါသည်။',
        },
      };
    }
  };

  // Batch generate all scene images: serialized through server TPM limiter, passing previous scene image of same character as reference
  const handleGenerateAllImages = async () => {
    if (isGeneratingImages || scenes.length === 0) return;
    setIsGeneratingImages(true);
    setErrorBox(null);

    let working: AtomicSyncUnit[] = scenes.map((s) => ({
      ...s,
      imageStatus:
        s.imageStatus === 'done' && s.imageUrl && !s.imageError
          ? 'done'
          : 'generating',
    }));
    setScenes(working);

    const charRefMap = new Map<string, string>();
    working.forEach((s) => {
      if (s.imageStatus === 'done' && s.imageUrl && s.charactersPresent) {
        s.charactersPresent.forEach((cName) => {
          const key = cName.toLowerCase();
          if (!charRefMap.has(key)) charRefMap.set(key, s.imageUrl!);
        });
      }
    });

    const pendingIndices = working
      .map((s, idx) =>
        s.imageStatus === 'done' && s.imageUrl && !s.imageError ? -1 : idx
      )
      .filter((idx) => idx !== -1);

    const totalToGen = pendingIndices.length;
    setImageGenProgress({
      done: 0,
      total: totalToGen,
      stage: `Generating ${totalToGen} scene images (quota-safe, character-consistent)...`,
    });

    let completed = 0;
    let stoppedByDailyQuota = false;

    if (pendingIndices.length > 1 && (working[pendingIndices[0]].charactersPresent || []).length > 0) {
      const anchorIdx = pendingIndices.shift()!;
      const anchorScene = working[anchorIdx];
      setImageGenProgress({
        done: 0,
        total: totalToGen,
        stage: `Generating lead reference Scene 1/${working.length} for character consistency...`,
      });
      const { unit: resUnit, isDailyQuota } = await generateSingleSceneImage(
        anchorScene,
        anchorIdx
      );
      working = working.map((item, i) => (i === anchorIdx ? resUnit : item));
      if (resUnit.imageStatus === 'done' && resUnit.imageUrl) {
        (resUnit.charactersPresent || []).forEach((cName) => {
          const key = cName.toLowerCase();
          if (!charRefMap.has(key)) charRefMap.set(key, resUnit.imageUrl!);
        });
      }
      completed++;
      setScenes(working);
      setImageGenProgress({
        done: completed,
        total: totalToGen,
        stage: `Generated anchor Scene ${anchorIdx + 1} (${completed}/${totalToGen})`,
      });
      if (isDailyQuota) stoppedByDailyQuota = true;
    }

    if (!stoppedByDailyQuota) {
      for (let start = 0; start < pendingIndices.length; start += 3) {
        const batch = pendingIndices.slice(start, start + 3);
        setImageGenProgress({
          done: completed,
          total: totalToGen,
          stage: `Generating Scenes ${batch.map((b) => b + 1).join(', ')} (${completed}/${totalToGen})...`,
        });

        const batchResults = await Promise.all(
          batch.map((idx) => {
            const sc = working[idx];
            let refImg: string | undefined;
            for (const cName of sc.charactersPresent || []) {
              const found = charRefMap.get(cName.toLowerCase());
              if (found) {
                refImg = found;
                break;
              }
            }
            return generateSingleSceneImage(sc, idx, refImg).then((res) => ({
              idx,
              ...res,
            }));
          })
        );

        for (const { idx, unit: updated, isDailyQuota } of batchResults) {
          working = working.map((item, i) => (i === idx ? updated : item));
          if (updated.imageStatus === 'done' && updated.imageUrl) {
            (updated.charactersPresent || []).forEach((cName) => {
              const key = cName.toLowerCase();
              if (!charRefMap.has(key)) charRefMap.set(key, updated.imageUrl!);
            });
          }
          if (isDailyQuota) stoppedByDailyQuota = true;
          completed++;
        }

        setScenes(working);
        setImageGenProgress({
          done: completed,
          total: totalToGen,
          stage: `Completed ${completed}/${totalToGen} scenes...`,
        });
        if (stoppedByDailyQuota) break;
      }
    }

    // Reset any unattempted generating badges if stopped early on daily quota
    working = working.map((s) =>
      s.imageStatus === 'generating' ? { ...s, imageStatus: 'idle' } : s
    );

    persistStoryUpdates(working, storyBible);
    setImageGenProgress({
      done: completed,
      total: totalToGen,
      stage: stoppedByDailyQuota
        ? 'Stopped early: daily Gemini image quota exhausted.'
        : `All ${totalToGen} scene visuals processed.`,
    });
    setIsGeneratingImages(false);
  };

  const handleRegenerateSingleSceneImage = async (idx: number) => {
    const target = scenes[idx];
    if (!target || regeneratingSceneId !== null) return;
    setRegeneratingSceneId(target.id);

    // Find earlier scene image sharing same main character
    let refImg: string | undefined;
    for (let k = 0; k < scenes.length; k++) {
      if (k === idx) continue;
      const other = scenes[k];
      if (other.imageStatus !== 'done' || !other.imageUrl) continue;
      const shared = (target.charactersPresent || []).some((cn) =>
        (other.charactersPresent || []).some(
          (on) => on.toLowerCase() === cn.toLowerCase()
        )
      );
      if (shared) {
        refImg = other.imageUrl;
        break;
      }
    }

    const { unit: updated } = await generateSingleSceneImage(target, idx, refImg);
    const next = scenes.map((s, i) => (i === idx ? updated : s));
    persistStoryUpdates(next, storyBible);
    setRegeneratingSceneId(null);
  };

  const handleUploadCustomSceneImage = async (
    idx: number,
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await compressImageFileToDataUrl(file, 1280, false);
      const next = scenes.map((s, i) =>
        i === idx
          ? {
              ...s,
              imageUrl: dataUrl,
              imageStatus: 'done' as const,
              imageError: undefined,
              imageErrorMm: undefined,
            }
          : s
      );
      persistStoryUpdates(next, storyBible);
    } catch {
      setErrorBox({
        code: 'IMAGE_UPLOAD_ERR',
        en: 'Could not read uploaded scene image.',
        mm: 'တင်ထားသော ပုံဖိုင်ကို ဖတ်ရှု၍မရပါ။',
      });
    }
  };

  // Preview TTS for a single scene card
  const handlePreviewSceneTts = async (idx: number) => {
    const scene = scenes[idx];
    if (!scene) return;
    if (previewingSceneId === scene.id) {
      previewAudioRef.current?.pause();
      setPreviewingSceneId(null);
      return;
    }

    const text = (scene.translation || scene.source_text || '').trim();
    if (!text) return;
    setPreviewingSceneId(scene.id);

    try {
      let audioUrl = scene.audioDataUrl;
      let dur = scene.ttsDuration;
      if (!audioUrl) {
        const data = await fetchWithProgress<{
          audioDataUrl?: string;
          durationSeconds?: number;
          engine?: 'edge' | 'gemini';
        }>(
          '/api/recap/tts',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text,
              voicePersona,
              shortPauses: true,
              ratePercent: 0,
            }),
          },
          (msg) => setTtsProgressText(msg)
        );
        if (!data.audioDataUrl) {
          throw new Error('TTS failed to return audio.');
        }
        const resolvedEngine = data.engine === 'gemini' ? 'gemini' : 'edge';
        setTtsEngine(resolvedEngine);
        audioUrl = String(data.audioDataUrl);
        dur = Number(data.durationSeconds) || dur;
        const updated = scenes.map((s, i) =>
          i === idx
            ? { ...s, audioDataUrl: audioUrl, ttsDuration: dur, fitStatus: 'OK' as const }
            : s
        );
        persistStoryUpdates(updated, storyBible, { ttsEngine: resolvedEngine });
      }

      if (previewAudioRef.current) previewAudioRef.current.pause();
      const audio = new Audio(audioUrl);
      previewAudioRef.current = audio;
      audio.onended = () => setPreviewingSceneId(null);
      await audio.play();
    } catch (err: unknown) {
      setPreviewingSceneId(null);
      const payload = extractApiErrorPayload(err);
      const msg = err instanceof Error ? err.message : 'Preview TTS failed';
      setErrorBox({
        code: typeof payload?.code === 'string' ? payload.code : 'TTS_PREVIEW_ERROR',
        en: typeof payload?.error === 'string' ? payload.error : msg,
        mm:
          typeof payload?.errorMm === 'string'
            ? payload.errorMm
            : 'အသံနမူနာ ဖွင့်၍မရပါ။',
        detail: typeof payload?.detail === 'string' ? payload.detail : msg,
        rateLimitUrl: extractRateLimitUrl(payload, msg),
      });
    }
  };

  // Synthesize Burmese TTS for all scenes (scene durations follow narration length)
  const handleSynthesizeAllSceneTts = async () => {
    if (isSynthesizingAllTts || scenes.length === 0) return;
    setIsSynthesizingAllTts(true);
    setErrorBox(null);

    const updated = [...scenes];
        let batchEngine: 'edge' | 'gemini' = ttsEngine;
        for (let i = 0; i < updated.length; i++) {
          const sc = updated[i];
          setTtsProgressText(`Synthesizing Burmese narration ${i + 1}/${updated.length}...`);
          try {
            const fitRes = await synthesizeUnitTtsWithFitCheck({
              unit: {
                ...sc,
                // Give generous room matching story pacing so scenes follow narration duration cleanly
                video_start: 0,
                video_end: Math.max(4, (sc.translation.length || 40) / 8.5),
              },
              voicePersona,
              shortPauses: true,
              edgeRatePercent: 0,
              skipAiShorten: adaptMode === 'exact',
              onStatus: (m) => setTtsProgressText(m),
            });
            if (fitRes.engine) {
              batchEngine = fitRes.engine;
              setTtsEngine(fitRes.engine);
            }
            updated[i] = {
              ...sc,
              translation: fitRes.translation,
              audioDataUrl: fitRes.audioDataUrl,
              rawTtsDuration: fitRes.rawTtsDuration,
              ttsDuration: fitRes.ttsDuration,
              ttsRatePercent: fitRes.ttsRatePercent,
              fitStatus: 'OK',
            };
          } catch (err: unknown) {
            const payload = extractApiErrorPayload(err);
            const msg = err instanceof Error ? err.message : 'TTS failed';
            setTtsProgressText(`Scene ${i + 1} TTS error: ${msg}`);
            if (payload?.code === 'DAILY_QUOTA_EXCEEDED') {
              setErrorBox({
                code: 'DAILY_QUOTA_EXCEEDED',
                en: typeof payload.error === 'string' ? payload.error : msg,
                mm:
                  typeof payload.errorMm === 'string'
                    ? payload.errorMm
                    : 'ယနေ့အတွက် Gemini Free Tier နေ့စဉ် Quota ကုန်သွားပါပြီ။',
                detail: typeof payload.detail === 'string' ? payload.detail : msg,
                rateLimitUrl: extractRateLimitUrl(payload, msg),
              });
              break;
            }
          }
        }

        persistStoryUpdates(updated, storyBible, { ttsEngine: batchEngine });
    setTtsProgressText(`Burmese TTS ready for ${updated.filter((u) => Boolean(u.audioDataUrl)).length}/${updated.length} scenes.`);
    setIsSynthesizingAllTts(false);
  };

  // Optional per-scene "Animate with Veo" (paid key required; falls back to Ken Burns + 0.5s crossfade)
  const handleAnimateSceneWithVeo = async (idx: number) => {
    const sc = scenes[idx];
    if (!sc || animatingVeoSceneId !== null) return;
    setAnimatingVeoSceneId(sc.id);
    setVeoSceneStatusMap((prev) => ({
      ...prev,
      [sc.id]: 'Starting Veo 3 animation...',
    }));

    try {
      const startRes = await fetch('/api/recap/veo-start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: sc.imagePrompt || sc.source_text || sc.translation,
          aspectRatio,
          resolution: '720p',
        }),
      });
      const startData = await startRes.json();
      if (!startRes.ok || !startData.operationName) {
        const reason =
          startData.error || 'Paid Gemini API key required for Veo 3 animation.';
        setVeoPaidDisabledReason(reason);
        setVeoSceneStatusMap((prev) => ({
          ...prev,
          [sc.id]: `Paid key required (${reason}) — using smooth 30fps Ken Burns + 0.5s crossfade.`,
        }));
        return;
      }

      const opName = String(startData.operationName);
      let done = false;
      for (let attempt = 0; attempt < 80; attempt++) {
        await new Promise((r) => window.setTimeout(r, 4500));
        setVeoSceneStatusMap((prev) => ({
          ...prev,
          [sc.id]: `Animating scene clip (#${attempt + 1})...`,
        }));
        const pollRes = await fetch('/api/recap/veo-status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operationName: opName }),
        });
        const pollData = await pollRes.json();
        if (pollData.error) throw new Error(pollData.error);
        if (pollData.done) {
          done = true;
          break;
        }
      }
      if (!done) throw new Error('Veo animation timed out.');

      const dlRes = await fetch('/api/recap/veo-download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationName: opName }),
      });
      if (!dlRes.ok) {
        const errJson = await dlRes.json().catch(() => ({}));
        throw new Error(errJson.error || 'Failed to download Veo clip.');
      }

      const clipBlob = await dlRes.blob();
      const clipUrl = URL.createObjectURL(clipBlob);
      const next = scenes.map((s, i) =>
        i === idx ? { ...s, veoClipUrl: clipUrl } : s
      );
      persistStoryUpdates(next, storyBible);
      setVeoSceneStatusMap((prev) => ({
        ...prev,
        [sc.id]: 'Veo animated clip ready!',
      }));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Veo animation failed';
      setVeoPaidDisabledReason(msg);
      setVeoSceneStatusMap((prev) => ({
        ...prev,
        [sc.id]: `Paid key / Veo unavailable (${msg}) — Ken Burns + 0.5s crossfade active.`,
      }));
    } finally {
      setAnimatingVeoSceneId(null);
    }
  };

  // Export SRT & ZIP of all scene images directly from Story Studio
  const handleDownloadStorySrt = () => {
    const timed = buildStoryProjectTimingUnits(scenes);
    const srt = buildSrtContent(timed, 'mm_only');
    const blob = new Blob([srt], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${currentProject?.id || 'story'}_myanmar.srt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadAllSceneImagesZip = async () => {
    const withImgs = scenes.filter((s) => Boolean(s.imageUrl));
    if (withImgs.length === 0) return;
    const zip = new JSZip();
    for (let i = 0; i < withImgs.length; i++) {
      const imgUrl = withImgs[i].imageUrl!;
      try {
        if (imgUrl.startsWith('data:')) {
          const commaIdx = imgUrl.indexOf(',');
          const header = imgUrl.slice(0, commaIdx);
          const ext = header.includes('jpeg') || header.includes('jpg') ? 'jpg' : 'png';
          zip.file(`scene_${String(i + 1).padStart(3, '0')}.${ext}`, imgUrl.slice(commaIdx + 1), {
            base64: true,
          });
        } else {
          const resp = await fetch(imgUrl);
          const blob = await resp.blob();
          const ext = blob.type.includes('jpeg') ? 'jpg' : 'png';
          zip.file(`scene_${String(i + 1).padStart(3, '0')}.${ext}`, blob);
        }
      } catch {
        // Ignore broken image
      }
    }
    const zipBlob = await zip.generateAsync({ type: 'blob' });
    const url = URL.createObjectURL(zipBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${currentProject?.id || 'story'}_scenes_images.zip`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleReorderScene = (fromIdx: number, toIdx: number) => {
    if (
      fromIdx === toIdx ||
      fromIdx < 0 ||
      toIdx < 0 ||
      fromIdx >= scenes.length ||
      toIdx >= scenes.length
    ) {
      return;
    }
    const copy = [...scenes];
    const [moved] = copy.splice(fromIdx, 1);
    copy.splice(toIdx, 0, moved);
    persistStoryUpdates(copy, storyBible);
  };

  const handleAddBlankScene = () => {
    const newId = scenes.length + 1;
    const added: AtomicSyncUnit = {
      id: newId,
      start: 0,
      end: 6,
      video_start: 0,
      video_end: 6,
      source_text: `Scene ${newId}`,
      translation: 'မြန်မာပုံပြင် စာသားအသစ် ထည့်သွင်းပါ...',
      ttsDuration: 5.0,
      speedFactor: 1.0,
      frameCount30fps: 150,
      syncDriftMs: 0,
      syncAction: 'EXACT_LOCK',
      shotType: 'medium',
      motion: 'zoom-in',
      charactersPresent: storyBible.characters.slice(0, 1).map((c) => c.name),
      imagePrompt: `${storyBible.globalStyleLine || 'Storybook illustration'}. Scene ${newId}.`,
      imageStatus: 'idle',
    };
    persistStoryUpdates([...scenes, added], storyBible);
  };

  const handleOpenMp4Exporter = () => {
    const savedProj = persistStoryUpdates(scenes, storyBible);
    setCurrentProject(savedProj);
    setExportModalState({ isOpen: true, autoStart: false });
  };

  const handleOneClickRenderMp4 = () => {
    const savedProj = persistStoryUpdates(scenes, storyBible);
    setCurrentProject(savedProj);
    setExportModalState({ isOpen: true, autoStart: true });
  };

  const totalEstimatedDurationSec = scenes.reduce(
    (sum, s) => sum + Math.max(2.5, s.ttsDuration || 5),
    0
  );

  return (
    <div className="max-w-[1400px] mx-auto px-3 sm:px-6 py-5 sm:py-8 space-y-6 sm:space-y-8">
      {/* Top Story Studio Bar */}
      <section className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-[#1E2430] pb-5">
        <div className="space-y-1">
          <div className="text-xs text-[#60A5FA] font-medium">
            Story Studio · AI Storybook &amp; Novel Video Director
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white font-myanmar">
            Story Studio (ပုံပြင် / ဝတ္ထု)
          </h1>
          <p className="text-xs sm:text-sm text-[#94A3B8]">
            Paste a story or upload .txt / .docx / .pdf / .epub to build a character-consistent Story Bible, AI illustrations, Burmese narration, and 1080p MP4 export.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {storyProjects.length > 0 && (
            <select
              value={currentProject?.id || ''}
              onChange={(e) => onSelectStoryProject(e.target.value)}
              className="px-3 py-2 bg-[#11151E] border border-[#242B3A] rounded-lg text-xs text-white focus:outline-none focus:border-[#3B82F6] max-w-[240px]"
            >
              {storyProjects.map((sp) => (
                <option key={sp.id} value={sp.id}>
                  Story: {sp.englishTitle}
                </option>
              ))}
            </select>
          )}

          {scenes.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => {
                  setCurrentProject(null);
                  setStoryText('');
                  setTitleHint('');
                  setMyanmarTitleInput('');
                  setUploadedDocName('');
                  setStoryBible({
                    characters: [],
                    locations: [],
                    era: '',
                    globalStyleLine: '',
                    summary: '',
                  });
                  setScenes([]);
                  setErrorBox(null);
                  setVeoSceneStatusMap({});
                }}
                className="px-3 py-2 bg-[#11151E] hover:bg-[#19202E] border border-[#242B3A] text-xs font-medium text-[#CBD5E1] rounded-lg flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5 text-[#34D399]" />
                <span>New Story</span>
              </button>

              <button
                type="button"
                onClick={() => persistStoryUpdates(scenes, storyBible)}
                className="px-3 py-2 bg-[#11151E] hover:bg-[#19202E] border border-[#242B3A] text-xs font-medium text-[#CBD5E1] rounded-lg flex items-center gap-1.5 cursor-pointer"
              >
                <Save className="w-3.5 h-3.5 text-[#60A5FA]" />
                <span>Save Story</span>
              </button>

              <button
                type="button"
                onClick={handleDownloadStorySrt}
                className="px-3 py-2 bg-[#11151E] hover:bg-[#19202E] border border-[#242B3A] text-xs font-medium text-[#CBD5E1] rounded-lg flex items-center gap-1.5 cursor-pointer"
              >
                <FileText className="w-3.5 h-3.5 text-[#60A5FA]" />
                <span>.SRT</span>
              </button>

              <button
                type="button"
                onClick={handleDownloadAllSceneImagesZip}
                disabled={!scenes.some((s) => Boolean(s.imageUrl))}
                className="px-3 py-2 bg-[#11151E] hover:bg-[#19202E] disabled:opacity-40 border border-[#242B3A] text-xs font-medium text-[#CBD5E1] rounded-lg flex items-center gap-1.5 cursor-pointer"
              >
                <ImageIcon className="w-3.5 h-3.5 text-[#FBBF24]" />
                <span>Images .ZIP</span>
              </button>

              <button
                type="button"
                onClick={handleOpenMp4Exporter}
                className="px-4 py-2 bg-[#16A34A] hover:bg-[#15803D] text-white text-xs font-semibold rounded-lg flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export MP4 ({aspectRatio})</span>
              </button>
            </>
          )}
        </div>
      </section>

      {/* Story Studio Sub-Tabs: Single Story vs Episode Series */}
      <div className="flex flex-wrap items-center gap-2 border-b border-[#1E2430] pb-3">
        <button
          type="button"
          onClick={() => setStoryTab('single')}
          className={`px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 cursor-pointer transition-colors font-myanmar ${
            storyTab === 'single'
              ? 'bg-[#3B82F6] text-white'
              : 'bg-[#11151E] border border-[#242B3A] text-[#94A3B8] hover:text-white'
          }`}
        >
          <BookOpen className="w-3.5 h-3.5" />
          <span>Single Story · ဇာတ်လမ်းတစ်ပုဒ်</span>
        </button>

        <button
          type="button"
          onClick={() => setStoryTab('episodes')}
          className={`px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 cursor-pointer transition-colors font-myanmar ${
            storyTab === 'episodes'
              ? 'bg-[#3B82F6] text-white'
              : 'bg-[#11151E] border border-[#242B3A] text-[#94A3B8] hover:text-white'
          }`}
        >
          <Layers className="w-3.5 h-3.5" />
          <span>Episodes / အပိုင်းများ</span>
          {seriesList.length > 0 && (
            <span className="px-1.5 py-0.5 rounded bg-black/25 text-[10px] font-mono-tabular">
              {seriesList.length}
            </span>
          )}
        </button>
      </div>

      {/* Bilingual Error Banner */}
      {errorBox && (
        <div className="p-4 rounded-xl bg-[#3B1D24] border border-[#7F2D3B] space-y-1.5">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-[#FCA5A5] shrink-0 mt-0.5" />
            <div className="space-y-1 flex-1 min-w-0">
              <div className="text-xs font-semibold text-white">
                {errorBox.code ? `[${errorBox.code}] ` : ''}
                {errorBox.en}
              </div>
              <div className="text-xs text-[#FCA5A5] font-myanmar">
                {errorBox.mm}
              </div>
              {errorBox.rateLimitUrl && (
                <div>
                  <a
                    href={errorBox.rateLimitUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#93C5FD] hover:text-white underline"
                  >
                    Check Gemini Free Tier Quota &amp; Limits: {errorBox.rateLimitUrl} ↗
                  </a>
                </div>
              )}
              {errorBox.detail && (
                <div className="text-[11px] font-mono-tabular text-[#FDA4AF]/90 bg-[#271117] border border-[#5C232D] rounded px-2.5 py-1.5 break-words">
                  Detail: {errorBox.detail}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {storyTab === 'episodes' ? (
        <EpisodeSeriesPanel
          seriesList={seriesList}
          selectedSeriesId={selectedSeriesId}
          onSelectSeries={(id) => setSelectedSeriesId(id)}
          onUpdateSeries={handleUpdateSeries}
          storyProjects={storyProjects}
          onSaveEpisodeProject={onCreateOrUpdateStoryProject}
          onOpenEpisodeInEditor={(epProjectId) => {
            onSelectStoryProject(epProjectId);
            setStoryTab('single');
          }}
          onSwitchToInputTab={() => setStoryTab('single')}
        />
      ) : (
        <>

      {/* 1. STORY INPUT & SETTINGS WORKSPACE */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Story Text + Book Upload */}
        <div className="lg:col-span-7 border border-[#1E2430] bg-[#11151E] rounded-xl p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <BookOpen className="w-4 h-4 text-[#60A5FA]" />
              <span>1. Story Book / Novel Text Input</span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setStoryText(SAMPLE_SHORT_STORY_MM)}
                className="px-2.5 py-1 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-[11px] text-[#CBD5E1] rounded cursor-pointer"
              >
                Load Sample Story (Hare &amp; Tortoise)
              </button>

              <label className="px-3 py-1.5 bg-[#1D4ED8] hover:bg-[#2563EB] text-white text-xs font-semibold rounded-lg flex items-center gap-1.5 cursor-pointer">
                {isExtractingDoc ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Upload className="w-3.5 h-3.5" />
                )}
                <span>Upload .txt / .docx / .pdf / .epub</span>
                <input
                  type="file"
                  accept=".txt,.docx,.pdf,.epub,text/plain,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/epub+zip"
                  onChange={handleDocumentUpload}
                  className="hidden"
                />
              </label>
            </div>
          </div>

          {uploadedDocName && (
            <div className="text-xs text-[#4ADE80] font-mono-tabular">
              Loaded document: {uploadedDocName}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] text-[#94A3B8] mb-1">
                Story Title (Optional — auto-detected if blank)
              </label>
              <input
                type="text"
                value={titleHint}
                onChange={(e) => setTitleHint(e.target.value)}
                placeholder="e.g. The Hare and the Tortoise"
                className="w-full px-3 py-2 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-white focus:outline-none focus:border-[#3B82F6]"
              />
            </div>

            <div>
              <label className="block text-[11px] text-[#94A3B8] mb-1 font-myanmar">
                မြန်မာခေါင်းစဉ် (Intro Card တွင် ပြသမည်)
              </label>
              <input
                type="text"
                value={myanmarTitleInput}
                onChange={(e) => setMyanmarTitleInput(e.target.value)}
                placeholder="ဥပမာ - ယုန်နှင့်လိပ် ပြေးပွဲ"
                className="w-full px-3 py-2 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-white font-myanmar focus:outline-none focus:border-[#3B82F6]"
              />
            </div>
          </div>

          <textarea
            rows={8}
            value={storyText}
            onChange={(e) => setStoryText(e.target.value)}
            placeholder="Paste your short story, novel chapters, or Burmese tale here..."
            className="w-full p-3.5 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-sm text-white font-myanmar focus:outline-none focus:border-[#3B82F6]"
          />

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#94A3B8] font-mono-tabular">
            <div className="flex flex-wrap items-center gap-3">
              <span>
                Pages:{' '}
                <strong className="text-white">
                  {isEstimatedPageCount ? `~${effectivePageCount}` : effectivePageCount}
                </strong>
              </span>
              <span>
                Characters:{' '}
                <strong className="text-white">{storyText.length.toLocaleString()}</strong>
              </span>
            </div>
            <span>
              Auto-Detected Language:{' '}
              <strong className="text-[#60A5FA]">{detectedLanguage}</strong>
            </span>
          </div>

          {/* Split into Episodes (Multi-Episode Series) */}
          <div className="pt-3 border-t border-[#1E2430] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-white font-myanmar">
                <Layers className="w-4 h-4 text-[#60A5FA]" />
                <span>Split into episodes · အပိုင်းခွဲ ဇာတ်လမ်းတွဲ ဖန်တီးရန်</span>
              </div>
              <span className="text-[11px] text-[#94A3B8]">
                Sequential cliffhangers · Shared Story Bible
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="p-2.5 rounded-lg bg-[#0B0E14] border border-[#242B3A] space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-[#94A3B8]">Number of episodes (1–20)</span>
                  <span className="font-mono-tabular text-white font-semibold">
                    {episodeSplitCount} ep
                  </span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={20}
                  step={1}
                  value={episodeSplitCount}
                  onChange={(e) => setEpisodeSplitCount(Number(e.target.value))}
                  className="w-full accent-[#3B82F6]"
                />
              </div>

              <div className="p-2.5 rounded-lg bg-[#0B0E14] border border-[#242B3A] space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-[#94A3B8]">Minutes per episode (1–15)</span>
                  <span className="font-mono-tabular text-white font-semibold">
                    {episodeMinutesPerEp} min
                  </span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={15}
                  step={1}
                  value={episodeMinutesPerEp}
                  onChange={(e) => setEpisodeMinutesPerEp(Number(e.target.value))}
                  className="w-full accent-[#3B82F6]"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleSplitIntoEpisodes}
                disabled={isSplittingEpisodes || storyText.trim().length < 20}
                className="px-4 py-2 bg-[#1D4ED8] hover:bg-[#2563EB] disabled:opacity-50 text-white text-xs font-semibold rounded-lg flex items-center gap-2 cursor-pointer font-myanmar"
              >
                {isSplittingEpisodes ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Layers className="w-3.5 h-3.5" />
                )}
                <span>
                  {isSplittingEpisodes
                    ? 'Splitting book into episodes...'
                    : `Split into ${episodeSplitCount} Episodes (အပိုင်း ${mmNumber(episodeSplitCount)} ပိုင်း ခွဲမည်)`}
                </span>
              </button>

              {seriesList.length > 0 && (
                <button
                  type="button"
                  onClick={() => setStoryTab('episodes')}
                  className="px-3 py-2 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-xs text-[#93C5FD] rounded-lg cursor-pointer font-myanmar"
                >
                  Open Episodes Tab ({seriesList.length}) →
                </button>
              )}
            </div>

            {splitStatusText && (
              <div className="text-xs text-[#93C5FD] bg-[#0B0E14] border border-[#1E2430] rounded-lg px-3 py-2">
                {splitStatusText}
              </div>
            )}
          </div>
        </div>

        {/* Right: Narration & Visual Style Options */}
        <div className="lg:col-span-5 border border-[#1E2430] bg-[#11151E] rounded-xl p-4 sm:p-5 space-y-4">
          <div className="text-sm font-semibold text-white">
            2. Adaptation, Voice &amp; Visual Style
          </div>

          {/* Adapt vs Exact */}
          <div className="space-y-1.5">
            <label className="block text-[11px] text-[#94A3B8]">
              Narration Mode
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setAdaptMode('adapt')}
                className={`p-2.5 rounded-lg border text-left text-xs cursor-pointer transition-colors ${
                  adaptMode === 'adapt'
                    ? 'bg-[#17253B] border-[#3B82F6] text-white'
                    : 'bg-[#0B0E14] border-[#242B3A] text-[#94A3B8] hover:text-white'
                }`}
              >
                <div className="font-semibold">Adapt into Storytelling</div>
                <div className="text-[11px] opacity-80 font-myanmar">
                  မြန်မာပုံပြင်စကားပြော ဖန်တီးမည်
                </div>
              </button>

              <button
                type="button"
                onClick={() => setAdaptMode('exact')}
                className={`p-2.5 rounded-lg border text-left text-xs cursor-pointer transition-colors ${
                  adaptMode === 'exact'
                    ? 'bg-[#17253B] border-[#3B82F6] text-white'
                    : 'bg-[#0B0E14] border-[#242B3A] text-[#94A3B8] hover:text-white'
                }`}
              >
                <div className="font-semibold">Use My Text Exactly</div>
                <div className="text-[11px] opacity-80 font-myanmar">
                  မူရင်းစာသားအတိုင်း အတိအကျသုံးမည်
                </div>
              </button>
            </div>
          </div>

          {/* Target Length Slider (1-20 min, default 5) */}
          <div className="space-y-1">
            <div className="flex items-center justify-between text-xs">
              <span className="text-[#94A3B8]">Target Video Length</span>
              <span className="font-mono-tabular text-white font-semibold">
                {targetMinutes} min ({targetMinutes * 60}s)
              </span>
            </div>
            <input
              type="range"
              min={1}
              max={20}
              step={1}
              value={targetMinutes}
              onChange={(e) => setTargetMinutes(Number(e.target.value))}
              className="w-full accent-[#3B82F6]"
            />
          </div>

          {/* Narrator Voice + Aspect Ratio */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <label className="block text-[11px] text-[#94A3B8]">
                  Narrator Voice
                </label>
                <span
                  className={`px-1.5 py-0.5 rounded text-[10px] font-mono-tabular border ${
                    ttsEngine === 'gemini'
                      ? 'bg-[#2A1D12] border-[#D97706]/60 text-[#FBBF24]'
                      : 'bg-[#0F241B] border-[#16A34A]/60 text-[#4ADE80]'
                  }`}
                >
                  {ttsEngine === 'gemini' ? 'Gemini TTS' : 'Edge TTS'}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {(['my-MM-ThihaNeural', 'my-MM-NilarNeural'] as EdgeVoiceId[]).map(
                  (vid) => (
                    <button
                      key={vid}
                      type="button"
                      onClick={() => setVoicePersona(vid)}
                      className={`py-2 px-2 rounded border text-xs font-medium cursor-pointer ${
                        voicePersona === vid
                          ? 'bg-[#3B82F6] border-[#3B82F6] text-white'
                          : 'bg-[#0B0E14] border-[#242B3A] text-[#94A3B8]'
                      }`}
                    >
                      {vid.includes('Thiha') ? 'Thiha (M)' : 'Nilar (F)'}
                    </button>
                  )
                )}
              </div>
            </div>

            <div>
              <label className="block text-[11px] text-[#94A3B8] mb-1">
                Aspect Ratio
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                {(['16:9', '9:16'] as const).map((r) => (
                  <button
                    key={r}
                    type="button"
                    onClick={() => setAspectRatio(r)}
                    className={`py-2 px-2 rounded border text-xs font-mono-tabular font-semibold cursor-pointer ${
                      aspectRatio === r
                        ? 'bg-[#3B82F6] border-[#3B82F6] text-white'
                        : 'bg-[#0B0E14] border-[#242B3A] text-[#94A3B8]'
                    }`}
                  >
                    {r}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Visual Style Presets + Custom Box */}
          <div className="space-y-2">
            <label className="block text-[11px] text-[#94A3B8]">
              Visual Style Preset
            </label>
            <div className="grid grid-cols-2 gap-1.5">
              {VISUAL_STYLE_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => setStylePreset(preset.id)}
                  className={`p-2 rounded-lg border text-left text-xs cursor-pointer transition-colors ${
                    stylePreset === preset.id
                      ? 'bg-[#17253B] border-[#3B82F6] text-white'
                      : 'bg-[#0B0E14] border-[#242B3A] text-[#CBD5E1] hover:border-[#334155]'
                  }`}
                >
                  <div className="font-semibold truncate">{preset.label}</div>
                  <div className="text-[10px] text-[#94A3B8] font-myanmar truncate">
                    {preset.labelMm}
                  </div>
                </button>
              ))}
            </div>

            <input
              type="text"
              value={customStyleText}
              onChange={(e) => setCustomStyleText(e.target.value)}
              placeholder="Optional custom visual style notes (e.g. golden sunset, Ghibli forest, misty rain)..."
              className="w-full px-3 py-2 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-white focus:outline-none focus:border-[#3B82F6]"
            />
          </div>

          <button
            type="button"
            onClick={handleGenerateStoryboard}
            disabled={isBuildingStoryboard}
            className="w-full py-3 px-4 bg-[#3B82F6] hover:bg-[#2563EB] disabled:opacity-50 text-white text-xs sm:text-sm font-semibold rounded-lg flex items-center justify-center gap-2 cursor-pointer"
          >
            {isBuildingStoryboard ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Sparkles className="w-4 h-4" />
            )}
            <span>
              {isBuildingStoryboard
                ? 'Building Story Bible & Storyboard...'
                : 'Generate Story Bible & Storyboard'}
            </span>
          </button>

          {storyboardStatusText && (
            <div className="text-xs text-[#93C5FD] bg-[#0B0E14] border border-[#1E2430] rounded-lg px-3 py-2">
              {storyboardStatusText}
            </div>
          )}
        </div>
      </section>

      {/* 2. STORY BIBLE EDITOR (Editable before generating images) */}
      {(storyBible.characters.length > 0 || scenes.length > 0) && (
        <section className="border border-[#1E2430] bg-[#11151E] rounded-xl p-4 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base sm:text-lg font-bold text-white">
                Story Bible (Editable Character &amp; World Consistency)
              </h2>
              <p className="text-xs text-[#94A3B8]">
                Review or refine character descriptions, era, locations, and global style before generating scene images.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  setStoryBible((prev) => ({
                    ...prev,
                    characters: [
                      ...prev.characters,
                      {
                        id: `char_${Date.now()}`,
                        name: 'New Character',
                        age: 'Young',
                        visualDescription: 'Describe face, hair/fur, outfit, and exact colours...',
                      },
                    ],
                  }))
                }
                className="px-3 py-1.5 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-xs text-white rounded-lg flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Character</span>
              </button>

              <button
                type="button"
                onClick={handleSyncBibleToScenePrompts}
                className="px-3 py-1.5 bg-[#1E293B] hover:bg-[#28354C] border border-[#3B82F6]/40 text-xs font-medium text-[#60A5FA] rounded-lg cursor-pointer"
              >
                Apply Story Bible to Scene Prompts
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div className="md:col-span-2">
              <label className="block text-[11px] text-[#94A3B8] mb-1">
                Global Style Line (Included in every image prompt)
              </label>
              <input
                type="text"
                value={storyBible.globalStyleLine}
                onChange={(e) =>
                  setStoryBible((prev) => ({
                    ...prev,
                    globalStyleLine: e.target.value,
                  }))
                }
                className="w-full px-3 py-2 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-white focus:outline-none focus:border-[#3B82F6]"
              />
            </div>

            <div>
              <label className="block text-[11px] text-[#94A3B8] mb-1">
                Era / Setting Atmosphere
              </label>
              <input
                type="text"
                value={storyBible.era}
                onChange={(e) =>
                  setStoryBible((prev) => ({ ...prev, era: e.target.value }))
                }
                className="w-full px-3 py-2 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-white focus:outline-none focus:border-[#3B82F6]"
              />
            </div>
          </div>

          <div>
            <label className="block text-[11px] text-[#94A3B8] mb-1">
              Locations (comma-separated)
            </label>
            <input
              type="text"
              value={storyBible.locations.join(', ')}
              onChange={(e) =>
                setStoryBible((prev) => ({
                  ...prev,
                  locations: e.target.value
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean),
                }))
              }
              className="w-full px-3 py-2 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-white focus:outline-none focus:border-[#3B82F6]"
            />
          </div>

          {/* Characters Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {storyBible.characters.map((char, cIdx) => (
              <div
                key={char.id}
                className="p-3 bg-[#0B0E14] border border-[#1E2430] rounded-lg space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <input
                    type="text"
                    value={char.name}
                    onChange={(e) => {
                      const val = e.target.value;
                      setStoryBible((prev) => ({
                        ...prev,
                        characters: prev.characters.map((c, i) =>
                          i === cIdx ? { ...c, name: val } : c
                        ),
                      }));
                    }}
                    placeholder="Character Name"
                    className="flex-1 px-2 py-1 bg-[#11151E] border border-[#242B3A] rounded text-xs font-semibold text-white"
                  />
                  <input
                    type="text"
                    value={char.age}
                    onChange={(e) => {
                      const val = e.target.value;
                      setStoryBible((prev) => ({
                        ...prev,
                        characters: prev.characters.map((c, i) =>
                          i === cIdx ? { ...c, age: val } : c
                        ),
                      }));
                    }}
                    placeholder="Age"
                    className="w-20 px-2 py-1 bg-[#11151E] border border-[#242B3A] rounded text-xs text-[#93C5FD]"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setStoryBible((prev) => ({
                        ...prev,
                        characters: prev.characters.filter((_, i) => i !== cIdx),
                      }))
                    }
                    className="text-[#64748B] hover:text-[#F87171] cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                <textarea
                  rows={3}
                  value={char.visualDescription}
                  onChange={(e) => {
                    const val = e.target.value;
                    setStoryBible((prev) => ({
                      ...prev,
                      characters: prev.characters.map((c, i) =>
                        i === cIdx ? { ...c, visualDescription: val } : c
                      ),
                    }));
                  }}
                  placeholder="Fixed visual description (face, hair/fur, outfit, exact colors)"
                  className="w-full p-2 bg-[#11151E] border border-[#242B3A] rounded text-xs text-[#CBD5E1] focus:outline-none focus:border-[#3B82F6]"
                />
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 3. STORYBOARD EDITOR & BATCH GENERATION BAR */}
      {scenes.length > 0 && (
        <section className="space-y-4">
          <div className="border border-[#1E2430] bg-[#11151E] rounded-xl p-4 sm:p-5 space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="space-y-1">
                <h2 className="text-base sm:text-lg font-bold text-white font-myanmar">
                  Storyboard Scenes ({scenes.length} scenes · Est.{' '}
                  <span className="font-mono-tabular">
                    {formatShortTime(totalEstimatedDurationSec)}
                  </span>
                  )
                </h2>
                <p className="text-xs text-[#94A3B8]">
                  Drag cards to reorder, edit Burmese narration or image prompts, generate AI visuals (3 at a time), synthesize TTS, and export MP4 with 0.5s crossfades.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleGenerateAllImages}
                  disabled={isGeneratingImages}
                  className="px-3.5 py-2 bg-[#3B82F6] hover:bg-[#2563EB] disabled:opacity-50 text-white text-xs font-semibold rounded-lg flex items-center gap-1.5 cursor-pointer"
                >
                  {isGeneratingImages ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <ImageIcon className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {isGeneratingImages
                      ? `Generating (${imageGenProgress.done}/${imageGenProgress.total})...`
                      : 'Generate All Images (3x Parallel)'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={handleSynthesizeAllSceneTts}
                  disabled={isSynthesizingAllTts}
                  className="px-3.5 py-2 bg-[#1E293B] hover:bg-[#28354C] disabled:opacity-50 border border-[#3B82F6]/40 text-[#93C5FD] text-xs font-semibold rounded-lg flex items-center gap-1.5 cursor-pointer"
                >
                  {isSynthesizingAllTts ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Volume2 className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {isSynthesizingAllTts ? 'Synthesizing TTS...' : 'Generate All Burmese TTS'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={handleAddBlankScene}
                  className="px-3 py-2 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-xs text-white rounded-lg flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Scene</span>
                </button>

                <button
                  type="button"
                  onClick={handleOneClickRenderMp4}
                  className="px-4 py-2 bg-[#16A34A] hover:bg-[#15803D] text-white text-xs font-semibold rounded-lg flex items-center gap-1.5 cursor-pointer"
                >
                  <Film className="w-3.5 h-3.5" />
                  <span>Render &amp; Download MP4</span>
                </button>
              </div>
            </div>

            {(isGeneratingImages || imageGenProgress.stage || ttsProgressText || veoPaidDisabledReason) && (
              <div className="space-y-2">
                {imageGenProgress.total > 0 && (
                  <div className="p-3 rounded-lg bg-[#0B0E14] border border-[#1E2430] space-y-1.5">
                    <div className="flex items-center justify-between text-xs text-[#93C5FD] font-mono-tabular">
                      <span>{imageGenProgress.stage}</span>
                      <span>
                        {imageGenProgress.done}/{imageGenProgress.total}
                      </span>
                    </div>
                    <div className="w-full h-1.5 bg-[#161C28] rounded-full overflow-hidden">
                      <div
                        style={{
                          width: `${Math.round(
                            (imageGenProgress.done / Math.max(1, imageGenProgress.total)) * 100
                          )}%`,
                        }}
                        className="h-full bg-[#3B82F6] transition-all duration-200"
                      />
                    </div>
                  </div>
                )}

                {ttsProgressText && (
                  <div className="px-3 py-2 rounded-lg bg-[#0B0E14] border border-[#1E2430] text-xs text-[#4ADE80] font-mono-tabular">
                    {ttsProgressText}
                  </div>
                )}

                {veoPaidDisabledReason && (
                  <div className="px-3 py-2 rounded-lg bg-[#1A1D29] border border-[#2D3548] text-xs text-[#CBD5E1]">
                    Veo 3 scene video clips: {veoPaidDisabledReason}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Grid of Editable Scene Cards */}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
            {scenes.map((scene, idx) => {
              const isPreviewing = previewingSceneId === scene.id;
              const isRegen = regeneratingSceneId === scene.id;
              const isAnimVeo = animatingVeoSceneId === scene.id;
              const isGenPending = scene.imageStatus === 'generating' || isRegen;

              return (
                <article
                  key={`${scene.id}-${idx}`}
                  draggable
                  onDragStart={() => setDraggedIdx(idx)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => {
                    if (draggedIdx !== null) {
                      handleReorderScene(draggedIdx, idx);
                    }
                    setDraggedIdx(null);
                  }}
                  className="border border-[#1E2430] bg-[#11151E] rounded-xl overflow-hidden flex flex-col justify-between"
                >
                  <div>
                    {/* Visual Frame Preview (Veo Clip, Generated Image, or Styled Gradient Placeholder) */}
                    <div
                      className={`relative bg-[#07090E] overflow-hidden ${
                        aspectRatio === '9:16' ? 'aspect-[9/12] max-h-80 mx-auto w-full' : 'aspect-video'
                      }`}
                    >
                      {scene.veoClipUrl ? (
                        <video
                          src={scene.veoClipUrl}
                          controls
                          loop
                          muted
                          className="w-full h-full object-cover"
                        />
                      ) : scene.imageUrl ? (
                        <img
                          src={scene.imageUrl}
                          alt={`Scene ${idx + 1}`}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <div className="w-full h-full bg-gradient-to-br from-[#0F172A] via-[#1E293B] to-[#0B0E14] flex flex-col items-center justify-center p-4 text-center space-y-2">
                          <ImageIcon className="w-7 h-7 text-[#60A5FA]/70" />
                          <div className="text-xs font-semibold text-white">
                            Scene {idx + 1} · {scene.shotType || 'medium'} ({scene.motion || 'zoom-in'})
                          </div>
                          <div className="text-[11px] text-[#94A3B8] font-myanmar line-clamp-2">
                            {scene.translation}
                          </div>
                        </div>
                      )}

                      {isGenPending && (
                        <div className="absolute inset-0 bg-black/70 flex flex-col items-center justify-center gap-2 text-xs text-white">
                          <Loader2 className="w-5 h-5 animate-spin text-[#60A5FA]" />
                          <span>Generating scene image...</span>
                        </div>
                      )}

                      <div className="absolute top-2 left-2 right-2 flex items-center justify-between gap-2 text-[11px] font-mono-tabular">
                        <span className="px-2 py-0.5 rounded bg-black/75 text-white flex items-center gap-1 cursor-grab">
                          <GripVertical className="w-3 h-3 text-[#94A3B8]" />
                          Scene {idx + 1} · {scene.ttsDuration.toFixed(1)}s
                        </span>

                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleReorderScene(idx, idx - 1)}
                            disabled={idx === 0}
                            title="Move earlier"
                            className="p-1 rounded bg-black/75 text-[#CBD5E1] hover:text-white disabled:opacity-30 cursor-pointer"
                          >
                            <ArrowUp className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleReorderScene(idx, idx + 1)}
                            disabled={idx === scenes.length - 1}
                            title="Move later"
                            className="p-1 rounded bg-black/75 text-[#CBD5E1] hover:text-white disabled:opacity-30 cursor-pointer"
                          >
                            <ArrowDown className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const next = scenes.filter((_, i) => i !== idx);
                              persistStoryUpdates(next, storyBible);
                            }}
                            title="Delete scene"
                            className="p-1 rounded bg-black/75 text-[#FCA5A5] hover:text-white cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Image Generation Failure Exact Reason (with active styled placeholder) */}
                    {scene.imageError && (
                      <div className="px-3 py-2 bg-[#3B1D24] border-b border-[#6E303D] text-[11px] space-y-0.5">
                        <div className="font-semibold text-[#FECACA]">
                          Image fallback active: {scene.imageError}
                        </div>
                        {scene.imageErrorMm && (
                          <div className="text-[#FCA5A5] font-myanmar">
                            {scene.imageErrorMm}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Card Form Body */}
                    <div className="p-3.5 space-y-3">
                      <div>
                        <div className="flex items-center justify-between text-[11px] text-[#94A3B8] mb-1">
                          <span>Burmese Narration ({scene.translation.length} chars)</span>
                          {scene.audioDataUrl && (
                            <span className="text-[#4ADE80] flex items-center gap-1 font-mono-tabular">
                              <CheckCircle2 className="w-3 h-3" /> TTS Ready
                            </span>
                          )}
                        </div>
                        <textarea
                          rows={3}
                          value={scene.translation}
                          onChange={(e) => {
                            const val = e.target.value;
                            const est = Math.max(2.5, Number((val.length / 9).toFixed(2)));
                            setScenes((prev) =>
                              prev.map((s, i) =>
                                i === idx
                                  ? {
                                      ...s,
                                      translation: val,
                                      audioDataUrl: undefined,
                                      ttsDuration: est,
                                    }
                                  : s
                              )
                            );
                          }}
                          className="w-full p-2 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-white font-myanmar focus:outline-none focus:border-[#3B82F6]"
                        />
                      </div>

                      <div>
                        <label className="block text-[11px] text-[#94A3B8] mb-1">
                          English Visual Prompt (Style + Character Specs)
                        </label>
                        <textarea
                          rows={2}
                          value={scene.imagePrompt || ''}
                          onChange={(e) => {
                            const val = e.target.value;
                            setScenes((prev) =>
                              prev.map((s, i) =>
                                i === idx ? { ...s, imagePrompt: val } : s
                              )
                            );
                          }}
                          className="w-full p-2 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-[11px] text-[#CBD5E1] focus:outline-none focus:border-[#3B82F6]"
                        />
                      </div>

                      <div className="grid grid-cols-3 gap-2">
                        <div>
                          <label className="block text-[10px] text-[#94A3B8] mb-0.5">
                            Shot
                          </label>
                          <select
                            value={scene.shotType || 'medium'}
                            onChange={(e) => {
                              const val = e.target.value as StoryShotType;
                              setScenes((prev) =>
                                prev.map((s, i) =>
                                  i === idx ? { ...s, shotType: val } : s
                                )
                              );
                            }}
                            className="w-full px-1.5 py-1 bg-[#0B0E14] border border-[#242B3A] rounded text-[11px] text-white"
                          >
                            <option value="wide">wide</option>
                            <option value="medium">medium</option>
                            <option value="close-up">close-up</option>
                          </select>
                        </div>

                        <div>
                          <label className="block text-[10px] text-[#94A3B8] mb-0.5">
                            Motion
                          </label>
                          <select
                            value={scene.motion || 'zoom-in'}
                            onChange={(e) => {
                              const val = e.target.value as StoryCameraMotion;
                              setScenes((prev) =>
                                prev.map((s, i) =>
                                  i === idx ? { ...s, motion: val } : s
                                )
                              );
                            }}
                            className="w-full px-1.5 py-1 bg-[#0B0E14] border border-[#242B3A] rounded text-[11px] text-white"
                          >
                            <option value="zoom-in">zoom-in</option>
                            <option value="zoom-out">zoom-out</option>
                            <option value="pan-left">pan-left</option>
                            <option value="pan-right">pan-right</option>
                          </select>
                        </div>

                        <div>
                          <label className="block text-[10px] text-[#94A3B8] mb-0.5">
                            Duration (s)
                          </label>
                          <input
                            type="number"
                            min={2}
                            max={45}
                            step={0.5}
                            value={scene.ttsDuration}
                            onChange={(e) => {
                              const val = Math.max(2, Number(e.target.value) || 4);
                              setScenes((prev) =>
                                prev.map((s, i) =>
                                  i === idx ? { ...s, ttsDuration: val } : s
                                )
                              );
                            }}
                            className="w-full px-1.5 py-1 bg-[#0B0E14] border border-[#242B3A] rounded text-[11px] font-mono-tabular text-white"
                          />
                        </div>
                      </div>

                      {veoSceneStatusMap[scene.id] && (
                        <div className="text-[11px] text-[#93C5FD] bg-[#0B0E14] border border-[#1E2430] rounded px-2 py-1">
                          {veoSceneStatusMap[scene.id]}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Card Footer Action Buttons */}
                  <div className="px-3.5 py-2.5 border-t border-[#1E2430] bg-[#0D1118] flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleRegenerateSingleSceneImage(idx)}
                      disabled={isRegen}
                      className="px-2.5 py-1.5 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-[11px] text-white rounded flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw className={`w-3 h-3 ${isRegen ? 'animate-spin' : ''}`} />
                      <span>Regenerate image</span>
                    </button>

                    <label className="px-2.5 py-1.5 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-[11px] text-[#CBD5E1] rounded flex items-center gap-1 cursor-pointer">
                      <Upload className="w-3 h-3" />
                      <span>Upload</span>
                      <input
                        type="file"
                        accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
                        onChange={(e) => handleUploadCustomSceneImage(idx, e)}
                        className="hidden"
                      />
                    </label>

                    <button
                      type="button"
                      onClick={() => handlePreviewSceneTts(idx)}
                      className="px-2.5 py-1.5 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-[11px] text-[#60A5FA] rounded flex items-center gap-1 cursor-pointer"
                    >
                      {isPreviewing ? (
                        <Square className="w-3 h-3 text-[#F87171]" />
                      ) : (
                        <Play className="w-3 h-3" />
                      )}
                      <span>{isPreviewing ? 'Stop' : 'Preview TTS'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => handleAnimateSceneWithVeo(idx)}
                      disabled={!hasGeminiKey || Boolean(veoPaidDisabledReason) || isAnimVeo}
                      title={
                        veoPaidDisabledReason ||
                        'Animate this scene with Veo 3 (requires paid Gemini API key)'
                      }
                      className="px-2.5 py-1.5 bg-[#17253B] hover:bg-[#1E3354] disabled:opacity-45 border border-[#3B82F6]/40 text-[11px] text-[#93C5FD] rounded flex items-center gap-1 cursor-pointer"
                    >
                      {isAnimVeo ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Wand2 className="w-3 h-3" />
                      )}
                      <span>
                        {veoPaidDisabledReason
                          ? 'Veo (Paid Key Only)'
                          : isAnimVeo
                          ? 'Animating...'
                          : 'Animate with Veo'}
                      </span>
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}
        </>
      )}

      {currentProject && (
        <VideoExportAndVeoModal
          isOpen={exportModalState.isOpen}
          initialMode="export"
          autoStartRender={exportModalState.autoStart}
          onAutoStartConsumed={() =>
            setExportModalState((prev) => ({ ...prev, autoStart: false }))
          }
          project={currentProject}
          customVideoUrl={null}
          onClose={() =>
            setExportModalState({ isOpen: false, autoStart: false })
          }
          onUpdateProject={(updated) => {
            setCurrentProject(updated);
            onCreateOrUpdateStoryProject(updated, { selectAsActive: true });
          }}
          onAttachGeneratedVeoVideo={() => {}}
        />
      )}
    </div>
  );
};
