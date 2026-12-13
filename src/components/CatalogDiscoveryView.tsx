import React, { useMemo, useState } from 'react';
import {
  Search,
  Play,
  SlidersHorizontal,
  ArrowUpRight,
  Volume2,
  Film,
  Sparkles,
  Check,
  RotateCcw,
  Download,
  Video,
  Link2,
  Upload,
  FileText,
  Trash2,
  Eye,
} from 'lucide-react';
import { MovieRecapProject, RecapCategory } from '../data/recapCatalog';
import { VideoExportAndVeoModal } from './VideoExportAndVeoModal';
import { JobInputTab, JobMode } from './NewRecapJobModal';
import {
  EdgeVoiceId,
  OutputRatio,
  formatShortTime,
  mmNumber,
} from '../utils/smartSyncEngine';

interface CatalogDiscoveryViewProps {
  projects: MovieRecapProject[];
  activeProjectId: string;
  showDemoProjects: boolean;
  onToggleShowDemoProjects: (next: boolean) => void;
  userProjectCount: number;
  attachedVideoUrls: Record<string, string>;
  onAttachLocalVideoFile?: (projectId: string, file: File) => void;
  onSelectProjectForStudio: (projectId: string, jumpToSegmentId?: number) => void;
  onSelectProjectForWorkbench: (projectId: string) => void;
  onUpdateProject: (updated: MovieRecapProject) => void;
  onDeleteProject: (projectId: string) => void;
  onOpenNewJobModal: (options?: {
    youtubeUrl?: string;
    inputTab?: JobInputTab;
    jobMode?: JobMode;
  }) => void;
}

const CATEGORIES: Array<'All' | RecapCategory> = [
  'All',
  'Sci-Fi & Thriller',
  'Horror & Mystery',
  'Crime & Heist',
  'K-Drama Suspense',
  'Survival & Disaster',
];

const RATIOS: Array<'All' | OutputRatio> = ['All', '16:9', '9:16', '1:1'];

