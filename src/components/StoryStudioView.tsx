import React, { useEffect, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  BookOpen,
  Upload,
  Film,
  Image as ImageIcon,
  Volume2,
  Play,
  Square,
  Trash2,
  Plus,
  RefreshCw,
  Download,
  FileText,
  Loader2,
  AlertTriangle,
  GripVertical,
  CheckCircle2,
  ArrowUp,
  ArrowDown,
  SlidersHorizontal,
  Save,
  Layers,
  ChevronDown,
  ChevronUp,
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

  // NLE UI-only presentation states
  const [selectedSceneIdx, setSelectedSceneIdx] = useState<number>(0);
  const [isBibleExpanded, setIsBibleExpanded] = useState<boolean>(false);
  const [openSections, setOpenSections] = useState<{
    adaptation: boolean;
    voice: boolean;
    visualStyle: boolean;
    aspect: boolean;
    duration: boolean;
  }>({
    adaptation: true,
    voice: true,
    visualStyle: true,
    aspect: true,
    duration: true,
  });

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

  // Compute cumulative timecodes for the storyboard filmstrip
  const sceneTimecodes = scenes.reduce<Array<{ start: number; end: number }>>(
    (acc, sc) => {
      const prevEnd = acc.length > 0 ? acc[acc.length - 1].end : 0;
      const dur = Math.max(2.5, sc.ttsDuration || 5);
      acc.push({ start: prevEnd, end: prevEnd + dur });
      return acc;
    },
    []
  );

  const safeSelectedIdx =
    scenes.length > 0 ? Math.min(selectedSceneIdx, scenes.length - 1) : 0;
  const selectedScene = scenes[safeSelectedIdx];
  const selectedSceneTc = sceneTimecodes[safeSelectedIdx];

  return (
    <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-4 space-y-4 text-[13px]">
      {/* Top Editor Header & Segmented Mode Switch */}
      <section className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-[#2C2F34] pb-3.5">
        <div className="flex flex-wrap items-center gap-4 min-w-0">
          <div className="space-y-0.5 min-w-0">
            <div className="flex items-baseline gap-2">
              <h1 className="text-[18px] font-semibold tracking-tight text-[#E8E9EB]">
                Story Studio
              </h1>
              <span className="text-xs text-[#6B7079] font-myanmar">
                ပုံပြင် / ဝတ္ထု
              </span>
            </div>
            <p className="text-xs text-[#9A9EA6]">
              Edit source text, scene storyboard, Burmese narration, and MP4 output.
            </p>
          </div>

          {/* Single story / Episodes segmented control */}
          <div
            role="tablist"
            aria-label="Story studio workspace mode"
            className="inline-flex items-center bg-[#0F1012] border border-[#2C2F34] rounded-[6px] p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={storyTab === 'single'}
              onClick={() => setStoryTab('single')}
              className={`px-3 py-1 rounded-[4px] text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-colors ${
                storyTab === 'single'
                  ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                  : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
              }`}
            >
              <BookOpen className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>Single story</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={storyTab === 'episodes'}
              onClick={() => setStoryTab('episodes')}
              className={`px-3 py-1 rounded-[4px] text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-colors ${
                storyTab === 'episodes'
                  ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                  : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
              }`}
            >
              <Layers className="w-3.5 h-3.5" strokeWidth={1.75} />
              <span>Episodes</span>
              {seriesList.length > 0 && (
                <span
                  className={`px-1.5 py-0 rounded text-[10px] font-mono-tabular ${
                    storyTab === 'episodes'
                      ? 'bg-black/20 text-[#120E0B]'
                      : 'bg-[#1F2125] text-[#9A9EA6]'
                  }`}
                >
                  {seriesList.length}
                </span>
              )}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {storyProjects.length > 0 && (
            <select
              value={currentProject?.id || ''}
              onChange={(e) => onSelectStoryProject(e.target.value)}
              className="studio-select max-w-[230px]"
              aria-label="Select story project"
            >
              {storyProjects.map((sp) => (
                <option key={sp.id} value={sp.id}>
                  {sp.englishTitle}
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
                  setSelectedSceneIdx(0);
                  setErrorBox(null);
                  setVeoSceneStatusMap({});
                }}
                className="studio-btn-secondary px-2.5 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5 text-[#9A9EA6]" strokeWidth={1.75} />
                <span>New story</span>
              </button>

              <button
                type="button"
                onClick={() => persistStoryUpdates(scenes, storyBible)}
                className="studio-btn-secondary px-2.5 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer"
              >
                <Save className="w-3.5 h-3.5 text-[#9A9EA6]" strokeWidth={1.75} />
                <span>Save</span>
              </button>

              <button
                type="button"
                onClick={handleDownloadStorySrt}
                className="studio-btn-secondary px-2.5 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer"
              >
                <FileText className="w-3.5 h-3.5 text-[#9A9EA6]" strokeWidth={1.75} />
                <span>Export SRT</span>
              </button>

              <button
                type="button"
                onClick={handleDownloadAllSceneImagesZip}
                disabled={!scenes.some((s) => Boolean(s.imageUrl))}
                className="studio-btn-secondary px-2.5 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
              >
                <ImageIcon className="w-3.5 h-3.5 text-[#9A9EA6]" strokeWidth={1.75} />
                <span>Images ZIP</span>
              </button>

              <button
                type="button"
                onClick={handleOpenMp4Exporter}
                className="studio-btn-primary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" strokeWidth={1.75} />
                <span>Export MP4 ({aspectRatio})</span>
              </button>
            </>
          )}
        </div>
      </section>

      {/* Neutral Error Callout (left border status strip) */}
      {errorBox && (
        <div className="bg-[#17181B] border border-[#2C2F34] border-l-[3px] border-l-[#E5534B] rounded-[8px] px-4 py-3 space-y-1.5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <AlertTriangle
                className="w-4 h-4 text-[#E5534B] shrink-0 mt-0.5"
                strokeWidth={1.75}
              />
              <div className="space-y-0.5 min-w-0">
                <div className="text-xs font-semibold text-[#E8E9EB]">
                  {errorBox.en}
                </div>
                <div className="text-xs text-[#9A9EA6] font-myanmar">
                  {errorBox.mm}
                </div>
              </div>
            </div>
            {errorBox.rateLimitUrl && (
              <a
                href={errorBox.rateLimitUrl}
                target="_blank"
                rel="noreferrer"
                className="studio-btn-secondary px-2.5 py-1 text-[11px] shrink-0"
              >
                Quota info
              </a>
            )}
          </div>
          {(errorBox.detail || errorBox.code) && (
            <details className="pl-6">
              <summary className="text-[11px] text-[#6B7079] hover:text-[#9A9EA6] cursor-pointer select-none">
                Details{errorBox.code ? ` (${errorBox.code})` : ''}
              </summary>
              {errorBox.detail && (
                <div className="mt-1.5 text-[11px] font-mono-tabular text-[#9A9EA6] bg-[#0F1012] border border-[#2C2F34] rounded-[6px] px-2.5 py-1.5 break-words">
                  {errorBox.detail}
                </div>
              )}
            </details>
          )}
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
          {/* 1. EDITOR WORKSPACE: LEFT SOURCE PANEL + RIGHT SETTINGS PANELS */}
          <section className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            {/* Left Column: Source Panel */}
            <div className="lg:col-span-7 studio-panel overflow-hidden flex flex-col">
              <div className="px-4 py-2.5 border-b border-[#2C2F34] bg-[#1F2125] flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <BookOpen className="w-4 h-4 text-[#E8833A]" strokeWidth={1.75} />
                  <span className="text-xs font-semibold text-[#E8E9EB]">
                    Source
                  </span>
                  <span className="text-[11px] text-[#6B7079] font-myanmar">
                    မူရင်းဇာတ်လမ်း
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => setStoryText(SAMPLE_SHORT_STORY_MM)}
                  className="text-[11px] text-[#9A9EA6] hover:text-[#E8E9EB] cursor-pointer"
                >
                  Load sample story
                </button>
              </div>

              <div className="p-4 space-y-3">
                {/* Dashed 1px upload dropzone */}
                <label className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-3 border border-dashed border-[#2C2F34] hover:border-[#E8833A]/70 bg-[#0F1012] rounded-[8px] cursor-pointer transition-colors">
                  <div className="flex items-center gap-2.5 min-w-0">
                    {isExtractingDoc ? (
                      <Loader2
                        className="w-4 h-4 text-[#E8833A] animate-spin shrink-0"
                        strokeWidth={1.75}
                      />
                    ) : (
                      <Upload
                        className="w-4 h-4 text-[#9A9EA6] shrink-0"
                        strokeWidth={1.75}
                      />
                    )}
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-[#E8E9EB] truncate">
                        {uploadedDocName
                          ? `Loaded: ${uploadedDocName}`
                          : 'Drop or browse story document (.txt, .docx, .pdf, .epub)'}
                      </div>
                      <div className="text-[11px] text-[#6B7079] font-myanmar">
                        စာအုပ်ဖိုင် ထည့်သွင်းရန် နှိပ်ပါ
                      </div>
                    </div>
                  </div>
                  <span className="studio-btn-secondary px-2.5 py-1 text-[11px] shrink-0 text-center">
                    {isExtractingDoc ? 'Reading...' : 'Choose file'}
                  </span>
                  <input
                    type="file"
                    accept=".txt,.docx,.pdf,.epub,text/plain,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/epub+zip"
                    onChange={handleDocumentUpload}
                    className="hidden"
                  />
                </label>

                {/* Title Inputs */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] text-[#9A9EA6] mb-1">
                      English title <span className="text-[#6B7079]">(optional)</span>
                    </label>
                    <input
                      type="text"
                      value={titleHint}
                      onChange={(e) => setTitleHint(e.target.value)}
                      placeholder="Auto-detected if blank"
                      className="studio-input w-full px-3 py-1.5"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] text-[#9A9EA6] mb-1 font-myanmar">
                      Myanmar title <span className="text-[#6B7079]">· မြန်မာခေါင်းစဉ်</span>
                    </label>
                    <input
                      type="text"
                      value={myanmarTitleInput}
                      onChange={(e) => setMyanmarTitleInput(e.target.value)}
                      placeholder="ဥပမာ - ယုန်နှင့်လိပ် ပြေးပွဲ"
                      className="studio-input w-full px-3 py-1.5 font-myanmar"
                    />
                  </div>
                </div>

                {/* Story Textarea */}
                <textarea
                  rows={8}
                  value={storyText}
                  onChange={(e) => setStoryText(e.target.value)}
                  placeholder="Paste your short story, novel chapters, or Burmese tale here..."
                  className="studio-input w-full min-h-[220px] px-3 py-2 font-myanmar leading-relaxed resize-y block"
                />

                {/* Small grey meta: Pages, Chars, Language */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#6B7079] font-mono-tabular">
                  <div className="flex flex-wrap items-center gap-3">
                    <span>
                      Pages:{' '}
                      <span className="text-[#9A9EA6]">
                        {isEstimatedPageCount ? `~${effectivePageCount}` : effectivePageCount}
                      </span>
                    </span>
                    <span>
                      Characters:{' '}
                      <span className="text-[#9A9EA6]">
                        {storyText.length.toLocaleString()}
                      </span>
                    </span>
                  </div>
                  <span>
                    Language: <span className="text-[#9A9EA6]">{detectedLanguage}</span>
                  </span>
                </div>

                {/* Split into episodes controls */}
                <div className="pt-3 border-t border-[#2C2F34] space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-[#E8E9EB]">
                      <Layers className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
                      <span>Split into episodes</span>
                      <span className="text-[11px] text-[#6B7079] font-myanmar">
                        · အပိုင်းခွဲ ဇာတ်လမ်းတွဲ
                      </span>
                    </div>
                    <span className="text-[11px] text-[#6B7079]">
                      Sequential cliffhangers · Shared Story Bible
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="p-2.5 rounded-[6px] bg-[#0F1012] border border-[#2C2F34] space-y-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[#9A9EA6]">Episodes (1–20)</span>
                        <span className="font-mono-tabular text-[#E8E9EB]">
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
                        className="w-full accent-[#E8833A]"
                      />
                    </div>

                    <div className="p-2.5 rounded-[6px] bg-[#0F1012] border border-[#2C2F34] space-y-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[#9A9EA6]">Length per episode (1–15 min)</span>
                        <span className="font-mono-tabular text-[#E8E9EB]">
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
                        className="w-full accent-[#E8833A]"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={handleSplitIntoEpisodes}
                      disabled={isSplittingEpisodes || storyText.trim().length < 20}
                      className="studio-btn-secondary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                    >
                      {isSplittingEpisodes ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-[#E8833A]" strokeWidth={1.75} />
                      ) : (
                        <Layers className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
                      )}
                      <span>
                        {isSplittingEpisodes
                          ? 'Splitting book into episodes...'
                          : `Split into ${episodeSplitCount} episodes`}
                      </span>
                    </button>

                    {seriesList.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setStoryTab('episodes')}
                        className="studio-btn-ghost px-2.5 py-1.5 text-xs text-[#E8833A] cursor-pointer"
                      >
                        Open Episodes ({seriesList.length})
                      </button>
                    )}
                  </div>

                  {splitStatusText && (
                    <div className="text-xs text-[#9A9EA6] bg-[#0F1012] border border-[#2C2F34] border-l-[3px] border-l-[#E8833A] rounded-[6px] px-3 py-1.5">
                      {splitStatusText}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Right Column: Clean Collapsible Settings Panels */}
            <div className="lg:col-span-5 studio-panel overflow-hidden divide-y divide-[#2C2F34]">
              <div className="px-4 py-2.5 bg-[#1F2125] flex items-center justify-between">
                <span className="text-xs font-semibold text-[#E8E9EB]">
                  Settings
                </span>
                <span className="text-[11px] text-[#6B7079] font-mono-tabular">
                  {aspectRatio} · {targetMinutes}m
                </span>
              </div>

              {/* Section: Adaptation */}
              <div className="px-4 py-3 space-y-2.5">
                <button
                  type="button"
                  onClick={() =>
                    setOpenSections((prev) => ({
                      ...prev,
                      adaptation: !prev.adaptation,
                    }))
                  }
                  className="w-full flex items-center justify-between text-xs font-medium text-[#E8E9EB] cursor-pointer"
                >
                  <span>Adaptation</span>
                  {openSections.adaptation ? (
                    <ChevronUp className="w-3.5 h-3.5 text-[#6B7079]" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 text-[#6B7079]" />
                  )}
                </button>

                {openSections.adaptation && (
                  <div className="space-y-1.5">
                    <div className="grid grid-cols-2 bg-[#0F1012] border border-[#2C2F34] rounded-[6px] p-0.5">
                      <button
                        type="button"
                        onClick={() => setAdaptMode('adapt')}
                        className={`py-1.5 px-2 rounded-[4px] text-xs cursor-pointer transition-colors ${
                          adaptMode === 'adapt'
                            ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                            : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                        }`}
                      >
                        Adapt storytelling
                      </button>
                      <button
                        type="button"
                        onClick={() => setAdaptMode('exact')}
                        className={`py-1.5 px-2 rounded-[4px] text-xs cursor-pointer transition-colors ${
                          adaptMode === 'exact'
                            ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                            : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                        }`}
                      >
                        Exact source text
                      </button>
                    </div>
                    <div className="text-[11px] text-[#6B7079] font-myanmar">
                      {adaptMode === 'adapt'
                        ? 'မြန်မာပုံပြင်စကားပြော ဖန်တီးမည်'
                        : 'မူရင်းစာသားအတိုင်း အတိအကျသုံးမည်'}
                    </div>
                  </div>
                )}
              </div>

              {/* Section: Voice */}
              <div className="px-4 py-3 space-y-2.5">
                <button
                  type="button"
                  onClick={() =>
                    setOpenSections((prev) => ({ ...prev, voice: !prev.voice }))
                  }
                  className="w-full flex items-center justify-between text-xs font-medium text-[#E8E9EB] cursor-pointer"
                >
                  <div className="flex items-center gap-2">
                    <span>Voice</span>
                    <span className="text-[10px] font-mono-tabular text-[#6B7079]">
                      {ttsEngine === 'gemini' ? 'Gemini TTS' : 'Edge TTS'}
                    </span>
                  </div>
                  {openSections.voice ? (
                    <ChevronUp className="w-3.5 h-3.5 text-[#6B7079]" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 text-[#6B7079]" />
                  )}
                </button>

                {openSections.voice && (
                  <div className="grid grid-cols-2 bg-[#0F1012] border border-[#2C2F34] rounded-[6px] p-0.5">
                    {(['my-MM-ThihaNeural', 'my-MM-NilarNeural'] as EdgeVoiceId[]).map(
                      (vid) => (
                        <button
                          key={vid}
                          type="button"
                          onClick={() => setVoicePersona(vid)}
                          className={`py-1.5 px-2 rounded-[4px] text-xs cursor-pointer transition-colors ${
                            voicePersona === vid
                              ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                              : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                          }`}
                        >
                          {vid.includes('Thiha') ? 'Thiha (Male)' : 'Nilar (Female)'}
                        </button>
                      )
                    )}
                  </div>
                )}
              </div>

              {/* Section: Visual style */}
              <div className="px-4 py-3 space-y-2.5">
                <button
                  type="button"
                  onClick={() =>
                    setOpenSections((prev) => ({
                      ...prev,
                      visualStyle: !prev.visualStyle,
                    }))
                  }
                  className="w-full flex items-center justify-between text-xs font-medium text-[#E8E9EB] cursor-pointer"
                >
                  <span>Visual style</span>
                  {openSections.visualStyle ? (
                    <ChevronUp className="w-3.5 h-3.5 text-[#6B7079]" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 text-[#6B7079]" />
                  )}
                </button>

                {openSections.visualStyle && (
                  <div className="space-y-2">
                    <select
                      value={stylePreset}
                      onChange={(e) => setStylePreset(e.target.value)}
                      className="studio-select font-myanmar"
                      aria-label="Visual style preset"
                    >
                      {VISUAL_STYLE_PRESETS.map((preset) => (
                        <option key={preset.id} value={preset.id}>
                          {preset.label} · {preset.labelMm}
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      value={customStyleText}
                      onChange={(e) => setCustomStyleText(e.target.value)}
                      placeholder="Custom visual style notes (optional)..."
                      className="studio-input"
                    />
                  </div>
                )}
              </div>

              {/* Section: Aspect */}
              <div className="px-4 py-3 space-y-2.5">
                <button
                  type="button"
                  onClick={() =>
                    setOpenSections((prev) => ({ ...prev, aspect: !prev.aspect }))
                  }
                  className="w-full flex items-center justify-between text-xs font-medium text-[#E8E9EB] cursor-pointer"
                >
                  <span>Aspect</span>
                  {openSections.aspect ? (
                    <ChevronUp className="w-3.5 h-3.5 text-[#6B7079]" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 text-[#6B7079]" />
                  )}
                </button>

                {openSections.aspect && (
                  <div className="grid grid-cols-2 bg-[#0F1012] border border-[#2C2F34] rounded-[6px] p-0.5">
                    {(['16:9', '9:16'] as const).map((r) => (
                      <button
                        key={r}
                        type="button"
                        onClick={() => setAspectRatio(r)}
                        className={`py-1.5 px-2 rounded-[4px] text-xs font-mono-tabular cursor-pointer transition-colors ${
                          aspectRatio === r
                            ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                            : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                        }`}
                      >
                        {r === '16:9' ? '16:9 Landscape' : '9:16 Vertical'}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Section: Duration */}
              <div className="px-4 py-3 space-y-2.5">
                <button
                  type="button"
                  onClick={() =>
                    setOpenSections((prev) => ({
                      ...prev,
                      duration: !prev.duration,
                    }))
                  }
                  className="w-full flex items-center justify-between text-xs font-medium text-[#E8E9EB] cursor-pointer"
                >
                  <span>Duration</span>
                  {openSections.duration ? (
                    <ChevronUp className="w-3.5 h-3.5 text-[#6B7079]" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 text-[#6B7079]" />
                  )}
                </button>

                {openSections.duration && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[#9A9EA6]">Target video length</span>
                      <span className="font-mono-tabular text-[#E8E9EB]">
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
                      className="w-full accent-[#E8833A]"
                    />
                  </div>
                )}
              </div>

              {/* Generate Action */}
              <div className="p-4 space-y-2.5 bg-[#17181B]">
                <button
                  type="button"
                  onClick={handleGenerateStoryboard}
                  disabled={isBuildingStoryboard}
                  className="w-full py-2.5 px-4 studio-btn-primary text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  {isBuildingStoryboard ? (
                    <Loader2 className="w-4 h-4 animate-spin" strokeWidth={1.75} />
                  ) : (
                    <Film className="w-4 h-4" strokeWidth={1.75} />
                  )}
                  <span>
                    {isBuildingStoryboard
                      ? 'Building Story Bible & Storyboard...'
                      : 'Generate Story Bible & Storyboard'}
                  </span>
                </button>

                {storyboardStatusText && (
                  <div className="text-xs text-[#9A9EA6] bg-[#0F1012] border border-[#2C2F34] border-l-[3px] border-l-[#E8833A] rounded-[6px] px-3 py-1.5">
                    {storyboardStatusText}
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* 2. COLLAPSIBLE STORY BIBLE EDITOR */}
          {(storyBible.characters.length > 0 || scenes.length > 0) && (
            <section className="studio-panel overflow-hidden">
              <div className="px-4 py-2.5 bg-[#1F2125] flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setIsBibleExpanded((prev) => !prev)}
                  className="flex items-center gap-2 text-left cursor-pointer"
                >
                  {isBibleExpanded ? (
                    <ChevronUp className="w-4 h-4 text-[#9A9EA6]" />
                  ) : (
                    <ChevronDown className="w-4 h-4 text-[#9A9EA6]" />
                  )}
                  <span className="text-xs font-semibold text-[#E8E9EB]">
                    Story Bible
                  </span>
                  <span className="text-[11px] font-mono-tabular text-[#6B7079]">
                    {storyBible.characters.length} characters · {storyBible.locations.length} locations
                  </span>
                </button>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setIsBibleExpanded(true);
                      setStoryBible((prev) => ({
                        ...prev,
                        characters: [
                          ...prev.characters,
                          {
                            id: `char_${Date.now()}`,
                            name: 'New Character',
                            age: 'Young',
                            visualDescription:
                              'Describe face, hair/fur, outfit, and exact colours...',
                          },
                        ],
                      }));
                    }}
                    className="studio-btn-secondary px-2.5 py-1 text-[11px] flex items-center gap-1 cursor-pointer"
                  >
                    <Plus className="w-3 h-3" />
                    <span>Add character</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleSyncBibleToScenePrompts}
                    className="studio-btn-secondary px-2.5 py-1 text-[11px] text-[#E8833A] cursor-pointer"
                  >
                    Apply to prompts
                  </button>
                </div>
              </div>

              {isBibleExpanded && (
                <div className="p-4 border-t border-[#2C2F34] space-y-3">
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div className="md:col-span-2">
                      <label className="block text-[11px] text-[#9A9EA6] mb-1">
                        Global style line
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
                        className="studio-input"
                      />
                    </div>

                    <div>
                      <label className="block text-[11px] text-[#9A9EA6] mb-1">
                        Era / atmosphere
                      </label>
                      <input
                        type="text"
                        value={storyBible.era}
                        onChange={(e) =>
                          setStoryBible((prev) => ({ ...prev, era: e.target.value }))
                        }
                        className="studio-input"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] text-[#9A9EA6] mb-1">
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
                      className="studio-input"
                    />
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                    {storyBible.characters.map((char, cIdx) => (
                      <div
                        key={char.id}
                        className="p-2.5 bg-[#0F1012] border border-[#2C2F34] rounded-[6px] space-y-2"
                      >
                        <div className="flex items-center justify-between gap-1.5">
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
                            placeholder="Character name"
                            className="studio-input py-1 px-2 text-xs font-semibold flex-1"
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
                            className="studio-input py-1 px-2 text-xs text-[#E8833A] w-20"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setStoryBible((prev) => ({
                                ...prev,
                                characters: prev.characters.filter((_, i) => i !== cIdx),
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
                          placeholder="Visual description (face, outfit, colors)"
                          className="studio-input py-1.5 px-2 text-xs text-[#9A9EA6]"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}

          {/* 3. STORYBOARD WORKSPACE: FILMSTRIP + RIGHT INSPECTOR */}
          {scenes.length > 0 && (
            <section className="space-y-3">
              {/* Batch Generation Toolbar */}
              <div className="studio-panel p-3.5 space-y-2.5">
                <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                  <div className="flex items-baseline gap-2.5">
                    <h2 className="text-sm font-semibold text-[#E8E9EB]">
                      Storyboard
                    </h2>
                    <span className="text-xs text-[#9A9EA6] font-mono-tabular">
                      {scenes.length} scenes · {formatShortTime(totalEstimatedDurationSec)}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={handleGenerateAllImages}
                      disabled={isGeneratingImages}
                      className="studio-btn-primary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      {isGeneratingImages ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.75} />
                      ) : (
                        <ImageIcon className="w-3.5 h-3.5" strokeWidth={1.75} />
                      )}
                      <span>
                        {isGeneratingImages
                          ? `Generating (${imageGenProgress.done}/${imageGenProgress.total})...`
                          : 'Generate all images'}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={handleSynthesizeAllSceneTts}
                      disabled={isSynthesizingAllTts}
                      className="studio-btn-secondary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      {isSynthesizingAllTts ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-[#E8833A]" strokeWidth={1.75} />
                      ) : (
                        <Volume2 className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
                      )}
                      <span>
                        {isSynthesizingAllTts ? 'Synthesizing voice...' : 'Generate all voice'}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={handleAddBlankScene}
                      className="studio-btn-secondary px-2.5 py-1.5 text-xs flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
                      <span>Add scene</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleOneClickRenderMp4}
                      className="px-3 py-1.5 bg-[#3FB37F] hover:bg-[#359E6E] text-[#120E0B] text-xs font-semibold rounded-[6px] flex items-center gap-1.5 cursor-pointer"
                    >
                      <Film className="w-3.5 h-3.5" strokeWidth={1.75} />
                      <span>Render MP4</span>
                    </button>
                  </div>
                </div>

                {(isGeneratingImages || imageGenProgress.stage || ttsProgressText || veoPaidDisabledReason) && (
                  <div className="space-y-2">
                    {imageGenProgress.total > 0 && (
                      <div className="p-2.5 rounded-[6px] bg-[#0F1012] border border-[#2C2F34] space-y-1.5">
                        <div className="flex items-center justify-between text-[11px] text-[#9A9EA6] font-mono-tabular">
                          <span className="text-[#E8833A]">{imageGenProgress.stage}</span>
                          <span>
                            {imageGenProgress.done}/{imageGenProgress.total}
                          </span>
                        </div>
                        <div className="w-full h-1 bg-[#26292D] rounded-full overflow-hidden">
                          <div
                            style={{
                              width: `${Math.round(
                                (imageGenProgress.done / Math.max(1, imageGenProgress.total)) * 100
                              )}%`,
                            }}
                            className="h-full bg-[#E8833A] transition-all duration-200"
                          />
                        </div>
                      </div>
                    )}

                    {ttsProgressText && (
                      <div className="px-3 py-1.5 rounded-[6px] bg-[#0F1012] border border-[#2C2F34] border-l-[3px] border-l-[#3FB37F] text-xs text-[#9A9EA6] font-mono-tabular">
                        {ttsProgressText}
                      </div>
                    )}

                    {veoPaidDisabledReason && (
                      <div
                        title={veoPaidDisabledReason}
                        className="px-3 py-1.5 rounded-[6px] bg-[#0F1012] border border-[#2C2F34] text-[11px] text-[#6B7079]"
                      >
                        {veoPaidDisabledReason}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Filmstrip (Left) + Scene Inspector (Right) */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
                {/* Filmstrip of 16:9 Thumbnails */}
                <div className="lg:col-span-7 studio-panel p-3 space-y-2.5">
                  <div className="flex items-center justify-between text-[11px] text-[#6B7079]">
                    <span>Filmstrip · click a scene to inspect, drag to reorder</span>
                    <span className="font-mono-tabular">
                      Scene {safeSelectedIdx + 1} / {scenes.length}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                    {scenes.map((scene, idx) => {
                      const isSelected = idx === safeSelectedIdx;
                      const isRegen = regeneratingSceneId === scene.id;
                      const isGenPending = scene.imageStatus === 'generating' || isRegen;
                      const tc = sceneTimecodes[idx];

                      return (
                        <div
                          key={`${scene.id}-${idx}`}
                          role="button"
                          tabIndex={0}
                          draggable
                          onClick={() => setSelectedSceneIdx(idx)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setSelectedSceneIdx(idx);
                            }
                          }}
                          onDragStart={() => setDraggedIdx(idx)}
                          onDragOver={(e) => e.preventDefault()}
                          onDrop={() => {
                            if (draggedIdx !== null) {
                              handleReorderScene(draggedIdx, idx);
                              setSelectedSceneIdx(idx);
                            }
                            setDraggedIdx(null);
                          }}
                          className={`group text-left rounded-[6px] overflow-hidden border transition-colors cursor-pointer bg-[#0F1012] ${
                            isSelected
                              ? 'border-[#E8833A] ring-1 ring-[#E8833A]/40'
                              : 'border-[#2C2F34] hover:border-[#6B7079]'
                          }`}
                        >
                          <div className="relative aspect-video bg-black overflow-hidden">
                            {scene.veoClipUrl ? (
                              <video
                                src={scene.veoClipUrl}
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
                              <div className="w-full h-full bg-[#17181B] flex flex-col items-center justify-center p-2 text-center gap-1">
                                <ImageIcon className="w-4 h-4 text-[#6B7079]" strokeWidth={1.75} />
                                <span className="text-[10px] text-[#6B7079]">
                                  No frame yet
                                </span>
                              </div>
                            )}

                            {isGenPending && (
                              <div className="absolute inset-0 bg-black/70 flex items-center justify-center">
                                <Loader2 className="w-4 h-4 animate-spin text-[#E8833A]" />
                              </div>
                            )}

                            {/* Scene number top-left */}
                            <span
                              className={`absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-[4px] text-[10px] font-mono-tabular flex items-center gap-1 ${
                                isSelected
                                  ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                                  : 'bg-black/80 text-[#E8E9EB]'
                              }`}
                            >
                              <GripVertical className="w-2.5 h-2.5 opacity-70" />
                              {String(idx + 1).padStart(2, '0')}
                            </span>

                            {/* Timecode bottom-right */}
                            <span className="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded-[4px] bg-black/80 text-[10px] font-mono-tabular text-[#E8E9EB]">
                              {tc ? formatShortTime(tc.start) : '00:00'}
                            </span>

                            {/* Status dot top-right */}
                            {scene.audioDataUrl && (
                              <span
                                title="Voice ready"
                                className="absolute top-2 right-2 w-2 h-2 rounded-full bg-[#3FB37F]"
                              />
                            )}
                          </div>

                          <div className="px-2 py-1.5 flex items-center justify-between gap-1.5 border-t border-[#2C2F34]">
                            <span className="text-[11px] text-[#9A9EA6] font-myanmar truncate">
                              {scene.translation || `Scene ${idx + 1}`}
                            </span>
                            <span className="text-[10px] font-mono-tabular text-[#6B7079] shrink-0">
                              {scene.ttsDuration.toFixed(1)}s
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Right Scene Inspector Panel */}
                {selectedScene && (
                  <div className="lg:col-span-5 studio-panel overflow-hidden lg:sticky lg:top-16">
                    <div className="px-4 py-2.5 bg-[#1F2125] border-b border-[#2C2F34] flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-[#E8E9EB]">
                          Scene {String(safeSelectedIdx + 1).padStart(2, '0')} Inspector
                        </span>
                        <span className="text-[11px] font-mono-tabular text-[#6B7079]">
                          {selectedSceneTc
                            ? `${formatShortTime(selectedSceneTc.start)} – ${formatShortTime(
                                selectedSceneTc.end
                              )}`
                            : ''}
                        </span>
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            if (safeSelectedIdx > 0) {
                              handleReorderScene(safeSelectedIdx, safeSelectedIdx - 1);
                              setSelectedSceneIdx(safeSelectedIdx - 1);
                            }
                          }}
                          disabled={safeSelectedIdx === 0}
                          title="Move earlier"
                          className="p-1 rounded-[4px] bg-[#17181B] border border-[#2C2F34] text-[#9A9EA6] hover:text-[#E8E9EB] disabled:opacity-35 cursor-pointer"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (safeSelectedIdx < scenes.length - 1) {
                              handleReorderScene(safeSelectedIdx, safeSelectedIdx + 1);
                              setSelectedSceneIdx(safeSelectedIdx + 1);
                            }
                          }}
                          disabled={safeSelectedIdx === scenes.length - 1}
                          title="Move later"
                          className="p-1 rounded-[4px] bg-[#17181B] border border-[#2C2F34] text-[#9A9EA6] hover:text-[#E8E9EB] disabled:opacity-35 cursor-pointer"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const next = scenes.filter((_, i) => i !== safeSelectedIdx);
                            persistStoryUpdates(next, storyBible);
                            setSelectedSceneIdx(Math.max(0, safeSelectedIdx - 1));
                          }}
                          title="Delete scene"
                          className="p-1 rounded-[4px] bg-[#17181B] border border-[#2C2F34] text-[#9A9EA6] hover:text-[#E5534B] cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Preview Monitor */}
                    <div className="bg-black border-b border-[#2C2F34]">
                      <div
                        className={`relative mx-auto overflow-hidden ${
                          aspectRatio === '9:16' ? 'aspect-[9/12] max-h-64' : 'aspect-video'
                        }`}
                      >
                        {selectedScene.veoClipUrl ? (
                          <video
                            src={selectedScene.veoClipUrl}
                            controls
                            loop
                            muted
                            className="w-full h-full object-cover"
                          />
                        ) : selectedScene.imageUrl ? (
                          <img
                            src={selectedScene.imageUrl}
                            alt={`Scene ${safeSelectedIdx + 1}`}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <div className="w-full h-full bg-[#0F1012] flex flex-col items-center justify-center p-4 text-center gap-1.5">
                            <ImageIcon className="w-6 h-6 text-[#6B7079]" strokeWidth={1.75} />
                            <div className="text-xs text-[#9A9EA6]">
                              Scene {safeSelectedIdx + 1} · {selectedScene.shotType || 'medium'} ({selectedScene.motion || 'zoom-in'})
                            </div>
                          </div>
                        )}

                        {(selectedScene.imageStatus === 'generating' ||
                          regeneratingSceneId === selectedScene.id) && (
                          <div className="absolute inset-0 bg-black/75 flex flex-col items-center justify-center gap-2 text-xs text-[#E8E9EB]">
                            <Loader2 className="w-5 h-5 animate-spin text-[#E8833A]" />
                            <span>Generating scene frame...</span>
                          </div>
                        )}
                      </div>
                    </div>

                    {selectedScene.imageError && (
                      <div className="px-4 py-2 bg-[#17181B] border-b border-[#2C2F34] border-l-[3px] border-l-[#D9A23A] text-[11px] space-y-0.5">
                        <div className="font-medium text-[#E8E9EB]">
                          Fallback visual active: {selectedScene.imageError}
                        </div>
                        {selectedScene.imageErrorMm && (
                          <div className="text-[#9A9EA6] font-myanmar">
                            {selectedScene.imageErrorMm}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="p-4 space-y-3">
                      <div>
                        <div className="flex items-center justify-between text-[11px] text-[#9A9EA6] mb-1">
                          <span>Burmese narration ({selectedScene.translation.length} chars)</span>
                          {selectedScene.audioDataUrl && (
                            <span className="text-[#3FB37F] flex items-center gap-1 font-mono-tabular">
                              <CheckCircle2 className="w-3 h-3" /> Voice ready
                            </span>
                          )}
                        </div>
                        <textarea
                          rows={3}
                          value={selectedScene.translation}
                          onChange={(e) => {
                            const val = e.target.value;
                            const est = Math.max(2.5, Number((val.length / 9).toFixed(2)));
                            setScenes((prev) =>
                              prev.map((s, i) =>
                                i === safeSelectedIdx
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
                          className="studio-input font-myanmar"
                        />
                      </div>

                      <div>
                        <label className="block text-[11px] text-[#9A9EA6] mb-1">
                          Visual prompt
                        </label>
                        <textarea
                          rows={2}
                          value={selectedScene.imagePrompt || ''}
                          onChange={(e) => {
                            const val = e.target.value;
                            setScenes((prev) =>
                              prev.map((s, i) =>
                                i === safeSelectedIdx ? { ...s, imagePrompt: val } : s
                              )
                            );
                          }}
                          className="studio-input text-xs text-[#9A9EA6]"
                        />
                      </div>

                      <div className="grid grid-cols-3 gap-2">
                        <div>
                          <label className="block text-[11px] text-[#9A9EA6] mb-1">
                            Shot
                          </label>
                          <select
                            value={selectedScene.shotType || 'medium'}
                            onChange={(e) => {
                              const val = e.target.value as StoryShotType;
                              setScenes((prev) =>
                                prev.map((s, i) =>
                                  i === safeSelectedIdx ? { ...s, shotType: val } : s
                                )
                              );
                            }}
                            className="studio-select text-xs"
                          >
                            <option value="wide">wide</option>
                            <option value="medium">medium</option>
                            <option value="close-up">close-up</option>
                          </select>
                        </div>

                        <div>
                          <label className="block text-[11px] text-[#9A9EA6] mb-1">
                            Motion
                          </label>
                          <select
                            value={selectedScene.motion || 'zoom-in'}
                            onChange={(e) => {
                              const val = e.target.value as StoryCameraMotion;
                              setScenes((prev) =>
                                prev.map((s, i) =>
                                  i === safeSelectedIdx ? { ...s, motion: val } : s
                                )
                              );
                            }}
                            className="studio-select text-xs"
                          >
                            <option value="zoom-in">zoom-in</option>
                            <option value="zoom-out">zoom-out</option>
                            <option value="pan-left">pan-left</option>
                            <option value="pan-right">pan-right</option>
                          </select>
                        </div>

                        <div>
                          <label className="block text-[11px] text-[#9A9EA6] mb-1">
                            Duration (s)
                          </label>
                          <input
                            type="number"
                            min={2}
                            max={45}
                            step={0.5}
                            value={selectedScene.ttsDuration}
                            onChange={(e) => {
                              const val = Math.max(2, Number(e.target.value) || 4);
                              setScenes((prev) =>
                                prev.map((s, i) =>
                                  i === safeSelectedIdx ? { ...s, ttsDuration: val } : s
                                )
                              );
                            }}
                            className="studio-input font-mono-tabular text-xs"
                          />
                        </div>
                      </div>

                      {veoSceneStatusMap[selectedScene.id] && (
                        <div className="text-[11px] text-[#9A9EA6] bg-[#0F1012] border border-[#2C2F34] border-l-[3px] border-l-[#E8833A] rounded-[6px] px-2.5 py-1.5">
                          {veoSceneStatusMap[selectedScene.id]}
                        </div>
                      )}

                      {/* Inspector Actions */}
                      <div className="pt-2 border-t border-[#2C2F34] flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleRegenerateSingleSceneImage(safeSelectedIdx)}
                          disabled={regeneratingSceneId === selectedScene.id}
                          className="studio-btn-secondary px-2.5 py-1.5 text-[11px] flex items-center gap-1 cursor-pointer"
                        >
                          <RefreshCw
                            className={`w-3 h-3 ${
                              regeneratingSceneId === selectedScene.id ? 'animate-spin' : ''
                            }`}
                          />
                          <span>Regenerate image</span>
                        </button>

                        <label className="studio-btn-secondary px-2.5 py-1.5 text-[11px] flex items-center gap-1 cursor-pointer">
                          <Upload className="w-3 h-3" />
                          <span>Upload</span>
                          <input
                            type="file"
                            accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
                            onChange={(e) => handleUploadCustomSceneImage(safeSelectedIdx, e)}
                            className="hidden"
                          />
                        </label>

                        <button
                          type="button"
                          onClick={() => handlePreviewSceneTts(safeSelectedIdx)}
                          className="studio-btn-secondary px-2.5 py-1.5 text-[11px] flex items-center gap-1 cursor-pointer"
                        >
                          {previewingSceneId === selectedScene.id ? (
                            <Square className="w-3 h-3 text-[#E5534B]" />
                          ) : (
                            <Play className="w-3 h-3 text-[#E8833A]" />
                          )}
                          <span>
                            {previewingSceneId === selectedScene.id ? 'Stop' : 'Preview voice'}
                          </span>
                        </button>

                        <button
                          type="button"
                          onClick={() => handleAnimateSceneWithVeo(safeSelectedIdx)}
                          disabled={
                            !hasGeminiKey ||
                            Boolean(veoPaidDisabledReason) ||
                            animatingVeoSceneId === selectedScene.id
                          }
                          title={
                            veoPaidDisabledReason ||
                            'Animate this scene with Veo 3 (requires paid Gemini API key)'
                          }
                          className="studio-btn-secondary px-2.5 py-1.5 text-[11px] text-[#E8833A] disabled:opacity-45 flex items-center gap-1 cursor-pointer"
                        >
                          {animatingVeoSceneId === selectedScene.id ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <SlidersHorizontal className="w-3 h-3" />
                          )}
                          <span>
                            {veoPaidDisabledReason
                              ? 'Veo (Paid key)'
                              : animatingVeoSceneId === selectedScene.id
                              ? 'Animating...'
                              : 'Animate with Veo'}
                          </span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}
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