export const CatalogDiscoveryView: React.FC<CatalogDiscoveryViewProps> = ({
  projects,
  activeProjectId,
  showDemoProjects,
  onToggleShowDemoProjects,
  userProjectCount,
  attachedVideoUrls,
  onAttachLocalVideoFile,
  onSelectProjectForStudio,
  onUpdateProject,
  onDeleteProject,
  onOpenNewJobModal,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [quickYoutubeUrl, setQuickYoutubeUrl] = useState('');
  const [quickMode, setQuickMode] = useState<JobMode>('recap');
  const [catalogVideoModal, setCatalogVideoModal] = useState<{
    isOpen: boolean;
    mode: 'export' | 'veo';
    autoStart?: boolean;
  }>({ isOpen: false, mode: 'export', autoStart: false });
  const [selectedCategory, setSelectedCategory] = useState<'All' | RecapCategory>('All');
  const [selectedRatio, setSelectedRatio] = useState<'All' | OutputRatio>('All');
  const [selectedVoice, setSelectedVoice] = useState<'All' | EdgeVoiceId>('All');
  const [selectedOrigin, setSelectedOrigin] = useState<string>('All');
  const [sortBy, setSortBy] = useState<'year' | 'duration' | 'units' | 'accuracy'>('year');

  const [spotlightId, setSpotlightId] = useState<string>(
    activeProjectId || projects[0]?.id || ''
  );
  const [spotlightSegIndex, setSpotlightSegIndex] = useState<number>(0);
  const [isSynthesizingPreview, setIsSynthesizingPreview] = useState(false);
  const [previewAudioUrl, setPreviewAudioUrl] = useState<string | null>(null);
  const [spotlightTtsEngine, setSpotlightTtsEngine] = useState<'edge' | 'gemini'>('edge');
  const [imageErrors, setImageErrors] = useState<Record<string, boolean>>({});

  const spotlightProject = useMemo(
    () => projects.find((p) => p.id === spotlightId) || projects[0],
    [projects, spotlightId]
  );

  const origins = useMemo(() => {
    const set = new Set<string>(projects.map((p) => p.originCountry));
    return ['All', ...Array.from(set)];
  }, [projects]);

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    const matched = projects
      .map((project) => {
        if (selectedCategory !== 'All' && project.category !== selectedCategory) return null;
        if (selectedRatio !== 'All' && project.overlays.outputRatio !== selectedRatio) return null;
        if (selectedVoice !== 'All' && project.voicePersona !== selectedVoice) return null;
        if (selectedOrigin !== 'All' && project.originCountry !== selectedOrigin) return null;

        if (!q) {
          return { project, matchedSegment: null as MovieRecapProject['units'][0] | null };
        }

        const inHeader =
          project.englishTitle.toLowerCase().includes(q) ||
          project.myanmarTitle.toLowerCase().includes(q) ||
          project.category.toLowerCase().includes(q) ||
          project.myanmarCategory.toLowerCase().includes(q) ||
          project.director.toLowerCase().includes(q) ||
          project.loglineEn.toLowerCase().includes(q) ||
          project.loglineMm.toLowerCase().includes(q) ||
          project.subgenres.some((s) => s.toLowerCase().includes(q)) ||
          project.storyContext.characters.some((c) => c.toLowerCase().includes(q)) ||
          project.storyContext.terms.some((t) => t.toLowerCase().includes(q));

        const matchedSegment =
          project.units.find(
            (u) =>
              u.source_text.toLowerCase().includes(q) ||
              u.translation.toLowerCase().includes(q)
          ) || null;

        if (!inHeader && !matchedSegment) return null;
        return { project, matchedSegment };
      })
      .filter(
        (
          item
        ): item is {
          project: MovieRecapProject;
          matchedSegment: MovieRecapProject['units'][0] | null;
        } => item !== null
      );

    matched.sort((a, b) => {
      if (sortBy === 'year') return b.project.releaseYear - a.project.releaseYear;
      if (sortBy === 'duration')
        return b.project.recapDurationMinutes - a.project.recapDurationMinutes;
      if (sortBy === 'units') return b.project.units.length - a.project.units.length;
      return b.project.syncAccuracyPercent - a.project.syncAccuracyPercent;
    });

    return matched;
  }, [
    projects,
    searchQuery,
    selectedCategory,
    selectedRatio,
    selectedVoice,
    selectedOrigin,
    sortBy,
  ]);

  const currentSpotlightUnit =
    spotlightProject?.units[spotlightSegIndex] || spotlightProject?.units[0];

  const handlePlaySpotlightVoice = async () => {
    if (!currentSpotlightUnit || !spotlightProject || isSynthesizingPreview) return;
    setIsSynthesizingPreview(true);
    setPreviewAudioUrl(null);
    try {
      const res = await fetch('/api/recap/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: currentSpotlightUnit.translation || currentSpotlightUnit.source_text,
          voicePersona: spotlightProject.voicePersona,
          shortPauses: spotlightProject.overlays.shortPauses,
          ratePercent: spotlightProject.edgeRatePercent,
        }),
      });
      const data = await res.json();
      if (res.ok && data.audioDataUrl) {
        if (data.engine === 'gemini' || data.engine === 'edge') {
          setSpotlightTtsEngine(data.engine);
        }
        setPreviewAudioUrl(data.audioDataUrl);
        const audio = new Audio(data.audioDataUrl);
        audio.play().catch(() => {});
      }
    } catch {
      // Handled gracefully
    } finally {
      setIsSynthesizingPreview(false);
    }
  };

  const resetFilters = () => {
    setSearchQuery('');
    setSelectedCategory('All');
    setSelectedRatio('All');
    setSelectedVoice('All');
    setSelectedOrigin('All');
  };

  const hasActiveFilters =
    searchQuery.trim() !== '' ||
    selectedCategory !== 'All' ||
    selectedRatio !== 'All' ||
    selectedVoice !== 'All' ||
    selectedOrigin !== 'All';

  const handleQuickYoutubeSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onOpenNewJobModal({
      youtubeUrl: quickYoutubeUrl.trim(),
      inputTab: 'link',
      jobMode: quickMode,
    });
  };

  return (
    <div className="max-w-[1400px] mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-8 sm:space-y-12">
      {/* Top Workspace Control Bar: User Jobs vs Show Demo Projects Toggle */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border border-[#1E2430] bg-[#11151E] rounded-xl px-4 py-3">
        <div className="flex flex-wrap items-center gap-2 text-xs text-[#CBD5E1]">
          <span className="font-semibold text-white">
            Your Recap Projects ({userProjectCount})
          </span>
          <span aria-hidden="true" className="text-[#475569]">
            ·
          </span>
          <span className="text-[#94A3B8] font-myanmar">
            သင့်ကိုယ်ပိုင် Recap များကို browser နှင့် server တွင် အလိုအလျောက် သိမ်းဆည်းပေးပါသည်
          </span>
        </div>

        <label className="flex items-center gap-2.5 cursor-pointer self-start sm:self-auto shrink-0 select-none">
          <input
            type="checkbox"
            checked={showDemoProjects}
            onChange={(e) => onToggleShowDemoProjects(e.target.checked)}
            className="sr-only"
          />
          <span
            className={`w-9 h-5 rounded-full transition-colors p-0.5 flex items-center ${
              showDemoProjects ? 'bg-[#3B82F6] justify-end' : 'bg-[#242B3A] justify-start'
            }`}
          >
            <span className="w-4 h-4 rounded-full bg-white shadow-xs" />
          </span>
          <span className="text-xs font-medium text-[#CBD5E1] flex items-center gap-1.5">
            <Eye className="w-3.5 h-3.5 text-[#60A5FA]" />
            <span>Show demo projects (5)</span>
          </span>
        </label>
      </div>

      {/* FRIENDLY EMPTY STATE WHEN NO JOBS EXIST */}
      {projects.length === 0 ? (
        <section className="border border-[#1E2430] bg-[#11151E] rounded-2xl p-6 sm:p-10 lg:p-12 text-center space-y-6">
          <div className="max-w-2xl mx-auto space-y-3">
            <div className="w-12 h-12 rounded-xl bg-[#162033] border border-[#2B3B55] flex items-center justify-center text-[#60A5FA] mx-auto">
              <Link2 className="w-6 h-6" />
            </div>
            <h1 className="text-xl sm:text-3xl font-bold text-white tracking-tight font-myanmar">
              Paste a YouTube link to start your Myanmar Movie Recap
            </h1>
            <p className="text-xs sm:text-sm text-[#94A3B8] font-myanmar max-w-xl mx-auto">
              YouTube ဗီဒီယိုလင့်ခ် ထည့်သွင်းရုံဖြင့် Gemini မှ အင်္ဂလိပ်စာသားများကို အချိန်မှတ်တမ်းနှင့်တကွ ထုတ်ယူပြီး မြန်မာနောက်ခံစကားပြော + အသံသွင်းခြင်းကို အလိုအလျောက် ပြုလုပ်ပေးပါမည်။
            </p>
          </div>

          <form
            onSubmit={handleQuickYoutubeSubmit}
            className="max-w-2xl mx-auto space-y-3"
          >
            {/* Mode Pills */}
            <div className="inline-grid grid-cols-2 gap-1.5 p-1 bg-[#0B0E14] border border-[#242B3A] rounded-lg">
              <button
                type="button"
                onClick={() => setQuickMode('recap')}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer font-myanmar ${
                  quickMode === 'recap'
                    ? 'bg-[#3B82F6] text-white'
                    : 'text-[#94A3B8] hover:text-white'
                }`}
              >
                Recap (အကျဉ်းချုပ်)
              </button>
              <button
                type="button"
                onClick={() => setQuickMode('translate')}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer font-myanmar ${
                  quickMode === 'translate'
                    ? 'bg-[#3B82F6] text-white'
                    : 'text-[#94A3B8] hover:text-white'
                }`}
              >
                Translate (ဘာသာပြန်)
              </button>
            </div>

            <div className="flex flex-col sm:flex-row gap-2.5">
              <div className="relative flex-1">
                <Link2 className="w-4 h-4 text-[#64748B] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="url"
                  value={quickYoutubeUrl}
                  onChange={(e) => setQuickYoutubeUrl(e.target.value)}
                  placeholder="https://www.youtube.com/watch?v=... or https://youtu.be/..."
                  className="w-full pl-10 pr-4 py-3 bg-[#0B0E14] border border-[#2B3548] rounded-xl text-xs sm:text-sm text-white placeholder-[#64748B] focus:outline-none focus:border-[#3B82F6]"
                />
              </div>
              <button
                type="submit"
                className="px-5 py-3 bg-[#3B82F6] hover:bg-[#2563EB] text-white text-xs sm:text-sm font-semibold rounded-xl flex items-center justify-center gap-2 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <Sparkles className="w-4 h-4" />
                <span>Paste & Analyze Video</span>
              </button>
            </div>
          </form>

          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-2">
            <button
              type="button"
              onClick={() => onOpenNewJobModal({ inputTab: 'upload', jobMode: quickMode })}
              className="px-3.5 py-2 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-xs font-medium text-[#E7EAF0] rounded-lg flex items-center gap-1.5 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5 text-[#60A5FA]" />
              <span>Upload MP4 / MOV / WEBM</span>
            </button>

            <button
              type="button"
              onClick={() => onOpenNewJobModal({ inputTab: 'srt', jobMode: quickMode })}
              className="px-3.5 py-2 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-xs font-medium text-[#E7EAF0] rounded-lg flex items-center gap-1.5 cursor-pointer"
            >
              <FileText className="w-3.5 h-3.5 text-[#60A5FA]" />
              <span>Import .SRT / Transcript</span>
            </button>

            <button
              type="button"
              onClick={() => onToggleShowDemoProjects(true)}
              className="px-3.5 py-2 bg-[#0B0E14] hover:bg-[#19202E] border border-[#242B3A] text-xs font-medium text-[#94A3B8] hover:text-white rounded-lg flex items-center gap-1.5 cursor-pointer"
            >
              <Eye className="w-3.5 h-3.5" />
              <span>Show 5 demo projects</span>
            </button>
          </div>
        </section>
      ) : (
        <>
          {/* HERO SPOTLIGHT: 2-Column Split */}
          {spotlightProject && (
            <section className="border border-[#1E2430] bg-[#11151E] rounded-xl p-4 sm:p-6 lg:p-8">
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8 items-stretch">
                {/* Left Column */}
                <div className="lg:col-span-6 flex flex-col justify-between space-y-5">
                  <div className="space-y-3 sm:space-y-4">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[#94A3B8]">
                      <span className="text-[#60A5FA] font-medium">
                        {spotlightProject.category}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-myanmar">{spotlightProject.myanmarCategory}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-tabular">{spotlightProject.releaseYear}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-tabular">
                        Ratio {spotlightProject.overlays.outputRatio}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {spotlightProject.voicePersona === 'my-MM-ThihaNeural'
                          ? 'Thiha (Male)'
                          : 'Nilar (Female)'}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-mono-tabular border ${
                          (spotlightProject.ttsEngine || spotlightTtsEngine) === 'gemini'
                            ? 'bg-[#2A1D12] border-[#D97706]/60 text-[#FBBF24]'
                            : 'bg-[#0F241B] border-[#16A34A]/60 text-[#4ADE80]'
                        }`}
                      >
                        {(spotlightProject.ttsEngine || spotlightTtsEngine) === 'gemini'
                          ? 'Gemini TTS'
                          : 'Edge TTS'}
                      </span>
                    </div>

                    <div className="space-y-2">
                      <h1 className="text-xl sm:text-3xl lg:text-4xl font-bold tracking-tight text-white font-myanmar break-words">
                        {spotlightProject.myanmarTitle}
                      </h1>
                      <p className="text-sm sm:text-lg font-medium text-[#CBD5E1]">
                        {spotlightProject.englishTitle} — Directed by {spotlightProject.director}
                      </p>
                    </div>

                    <p className="text-xs sm:text-sm text-[#94A3B8] font-myanmar max-w-[68ch]">
                      {spotlightProject.loglineMm}
                    </p>
                  </div>

                  {/* Live Synchronized Atomic Unit Preview Box */}
                  {currentSpotlightUnit && (
                    <div className="border border-[#222938] bg-[#0B0E14] rounded-lg p-3.5 sm:p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#94A3B8]">
                        <div className="flex flex-wrap items-center gap-2 font-mono-tabular">
                          <span className="text-white font-medium">
                            ID {String(currentSpotlightUnit.id).padStart(5, '0')}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {formatShortTime(currentSpotlightUnit.video_start)} →{' '}
                            {formatShortTime(currentSpotlightUnit.video_end)}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="text-[#60A5FA]">
                            Sync {currentSpotlightUnit.speedFactor.toFixed(2)}x
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-1">
                          {spotlightProject.units.slice(0, 8).map((u, idx) => (
                            <button
                              key={u.id}
                              onClick={() => {
                                setSpotlightSegIndex(idx);
                                setPreviewAudioUrl(null);
                              }}
                              className={`w-6 h-6 rounded text-xs font-mono-tabular transition-colors cursor-pointer ${
                                idx === spotlightSegIndex
                                  ? 'bg-[#3B82F6] text-white font-semibold'
                                  : 'bg-[#161B26] text-[#94A3B8] hover:text-white'
                              }`}
                              title={`Jump to Segment #${u.id}`}
                            >
                              {idx + 1}
                            </button>
                          ))}
                        </div>
                      </div>

                      <p className="text-xs sm:text-sm text-white font-myanmar">
                        “{currentSpotlightUnit.translation || currentSpotlightUnit.source_text}”
                      </p>
                      <p className="text-xs text-[#64748B] italic">
                        EN Source: “{currentSpotlightUnit.source_text}”
                      </p>

                      {previewAudioUrl && (
                        <audio controls src={previewAudioUrl} className="w-full h-8 mt-2" />
                      )}
                    </div>
                  )}

                  {/* Primary CTA & Studio Actions */}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      onClick={() => onSelectProjectForStudio(spotlightProject.id)}
                      className="px-3.5 sm:px-4 py-2.5 bg-[#3B82F6] hover:bg-[#2563EB] text-white text-xs sm:text-sm font-medium rounded-lg transition-colors flex items-center gap-2 cursor-pointer"
                    >
                      <SlidersHorizontal className="w-4 h-4 shrink-0" />
                      <span>Open in Studio</span>
                    </button>

                    {(spotlightProject.sourceType === 'youtube' ||
                      Boolean(spotlightProject.sourceYoutubeUrl)) && (
                      <button
                        onClick={() =>
                          setCatalogVideoModal({
                            isOpen: true,
                            mode: 'export',
                            autoStart: Boolean(
                              attachedVideoUrls[spotlightProject.id] ||
                                spotlightProject.sourceVideoUrl
                            ),
                          })
                        }
                        className="px-3.5 sm:px-4 py-2.5 bg-[#16A34A] hover:bg-[#15803D] text-white text-xs sm:text-sm font-semibold rounded-lg transition-colors flex items-center gap-2 cursor-pointer"
                      >
                        <Sparkles className="w-4 h-4 shrink-0" />
                        <span>Make 5-min Recap MP4</span>
                      </button>
                    )}

                    <button
                      onClick={() =>
                        setCatalogVideoModal({
                          isOpen: true,
                          mode: 'export',
                          autoStart: false,
                        })
                      }
                      className="px-3.5 sm:px-4 py-2.5 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-[#E7EAF0] text-xs sm:text-sm font-medium rounded-lg transition-colors flex items-center gap-2 cursor-pointer"
                    >
                      <Download className="w-4 h-4 text-[#4ADE80] shrink-0" />
                      <span>Export Video</span>
                    </button>

                    <button
                      onClick={() => setCatalogVideoModal({ isOpen: true, mode: 'veo' })}
                      className="px-3 py-2.5 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-[#E7EAF0] text-xs sm:text-sm font-medium rounded-lg transition-colors flex items-center gap-2 cursor-pointer"
                    >
                      <Video className="w-4 h-4 text-[#60A5FA] shrink-0" />
                      <span>Veo 3 Scene</span>
                    </button>

                    <button
                      onClick={handlePlaySpotlightVoice}
                      disabled={isSynthesizingPreview}
                      className="px-3 py-2.5 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-[#E7EAF0] text-xs sm:text-sm font-medium rounded-lg transition-colors flex items-center gap-2 cursor-pointer disabled:opacity-50"
                    >
                      <Volume2 className="w-4 h-4 text-[#60A5FA] shrink-0" />
                      <span>
                        {isSynthesizingPreview ? 'Synthesizing...' : 'Listen TTS'}
                      </span>
                    </button>
                  </div>
                </div>

                {/* Right Column: Cinematic Frame Preview */}
                <div className="lg:col-span-6 flex flex-col">
                  <div className="relative flex-1 min-h-[240px] sm:min-h-[280px] lg:h-full rounded-lg overflow-hidden border border-[#242B3A] bg-[#080A0F] group">
                    {!imageErrors[spotlightProject.id] ? (
                      <img
                        src={spotlightProject.thumbnailUrl}
                        alt={spotlightProject.englishTitle}
                        referrerPolicy="no-referrer"
                        onError={() =>
                          setImageErrors((prev) => ({
                            ...prev,
                            [spotlightProject.id]: true,
                          }))
                        }
                        className={`w-full h-full object-cover transition-transform duration-300 ${
                          spotlightProject.overlays.mirrorVideo ? '-scale-x-100' : ''
                        }`}
                      />
                    ) : (
                      <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-[#131926] to-[#0B0E14] p-6 text-center">
                        <Film className="w-10 h-10 text-[#3B82F6] mb-2" />
                        <span className="text-sm font-myanmar text-white">
                          {spotlightProject.myanmarTitle}
                        </span>
                      </div>
                    )}

                    <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/30 to-black/60 pointer-events-none" />

                    <div className="absolute top-3 inset-x-3 flex items-center justify-between gap-2 pointer-events-none">
                      <div className="bg-black/75 border border-white/15 px-3 py-1 rounded text-xs sm:text-sm font-myanmar text-[#FBBF24] font-semibold shadow-sm max-w-[72%]">
                        {spotlightProject.overlays.titleText}
                      </div>
                      {spotlightProject.overlays.logoEnabled && (
                        <span className="text-[10px] sm:text-[11px] font-mono-tabular tracking-wider text-white/90 bg-black/60 px-2 py-1 rounded border border-white/10 shrink-0">
                          {spotlightProject.overlays.logoTextOrUrl}
                        </span>
                      )}
                    </div>

                    <div className="absolute bottom-3 inset-x-3 space-y-2 pointer-events-none">
                      <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] sm:text-xs text-white/80 font-mono-tabular">
                        <span className="font-myanmar text-[#60A5FA] font-medium">
                          {spotlightProject.overlays.extraText} · အပိုင်း (
                          {mmNumber(spotlightProject.overlays.currentEpisodeIndex)})
                        </span>
                        <span>
                          Smart Sync {spotlightProject.syncAccuracyPercent}%
                        </span>
                      </div>
                      {currentSpotlightUnit && (
                        <div className="bg-black/80 backdrop-blur-xs border border-white/15 rounded px-3 py-2 text-center">
                          <p className="text-xs sm:text-sm text-white font-myanmar">
                            {currentSpotlightUnit.translation || currentSpotlightUnit.source_text}
                          </p>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* 4-Column Pipeline Telemetry Strip */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-6 pt-5 mt-5 border-t border-[#1E2430]">
                <div>
                  <div className="text-xs text-[#94A3B8]">Segmentation Profile</div>
                  <div className="text-xs sm:text-sm font-semibold text-white font-mono-tabular mt-0.5">
                    v23_v2_local_sync (4.2s / 5.6s)
                  </div>
                </div>
                <div>
                  <div className="text-xs text-[#94A3B8]">Visual Window Coverage</div>
                  <div className="text-xs sm:text-sm font-semibold text-white font-mono-tabular mt-0.5">
                    100% Midpoint Split · {spotlightProject.maxVideoSpeed}x Max
                  </div>
                </div>
                <div>
                  <div className="text-xs text-[#94A3B8]">Story Memory Entities</div>
                  <div className="text-xs sm:text-sm font-semibold text-white font-mono-tabular mt-0.5">
                    {spotlightProject.storyContext.characters.length} Cast ·{' '}
                    {spotlightProject.storyContext.terms.length} Key Terms
                  </div>
                </div>
                <div>
                  <div className="text-xs text-[#94A3B8]">Source → Recap Ratio</div>
                  <div className="text-xs sm:text-sm font-semibold text-white font-mono-tabular mt-0.5">
                    {spotlightProject.sourceDurationMinutes}m →{' '}
                    {spotlightProject.recapDurationMinutes}m Burmese
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* ADVANCED SEARCH & MULTI-FACETED CATEGORIZATION HUB */}
          <section className="space-y-5">
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
              <div>
                <h2 className="text-lg sm:text-2xl font-bold text-white tracking-tight">
                  Myanmar Movie Recap Library & Studio Projects
                </h2>
                <p className="text-xs sm:text-sm text-[#94A3B8] mt-1">
                  Search by English or Myanmar title, Story Memory characters, or any narration line.
                </p>
              </div>

              <button
                onClick={() => onOpenNewJobModal({ inputTab: 'link', jobMode: 'recap' })}
                className="px-4 py-2 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-white text-xs font-medium rounded-lg transition-colors flex items-center gap-2 self-start md:self-auto cursor-pointer"
              >
                <Sparkles className="w-3.5 h-3.5 text-[#60A5FA]" />
                <span>New YouTube / Video / SRT Job</span>
              </button>
            </div>

            {/* Search & Filter Control Surface */}
            <div className="border border-[#1E2430] bg-[#11151E] rounded-xl p-4 sm:p-5 space-y-4">
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 sm:gap-4">
                <div className="lg:col-span-8 relative">
                  <Search className="w-4 h-4 text-[#64748B] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search title, မြန်မာခေါင်းစဉ်, character name, or line..."
                    className="w-full pl-10 pr-4 py-2.5 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs sm:text-sm text-white placeholder-[#64748B] focus:outline-none focus:border-[#3B82F6] font-myanmar"
                  />
                </div>

                <div className="lg:col-span-2">
                  <select
                    value={selectedOrigin}
                    onChange={(e) => setSelectedOrigin(e.target.value)}
                    aria-label="Filter by Origin Country"
                    className="w-full h-full px-3 py-2.5 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-[#E7EAF0] focus:outline-none focus:border-[#3B82F6]"
                  >
                    {origins.map((origin) => (
                      <option key={origin} value={origin}>
                        {origin === 'All' ? 'All Origins' : `Origin: ${origin}`}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="lg:col-span-2">
                  <select
                    value={sortBy}
                    onChange={(e) =>
                      setSortBy(e.target.value as 'year' | 'duration' | 'units' | 'accuracy')
                    }
                    aria-label="Sort Projects"
                    className="w-full h-full px-3 py-2.5 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-[#E7EAF0] focus:outline-none focus:border-[#3B82F6]"
                  >
                    <option value="year">Sort: Release Year</option>
                    <option value="accuracy">Sort: Sync Accuracy</option>
                    <option value="duration">Sort: Recap Duration</option>
                    <option value="units">Sort: Sync Unit Count</option>
                  </select>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#1A202C]">
                <div className="flex flex-wrap items-center gap-1 p-1 bg-[#0B0E14] rounded-lg border border-[#1E2430] max-w-full overflow-x-auto">
                  {CATEGORIES.map((category) => (
                    <button
                      key={category}
                      onClick={() => setSelectedCategory(category)}
                      className={`px-2.5 sm:px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        selectedCategory === category
                          ? 'bg-[#3B82F6] text-white'
                          : 'text-[#94A3B8] hover:text-white'
                      }`}
                    >
                      {category === 'All' ? 'All Categories' : category}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                  <div className="flex items-center gap-1 p-1 bg-[#0B0E14] rounded-lg border border-[#1E2430]">
                    {RATIOS.map((ratio) => (
                      <button
                        key={ratio}
                        onClick={() => setSelectedRatio(ratio)}
                        className={`px-2 py-1 text-xs font-mono-tabular rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          selectedRatio === ratio
                            ? 'bg-[#1E293B] text-white font-semibold'
                            : 'text-[#94A3B8] hover:text-white'
                        }`}
                      >
                        {ratio === 'All' ? 'All Ratios' : ratio}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-1 p-1 bg-[#0B0E14] rounded-lg border border-[#1E2430]">
                    {(
                      [
                        { id: 'All', label: 'All Voices' },
                        { id: 'my-MM-ThihaNeural', label: 'Thiha' },
                        { id: 'my-MM-NilarNeural', label: 'Nilar' },
                      ] as const
                    ).map((v) => (
                      <button
                        key={v.id}
                        onClick={() => setSelectedVoice(v.id)}
                        className={`px-2 py-1 text-xs rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          selectedVoice === v.id
                            ? 'bg-[#1E293B] text-white font-semibold'
                            : 'text-[#94A3B8] hover:text-white'
                        }`}
                      >
                        {v.label}
                      </button>
                    ))}
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-mono-tabular bg-[#0F241B] border border-[#16A34A]/60 text-[#4ADE80] shrink-0">
                      Edge TTS
                    </span>
                  </div>

                  {hasActiveFilters && (
                    <button
                      onClick={resetFilters}
                      className="px-2.5 py-1.5 text-xs text-[#94A3B8] hover:text-white flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Reset</span>
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Results Count */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#94A3B8] font-mono-tabular">
              <span>
                Showing {filteredProjects.length} of {projects.length} projects
              </span>
              <span className="hidden sm:inline">
                Pipeline: Story Memory · Burmese Narrator · TTS · 30fps Smart Sync
              </span>
            </div>

            {filteredProjects.length === 0 ? (
              <div className="border border-[#1E2430] bg-[#11151E] rounded-xl p-8 sm:p-12 text-center space-y-4">
                <p className="text-base font-medium text-white">
                  No projects match your current search or category filters.
                </p>
                <p className="text-xs text-[#94A3B8]">
                  Try clearing the search query or switching back to All Categories and All Ratios.
                </p>
                <button
                  onClick={resetFilters}
                  className="px-4 py-2 bg-[#3B82F6] text-white text-xs font-medium rounded-lg hover:bg-[#2563EB] transition-colors cursor-pointer"
                >
                  Reset All Filters
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5 sm:gap-6">
                {filteredProjects.map(({ project, matchedSegment }) => {
                  const isSpotlight = project.id === spotlightProject?.id;
                  return (
                    <article
                      key={project.id}
                      className={`border rounded-xl overflow-hidden bg-[#11151E] flex flex-col justify-between transition-colors ${
                        isSpotlight
                          ? 'border-[#3B82F6]'
                          : 'border-[#1E2430] hover:border-[#334155]'
                      }`}
                    >
                      <div>
                        <div
                          onClick={() => {
                            setSpotlightId(project.id);
                            setSpotlightSegIndex(0);
                          }}
                          className="relative aspect-video bg-[#080A0F] overflow-hidden cursor-pointer group"
                        >
                          {!imageErrors[project.id] ? (
                            <img
                              src={project.thumbnailUrl}
                              alt={project.englishTitle}
                              referrerPolicy="no-referrer"
                              onError={() =>
                                setImageErrors((prev) => ({
                                  ...prev,
                                  [project.id]: true,
                                }))
                              }
                              className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center bg-[#141923]">
                              <Film className="w-8 h-8 text-[#64748B]" />
                            </div>
                          )}
                          <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/25 to-transparent" />
                          <div className="absolute bottom-3 inset-x-3 flex items-center justify-between text-xs text-white/90 font-mono-tabular">
                            <span>
                              {project.recapDurationMinutes}m · {project.overlays.outputRatio}
                            </span>
                            <span className="font-myanmar">
                              {project.jobMode === 'translate'
                                ? 'ဘာသာပြန်'
                                : project.jobMode === 'script'
                                ? 'ကိုယ်ပိုင် Script'
                                : project.jobMode === 'story'
                                ? 'Story · ပုံပြင်/ဝတ္ထု'
                                : `အပိုင်း (${mmNumber(project.episodeCount)})`}
                            </span>
                          </div>
                        </div>

                        <div className="p-4 sm:p-5 space-y-2.5">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs text-[#94A3B8]">
                            <span className="text-[#60A5FA] font-medium">
                              {project.category}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono-tabular">{project.releaseYear}</span>
                            <span aria-hidden="true">·</span>
                            <span
                              className={
                                project.jobMode === 'story'
                                  ? 'text-[#FBBF24] font-semibold'
                                  : ''
                              }
                            >
                              {project.isDemo
                                ? 'Demo'
                                : project.jobMode === 'story'
                                ? 'Story'
                                : 'Saved Job'}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>
                              {project.voicePersona === 'my-MM-ThihaNeural'
                                ? 'Thiha'
                                : 'Nilar'}
                            </span>
                          </div>

                          <div className="space-y-1">
                            <h3 className="text-base font-bold text-white font-myanmar">
                              {project.myanmarTitle}
                            </h3>
                            <p className="text-xs font-medium text-[#CBD5E1]">
                              {project.englishTitle} · Dir. {project.director}
                            </p>
                          </div>

                          <p className="text-xs text-[#94A3B8] font-myanmar line-clamp-2">
                            {project.loglineMm}
                          </p>

                          <div className="text-[11px] text-[#64748B] pt-1">
                            {project.subgenres.join(' · ')} · {project.units.length} Units ·{' '}
                            {project.syncAccuracyPercent}% Sync
                          </div>

                          {matchedSegment && (
                            <div className="pt-2 border-t border-[#1E2430] space-y-1">
                              <div className="text-[11px] text-[#60A5FA] font-mono-tabular">
                                Matched Line ID{' '}
                                {String(matchedSegment.id).padStart(5, '0')} @{' '}
                                {formatShortTime(matchedSegment.video_start)}
                              </div>
                              <p className="text-xs text-white font-myanmar line-clamp-2">
                                “{matchedSegment.translation}”
                              </p>
                              <button
                                onClick={() =>
                                  onSelectProjectForStudio(project.id, matchedSegment.id)
                                }
                                className="text-[11px] text-[#60A5FA] hover:underline font-medium cursor-pointer"
                              >
                                Jump to timestamp in Studio →
                              </button>
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="px-4 sm:px-5 py-3 border-t border-[#1E2430] flex items-center justify-between gap-2 bg-[#0D1118]">
                        <div className="flex items-center gap-3">
                          <button
                            onClick={() => {
                              setSpotlightId(project.id);
                              setSpotlightSegIndex(0);
                              window.scrollTo({ top: 0, behavior: 'smooth' });
                            }}
                            className="text-xs font-medium text-[#94A3B8] hover:text-white flex items-center gap-1.5 transition-colors cursor-pointer"
                          >
                            {isSpotlight ? (
                              <>
                                <Check className="w-3.5 h-3.5 text-[#16A34A]" />
                                <span className="text-[#E7EAF0]">Previewing</span>
                              </>
                            ) : (
                              <>
                                <Play className="w-3.5 h-3.5" />
                                <span>Preview</span>
                              </>
                            )}
                          </button>

                          {!project.isDemo && (
                            <button
                              onClick={() => onDeleteProject(project.id)}
                              title="Delete saved project"
                              className="text-xs text-[#64748B] hover:text-[#F87171] transition-colors cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>

                        <button
                          onClick={() => onSelectProjectForStudio(project.id)}
                          className="px-3 py-1.5 bg-[#1E293B] hover:bg-[#3B82F6] text-white text-xs font-medium rounded-md transition-colors flex items-center gap-1 cursor-pointer"
                        >
                          <span>
                            {project.jobMode === 'story'
                              ? 'Open Story Studio'
                              : 'Open Studio'}
                          </span>
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}

      {spotlightProject && (
        <VideoExportAndVeoModal
          isOpen={catalogVideoModal.isOpen}
          initialMode={catalogVideoModal.mode}
          autoStartRender={catalogVideoModal.autoStart}
          onAutoStartConsumed={() =>
            setCatalogVideoModal((prev) => ({ ...prev, autoStart: false }))
          }
          project={spotlightProject}
          customVideoUrl={
            attachedVideoUrls[spotlightProject.id] ||
            spotlightProject.sourceVideoUrl ||
            null
          }
          onAttachLocalVideoFile={onAttachLocalVideoFile}
          onClose={() =>
            setCatalogVideoModal((prev) => ({
              ...prev,
              isOpen: false,
              autoStart: false,
            }))
          }
          onUpdateProject={onUpdateProject}
          onAttachGeneratedVeoVideo={() => {
            onSelectProjectForStudio(spotlightProject.id);
          }}
        />
      )}
    </div>
  );
};
