import React, { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  FileText,
  Film,
  Link2,
  Play,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Trash2,
  Upload,
  Video,
  Volume2,
} from 'lucide-react';
import {
  MovieRecapProject,
  MovieSeriesPart,
  RecapCategory,
} from '../data/recapCatalog';
import { VideoExportAndVeoModal } from './VideoExportAndVeoModal';
import { JobInputTab, JobMode } from './NewRecapJobModal';
import { StudioStatusDot } from './ui/StudioPrimitives';
import {
  EdgeVoiceId,
  OutputRatio,
  formatShortTime,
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
  onDeleteSeries?: (seriesId: string) => void;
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

function getProjectStatus(project: MovieRecapProject): {
  tone: 'success' | 'warning' | 'neutral';
  label: string;
} {
  if (project.isDemo) {
    return { tone: 'neutral', label: 'Demo' };
  }
  if (project.jobMode === 'story') {
    return { tone: 'warning', label: 'Story' };
  }
  return { tone: 'success', label: 'Saved' };
}

function getTitleInitials(title: string): string {
  const clean = title.trim();
  if (!clean) return 'MV';

  const SegmenterCtor = (
    Intl as unknown as {
      Segmenter?: new (
        locale: string,
        options: { granularity: 'grapheme' }
      ) => { segment: (input: string) => Iterable<{ segment: string }> };
    }
  ).Segmenter;

  const firstGrapheme = (word: string): string => {
    if (SegmenterCtor) {
      const iter = new SegmenterCtor('en', { granularity: 'grapheme' }).segment(word);
      const first = iter[Symbol.iterator]().next();
      if (!first.done && first.value?.segment) {
        return first.value.segment;
      }
    }
    return Array.from(word)[0] || '';
  };

  const words = clean.split(/[\s\-_.:/]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${firstGrapheme(words[0])}${firstGrapheme(words[1])}`.toUpperCase();
  }
  if (SegmenterCtor) {
    const graphemes = Array.from(
      new SegmenterCtor('en', { granularity: 'grapheme' }).segment(clean),
      (s) => s.segment
    );
    return graphemes.slice(0, 2).join('').toUpperCase();
  }
  return Array.from(clean).slice(0, 2).join('').toUpperCase();
}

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
  onDeleteSeries,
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
  const [showTechnicalDetails, setShowTechnicalDetails] = useState<boolean>(false);
  const [isSynthesizingPreview, setIsSynthesizingPreview] = useState(false);
  const [previewAudioUrl, setPreviewAudioUrl] = useState<string | null>(null);
  const [imageErrors, setImageErrors] = useState<Record<string, boolean>>({});

  // Group multi-part movie series into one representative entry while leaving single projects and Story Studio episodes intact
  const groupedEntries = useMemo(() => {
    const groups = new Map<string, MovieRecapProject[]>();
    const ordered: Array<{
      project: MovieRecapProject;
      seriesSiblings: MovieRecapProject[];
    }> = [];
    const seenSeries = new Set<string>();

    for (const p of projects) {
      if (p.series && p.series.parts.length > 1) {
        const sid = p.series.seriesId;
        if (!groups.has(sid)) groups.set(sid, []);
        groups.get(sid)!.push(p);
      }
    }

    for (const p of projects) {
      if (p.series && p.series.parts.length > 1) {
        const sid = p.series.seriesId;
        if (seenSeries.has(sid)) continue;
        seenSeries.add(sid);
        const siblings = groups.get(sid) || [p];
        const meta = p.series;
        const targetIdx = meta.lastOpenedPartIndex || 1;
        const targetPart = meta.parts.find((pt) => pt.index === targetIdx);
        const representative =
          siblings.find((s) => s.id === targetPart?.projectId) ||
          siblings.find((s) => s.id === meta.parts[0]?.projectId) ||
          siblings[0];
        ordered.push({
          project: representative,
          seriesSiblings: siblings,
        });
      } else {
        ordered.push({
          project: p,
          seriesSiblings: [p],
        });
      }
    }
    return ordered;
  }, [projects]);

  const spotlightProject = useMemo(
    () =>
      projects.find((p) => p.id === spotlightId) ||
      groupedEntries[0]?.project ||
      projects[0],
    [projects, groupedEntries, spotlightId]
  );

  const origins = useMemo(() => {
    const set = new Set<string>(projects.map((p) => p.originCountry));
    return ['All', ...Array.from(set)];
  }, [projects]);

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    const matched = groupedEntries
      .map(({ project, seriesSiblings }) => {
        if (selectedCategory !== 'All' && project.category !== selectedCategory) return null;
        if (selectedRatio !== 'All' && project.overlays.outputRatio !== selectedRatio) return null;
        if (selectedVoice !== 'All' && project.voicePersona !== selectedVoice) return null;
        if (selectedOrigin !== 'All' && project.originCountry !== selectedOrigin) return null;

        if (!q) {
          return {
            project,
            seriesSiblings,
            matchedSegment: null as MovieRecapProject['units'][0] | null,
            matchedSegmentProjectId: project.id,
          };
        }

        let matchedUnit: MovieRecapProject['units'][0] | null = null;
        let matchedUnitProjId = project.id;
        const inSeriesMeta =
          project.series?.title.toLowerCase().includes(q) || false;
        const inAnyHeader =
          inSeriesMeta ||
          seriesSiblings.some(
            (sib) =>
              sib.englishTitle.toLowerCase().includes(q) ||
              sib.myanmarTitle.toLowerCase().includes(q) ||
              sib.category.toLowerCase().includes(q) ||
              sib.myanmarCategory.toLowerCase().includes(q) ||
              sib.loglineEn.toLowerCase().includes(q) ||
              sib.loglineMm.toLowerCase().includes(q) ||
              sib.subgenres.some((s) => s.toLowerCase().includes(q)) ||
              sib.storyContext.characters.some((c) => c.toLowerCase().includes(q)) ||
              sib.storyContext.terms.some((t) => t.toLowerCase().includes(q))
          );

        for (const sib of seriesSiblings) {
          const found = sib.units.find(
            (u) =>
              u.source_text.toLowerCase().includes(q) ||
              u.translation.toLowerCase().includes(q)
          );
          if (found) {
            matchedUnit = found;
            matchedUnitProjId = sib.id;
            break;
          }
        }

        if (!inAnyHeader && !matchedUnit) return null;
        return {
          project,
          seriesSiblings,
          matchedSegment: matchedUnit,
          matchedSegmentProjectId: matchedUnitProjId,
        };
      })
      .filter(
        (
          item
        ): item is {
          project: MovieRecapProject;
          seriesSiblings: MovieRecapProject[];
          matchedSegment: MovieRecapProject['units'][0] | null;
          matchedSegmentProjectId: string;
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
    groupedEntries,
    searchQuery,
    selectedCategory,
    selectedRatio,
    selectedVoice,
    selectedOrigin,
    sortBy,
  ]);

  const getSeriesOpenTargetId = (proj: MovieRecapProject): string => {
    if (!proj.series || proj.series.parts.length <= 1) return proj.id;
    const targetIdx = proj.series.lastOpenedPartIndex || 1;
    const part = proj.series.parts.find((p) => p.index === targetIdx);
    return part?.projectId || proj.series.parts[0]?.projectId || proj.id;
  };

  const renderPartDotsRow = (parts: MovieSeriesPart[]) => (
    <div className="flex flex-wrap items-center gap-1" title="Series part status">
      {parts.map((pt) => {
        const dotColor =
          pt.status === 'rendered' || pt.status === 'ready'
            ? 'bg-[#3FB37F]'
            : pt.status === 'analyzing'
            ? 'bg-[#E8833A]'
            : 'bg-[#6B7079]';
        return (
          <span
            key={pt.projectId}
            title={`Part ${pt.index} · ${formatShortTime(pt.startSec)}–${formatShortTime(pt.endSec)} (${pt.status})`}
            className={`w-2 h-2 rounded-full ${dotColor}`}
          />
        );
      })}
    </div>
  );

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
    <div className="max-w-[1440px] mx-auto px-4 sm:px-6 py-5 space-y-6">
      {/* Empty State when no user jobs and demos hidden */}
      {projects.length === 0 ? (
        <section className="studio-panel p-6 sm:p-8 space-y-5">
          <div className="max-w-2xl space-y-2">
            <h2 className="text-[18px] font-semibold text-[#E8E9EB]">
              Start a new video recap project
              <span className="ml-2 text-[13px] font-normal text-[#9A9EA6] font-myanmar">
                · ပရောဂျက်အသစ် စတင်ရန်
              </span>
            </h2>
            <p className="text-[13px] text-[#9A9EA6] font-myanmar">
              YouTube link paste a URL, upload a video file, or import subtitles to begin Burmese narration and frame-synced editing.
            </p>
          </div>

          <form onSubmit={handleQuickYoutubeSubmit} className="max-w-2xl space-y-3">
            <div className="inline-flex items-center gap-1 p-1 bg-[#0F1012] border border-[#2C2F34] rounded-[6px]">
              <button
                type="button"
                onClick={() => setQuickMode('recap')}
                className={`px-3 py-1 rounded-[4px] text-[12px] font-medium transition-colors cursor-pointer ${
                  quickMode === 'recap'
                    ? 'bg-[#1F2125] text-[#E8E9EB]'
                    : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                }`}
              >
                Recap · အကျဉ်းချုပ်
              </button>
              <button
                type="button"
                onClick={() => setQuickMode('translate')}
                className={`px-3 py-1 rounded-[4px] text-[12px] font-medium transition-colors cursor-pointer ${
                  quickMode === 'translate'
                    ? 'bg-[#1F2125] text-[#E8E9EB]'
                    : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
                }`}
              >
                Translate · ဘာသာပြန်
              </button>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <div className="relative flex-1">
                <Link2
                  className="w-4 h-4 text-[#6B7079] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                  strokeWidth={1.75}
                />
                <input
                  type="url"
                  value={quickYoutubeUrl}
                  onChange={(e) => setQuickYoutubeUrl(e.target.value)}
                  placeholder="https://www.youtube.com/watch?v=... or https://youtu.be/..."
                  className="studio-input w-full pl-9 pr-3 py-2"
                />
              </div>
              <button
                type="submit"
                className="studio-btn-primary px-4 py-2 flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Play className="w-4 h-4" strokeWidth={1.75} />
                <span>Analyze video</span>
              </button>
            </div>
          </form>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => onOpenNewJobModal({ inputTab: 'upload', jobMode: quickMode })}
              className="studio-btn-secondary px-3 py-1.5 flex items-center gap-1.5 cursor-pointer"
            >
              <Upload className="w-4 h-4 text-[#9A9EA6]" strokeWidth={1.75} />
              <span>Upload video</span>
            </button>

            <button
              type="button"
              onClick={() => onOpenNewJobModal({ inputTab: 'srt', jobMode: quickMode })}
              className="studio-btn-secondary px-3 py-1.5 flex items-center gap-1.5 cursor-pointer"
            >
              <FileText className="w-4 h-4 text-[#9A9EA6]" strokeWidth={1.75} />
              <span>Import SRT</span>
            </button>

            <button
              type="button"
              onClick={() => onToggleShowDemoProjects(true)}
              className="studio-btn-ghost px-3 py-1.5 flex items-center gap-1.5 cursor-pointer"
            >
              <Eye className="w-4 h-4" strokeWidth={1.75} />
              <span>Show 5 demo projects</span>
            </button>
          </div>
        </section>
      ) : (
        <>
          {/* FEATURED PROJECT */}
          {spotlightProject && (
            <section aria-label="Featured project" className="studio-panel overflow-hidden">
              <div className="p-4 sm:p-5 flex flex-col lg:flex-row gap-5">
                {/* 16:9 Thumbnail Left (duration timecode overlay bottom-right) */}
                <div className="w-full lg:w-[400px] xl:w-[440px] shrink-0">
                  <div className="relative aspect-video rounded-[6px] overflow-hidden border border-[#2C2F34] bg-[#0F1012]">
                    {Boolean(spotlightProject.thumbnailUrl && spotlightProject.thumbnailUrl.trim()) &&
                    !imageErrors[spotlightProject.id] ? (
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
                        className={`w-full h-full object-cover ${
                          spotlightProject.overlays.mirrorVideo ? '-scale-x-100' : ''
                        }`}
                      />
                    ) : (
                      <div className="w-full h-full flex flex-col items-center justify-center bg-[#1F2125] p-4 text-center gap-1.5">
                        <div className="flex items-center gap-2 text-[#9A9EA6]">
                          <Film className="w-7 h-7 text-[#6B7079]" strokeWidth={1.75} />
                          <span className="text-[18px] font-semibold tracking-wider text-[#9A9EA6] font-myanmar">
                            {getTitleInitials(
                              spotlightProject.englishTitle || spotlightProject.myanmarTitle
                            )}
                          </span>
                        </div>
                        <span className="text-[12px] text-[#6B7079] truncate max-w-full">
                          {spotlightProject.englishTitle}
                        </span>
                      </div>
                    )}

                    {/* Duration timecode overlay bottom-right */}
                    <div className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded-[4px] bg-[#0F1012]/90 border border-[#2C2F34] text-[11px] font-mono-tabular text-[#E8E9EB]">
                      {formatShortTime(spotlightProject.recapDurationMinutes * 60)}
                    </div>
                  </div>
                </div>

                {/* Project Info & Actions Right */}
                <div className="flex-1 min-w-0 flex flex-col justify-between gap-4">
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <StudioStatusDot
                          tone={getProjectStatus(spotlightProject).tone}
                          label={getProjectStatus(spotlightProject).label}
                        />
                        {spotlightProject.series &&
                          spotlightProject.series.parts.length > 1 && (
                            <>
                              <span className="studio-badge font-mono-tabular text-[#E8833A]">
                                {spotlightProject.series.partCount} parts
                              </span>
                              {renderPartDotsRow(spotlightProject.series.parts)}
                            </>
                          )}
                      </div>
                      <span className="studio-badge font-mono-tabular">
                        {spotlightProject.units.length} clips
                      </span>
                    </div>

                    <div className="space-y-0.5">
                      <h2 className="text-[20px] sm:text-[22px] font-semibold text-[#E8E9EB] tracking-tight leading-snug">
                        {spotlightProject.series && spotlightProject.series.parts.length > 1
                          ? spotlightProject.series.title
                          : spotlightProject.englishTitle}
                      </h2>
                      <p className="text-[13px] text-[#9A9EA6] font-myanmar">
                        {spotlightProject.myanmarTitle}
                      </p>
                    </div>

                    {/* Small grey metadata row: genre · year · aspect · voice */}
                    <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-[#6B7079]">
                      <span className="studio-badge">{spotlightProject.category}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-tabular">{spotlightProject.releaseYear}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-tabular">
                        {spotlightProject.overlays.outputRatio}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {spotlightProject.voicePersona === 'my-MM-ThihaNeural'
                          ? 'Thiha'
                          : 'Nilar'}
                      </span>
                    </div>

                    <p className="text-[13px] text-[#9A9EA6] font-myanmar line-clamp-2 max-w-[70ch]">
                      {spotlightProject.loglineMm || spotlightProject.loglineEn}
                    </p>
                  </div>

                  <div className="space-y-2.5">
                    {/* Actions: Primary Open, Secondary Export, Ghost Veo scene & Listen */}
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          onSelectProjectForStudio(getSeriesOpenTargetId(spotlightProject))
                        }
                        className="studio-btn-primary px-3.5 py-2 flex items-center gap-1.5 cursor-pointer"
                      >
                        <SlidersHorizontal className="w-4 h-4 shrink-0" strokeWidth={1.75} />
                        <span>Open</span>
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          setCatalogVideoModal({
                            isOpen: true,
                            mode: 'export',
                            autoStart: false,
                          })
                        }
                        className="studio-btn-secondary px-3.5 py-2 flex items-center gap-1.5 cursor-pointer"
                      >
                        <Download className="w-4 h-4 shrink-0" strokeWidth={1.75} />
                        <span>Export</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setCatalogVideoModal({ isOpen: true, mode: 'veo' })}
                        className="studio-btn-ghost px-3 py-2 flex items-center gap-1.5 cursor-pointer"
                      >
                        <Video className="w-4 h-4 shrink-0" strokeWidth={1.75} />
                        <span>Veo scene</span>
                      </button>

                      <button
                        type="button"
                        onClick={handlePlaySpotlightVoice}
                        disabled={isSynthesizingPreview}
                        className="studio-btn-ghost px-3 py-2 flex items-center gap-1.5 cursor-pointer"
                      >
                        <Volume2 className="w-4 h-4 shrink-0" strokeWidth={1.75} />
                        <span>{isSynthesizingPreview ? 'Synthesizing...' : 'Listen'}</span>
                      </button>

                      {(spotlightProject.sourceType === 'youtube' ||
                        Boolean(spotlightProject.sourceYoutubeUrl)) && (
                        <button
                          type="button"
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
                          className="studio-btn-ghost px-3 py-2 flex items-center gap-1.5 cursor-pointer"
                        >
                          <Film className="w-4 h-4 shrink-0" strokeWidth={1.75} />
                          <span>Quick recap MP4</span>
                        </button>
                      )}
                    </div>

                    {previewAudioUrl && (
                      <audio controls src={previewAudioUrl} className="w-full max-w-md h-8" />
                    )}
                  </div>
                </div>
              </div>

              {/* Collapsible Technical Details (internal metrics & ID 00001 pager tucked cleanly away) */}
              <div className="border-t border-[#2C2F34]">
                <button
                  type="button"
                  onClick={() => setShowTechnicalDetails((prev) => !prev)}
                  aria-expanded={showTechnicalDetails}
                  className="w-full px-4 sm:px-5 py-2.5 flex items-center justify-between gap-2 text-left text-[12px] text-[#9A9EA6] hover:bg-[#1F2125] hover:text-[#E8E9EB] transition-colors cursor-pointer"
                >
                  <span className="flex items-center gap-1.5 font-medium">
                    {showTechnicalDetails ? (
                      <ChevronDown className="w-4 h-4 text-[#6B7079]" strokeWidth={1.75} />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-[#6B7079]" strokeWidth={1.75} />
                    )}
                    <span>Technical details</span>
                    <span className="text-[#6B7079] font-myanmar font-normal">
                      · နည်းပညာအသေးစိတ်
                    </span>
                  </span>
                  <span className="text-[11px] text-[#6B7079] font-mono-tabular hidden sm:inline">
                    {spotlightProject.sourceDurationMinutes}m → {spotlightProject.recapDurationMinutes}m · Sync {spotlightProject.syncAccuracyPercent}%
                  </span>
                </button>

                {showTechnicalDetails && (
                  <div className="px-4 sm:px-5 pb-4 pt-2 border-t border-[#2C2F34] bg-[#0F1012]/60 space-y-4">
                    <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 text-[12px]">
                      <div>
                        <div className="text-[#6B7079]">Segmentation profile</div>
                        <div className="text-[#E8E9EB] font-mono-tabular mt-0.5">
                          v23_v2_local_sync (4.2s / 5.6s)
                        </div>
                      </div>
                      <div>
                        <div className="text-[#6B7079]">Visual window coverage</div>
                        <div className="text-[#E8E9EB] font-mono-tabular mt-0.5">
                          100% Midpoint Split · {spotlightProject.maxVideoSpeed}x Max
                        </div>
                      </div>
                      <div>
                        <div className="text-[#6B7079]">Smart Sync &amp; cast</div>
                        <div className="text-[#E8E9EB] font-mono-tabular mt-0.5">
                          {spotlightProject.syncAccuracyPercent}% · {spotlightProject.storyContext.characters.length} Cast
                        </div>
                      </div>
                      <div>
                        <div className="text-[#6B7079]">Source → Recap ratio</div>
                        <div className="text-[#E8E9EB] font-mono-tabular mt-0.5">
                          {spotlightProject.sourceDurationMinutes}m →{' '}
                          {spotlightProject.recapDurationMinutes}m
                        </div>
                      </div>
                    </div>

                    {currentSpotlightUnit && (
                      <div className="border border-[#2C2F34] bg-[#17181B] rounded-[6px] p-3 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-[#9A9EA6]">
                          <div className="flex flex-wrap items-center gap-2 font-mono-tabular">
                            <span className="text-[#E8E9EB] font-medium">
                              ID {String(currentSpotlightUnit.id).padStart(5, '0')}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>
                              {formatShortTime(currentSpotlightUnit.video_start)} →{' '}
                              {formatShortTime(currentSpotlightUnit.video_end)}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>{currentSpotlightUnit.speedFactor.toFixed(2)}x</span>
                          </div>

                          <div className="flex flex-wrap items-center gap-1">
                            {spotlightProject.units.slice(0, 8).map((u, idx) => (
                              <button
                                key={u.id}
                                type="button"
                                onClick={() => {
                                  setSpotlightSegIndex(idx);
                                  setPreviewAudioUrl(null);
                                }}
                                className={`w-6 h-6 rounded-[4px] text-[11px] font-mono-tabular transition-colors cursor-pointer ${
                                  idx === spotlightSegIndex
                                    ? 'bg-[#E8833A] text-[#120E0B] font-semibold'
                                    : 'bg-[#1F2125] border border-[#2C2F34] text-[#9A9EA6] hover:text-[#E8E9EB]'
                                }`}
                                title={`Segment #${u.id}`}
                              >
                                {idx + 1}
                              </button>
                            ))}
                          </div>
                        </div>

                        <p className="text-[13px] text-[#E8E9EB] font-myanmar">
                          {currentSpotlightUnit.translation || currentSpotlightUnit.source_text}
                        </p>
                        <p className="text-[12px] text-[#6B7079]">
                          {currentSpotlightUnit.source_text}
                        </p>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>
          )}

          {/* LIBRARY SECTION */}
          <section aria-label="Project library" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-baseline gap-2">
                <h2 className="text-[18px] font-semibold text-[#E8E9EB]">
                  Library
                </h2>
                <span className="text-[13px] text-[#9A9EA6] font-myanmar">
                  · ပရောဂျက်စာကြည့်တိုက်
                </span>
                <span className="text-[12px] font-mono-tabular text-[#6B7079]">
                  {filteredProjects.length}/{groupedEntries.length}
                  {userProjectCount > 0 ? ` (${userProjectCount} saved)` : ''}
                </span>
              </div>

              <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={showDemoProjects}
                  onChange={(e) => onToggleShowDemoProjects(e.target.checked)}
                  className="sr-only"
                />
                <span
                  className={`w-8 h-4.5 rounded-full transition-colors p-0.5 flex items-center ${
                    showDemoProjects
                      ? 'bg-[#E8833A] justify-end'
                      : 'bg-[#1F2125] border border-[#2C2F34] justify-start'
                  }`}
                >
                  <span
                    className={`w-3.5 h-3.5 rounded-full ${
                      showDemoProjects ? 'bg-[#120E0B]' : 'bg-[#9A9EA6]'
                    }`}
                  />
                </span>
                <span className="text-[12px] text-[#9A9EA6]">
                  Demo projects (5)
                </span>
              </label>
            </div>

            {/* Compact Single-Row Search & Filter Toolbar */}
            <div className="studio-panel px-3 py-2 flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[200px]">
                <Search
                  className="w-4 h-4 text-[#6B7079] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                  strokeWidth={1.75}
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search projects, characters, or narration lines..."
                  className="studio-input w-full pl-8 pr-3 py-1.5 font-myanmar"
                />
              </div>

              <select
                value={selectedCategory}
                onChange={(e) =>
                  setSelectedCategory(e.target.value as 'All' | RecapCategory)
                }
                aria-label="Filter by genre"
                className="studio-select px-2.5 py-1.5"
              >
                {CATEGORIES.map((category) => (
                  <option key={category} value={category}>
                    {category === 'All' ? 'All genres' : category}
                  </option>
                ))}
              </select>

              <select
                value={selectedRatio}
                onChange={(e) =>
                  setSelectedRatio(e.target.value as 'All' | OutputRatio)
                }
                aria-label="Filter by aspect ratio"
                className="studio-select px-2.5 py-1.5 font-mono-tabular"
              >
                {RATIOS.map((ratio) => (
                  <option key={ratio} value={ratio}>
                    {ratio === 'All' ? 'All aspects' : ratio}
                  </option>
                ))}
              </select>

              <select
                value={selectedVoice}
                onChange={(e) =>
                  setSelectedVoice(e.target.value as 'All' | EdgeVoiceId)
                }
                aria-label="Filter by narrator voice"
                className="studio-select px-2.5 py-1.5"
              >
                <option value="All">All voices</option>
                <option value="my-MM-ThihaNeural">Thiha</option>
                <option value="my-MM-NilarNeural">Nilar</option>
              </select>

              <select
                value={selectedOrigin}
                onChange={(e) => setSelectedOrigin(e.target.value)}
                aria-label="Filter by origin country"
                className="studio-select px-2.5 py-1.5"
              >
                {origins.map((origin) => (
                  <option key={origin} value={origin}>
                    {origin === 'All' ? 'All origins' : origin}
                  </option>
                ))}
              </select>

              <select
                value={sortBy}
                onChange={(e) =>
                  setSortBy(
                    e.target.value as 'year' | 'duration' | 'units' | 'accuracy'
                  )
                }
                aria-label="Sort projects"
                className="studio-select px-2.5 py-1.5"
              >
                <option value="year">Sort: Year</option>
                <option value="accuracy">Sort: Sync accuracy</option>
                <option value="duration">Sort: Duration</option>
                <option value="units">Sort: Clip count</option>
              </select>

              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="studio-btn-ghost px-2.5 py-1.5 flex items-center gap-1 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>Reset</span>
                </button>
              )}
            </div>

            {filteredProjects.length === 0 ? (
              <div className="studio-panel p-8 text-center space-y-3">
                <p className="text-[15px] font-semibold text-[#E8E9EB]">
                  No matching projects
                </p>
                <p className="text-[13px] text-[#9A9EA6]">
                  Clear your search query or reset filters to view all projects.
                </p>
                <button
                  type="button"
                  onClick={resetFilters}
                  className="studio-btn-secondary px-3.5 py-1.5 cursor-pointer"
                >
                  Reset filters
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {filteredProjects.map(
                  ({ project, seriesSiblings, matchedSegment, matchedSegmentProjectId }) => {
                    const seriesMeta =
                      project.series && project.series.parts.length > 1
                        ? project.series
                        : undefined;
                    const isSpotlight = seriesMeta
                      ? spotlightProject?.series?.seriesId === seriesMeta.seriesId
                      : project.id === spotlightProject?.id;
                    const status = getProjectStatus(project);
                    const openTargetId = getSeriesOpenTargetId(project);
                    const displayTitle = seriesMeta
                      ? seriesMeta.title
                      : project.englishTitle;

                    return (
                      <article
                        key={seriesMeta ? seriesMeta.seriesId : project.id}
                        className={`rounded-[8px] border bg-[#17181B] overflow-hidden flex flex-col justify-between transition-colors ${
                          isSpotlight
                            ? 'border-[#E8833A]'
                            : 'border-[#2C2F34] hover:border-[#6B7079]'
                        }`}
                      >
                        <div>
                          <div
                            onClick={() => {
                              setSpotlightId(openTargetId);
                              setSpotlightSegIndex(0);
                            }}
                            className="relative aspect-video bg-[#0F1012] overflow-hidden cursor-pointer"
                          >
                            {Boolean(project.thumbnailUrl && project.thumbnailUrl.trim()) &&
                            !imageErrors[project.id] ? (
                              <img
                                src={project.thumbnailUrl}
                                alt={displayTitle}
                                referrerPolicy="no-referrer"
                                onError={() =>
                                  setImageErrors((prev) => ({
                                    ...prev,
                                    [project.id]: true,
                                  }))
                                }
                                className="w-full h-full object-cover"
                              />
                            ) : (
                              <div className="w-full h-full flex flex-col items-center justify-center bg-[#1F2125] gap-1 px-3">
                                <Film className="w-6 h-6 text-[#6B7079]" strokeWidth={1.75} />
                                <span className="text-[13px] font-semibold tracking-wider text-[#9A9EA6] font-myanmar">
                                  {getTitleInitials(displayTitle || project.myanmarTitle)}
                                </span>
                              </div>
                            )}

                            {seriesMeta && (
                              <div className="absolute top-2 left-2 px-1.5 py-0.5 rounded-[4px] bg-[#0F1012]/90 border border-[#2C2F34] text-[11px] font-mono-tabular text-[#E8833A]">
                                {seriesMeta.partCount} parts
                              </div>
                            )}

                            {/* Bottom-right duration timecode */}
                            <div className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded-[4px] bg-[#0F1012]/90 border border-[#2C2F34] text-[11px] font-mono-tabular text-[#E8E9EB]">
                              {seriesMeta
                                ? formatShortTime(project.sourceDurationMinutes * 60)
                                : formatShortTime(project.recapDurationMinutes * 60)}
                            </div>
                          </div>

                          <div className="p-3 space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2 min-w-0">
                                <StudioStatusDot tone={status.tone} label={status.label} />
                                {seriesMeta && renderPartDotsRow(seriesMeta.parts)}
                              </div>
                              <span className="text-[11px] font-mono-tabular text-[#6B7079] shrink-0">
                                {project.overlays.outputRatio}
                              </span>
                            </div>

                            <div className="space-y-0.5">
                              <h3 className="text-[14px] font-semibold text-[#E8E9EB] truncate">
                                {displayTitle}
                              </h3>
                              <p className="text-[12px] text-[#9A9EA6] font-myanmar truncate">
                                {project.myanmarTitle}
                              </p>
                            </div>

                            <div className="text-[11px] text-[#6B7079] truncate">
                              {project.category} ·{' '}
                              <span className="font-mono-tabular">{project.releaseYear}</span> ·{' '}
                              {project.voicePersona === 'my-MM-ThihaNeural' ? 'Thiha' : 'Nilar'}
                            </div>

                            {matchedSegment && (
                              <div className="pt-2 border-t border-[#2C2F34] space-y-1">
                                <div className="text-[11px] text-[#E8833A] font-mono-tabular">
                                  ID {String(matchedSegment.id).padStart(5, '0')} @{' '}
                                  {formatShortTime(matchedSegment.video_start)}
                                </div>
                                <p className="text-[12px] text-[#E8E9EB] font-myanmar line-clamp-2">
                                  {matchedSegment.translation}
                                </p>
                                <button
                                  type="button"
                                  onClick={() =>
                                    onSelectProjectForStudio(
                                      matchedSegmentProjectId,
                                      matchedSegment.id
                                    )
                                  }
                                  className="text-[11px] text-[#E8833A] hover:underline font-medium cursor-pointer"
                                >
                                  Jump to timestamp →
                                </button>
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="px-3 py-2 border-t border-[#2C2F34] flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setSpotlightId(openTargetId);
                                setSpotlightSegIndex(0);
                                window.scrollTo({ top: 0, behavior: 'smooth' });
                              }}
                              className="studio-btn-ghost px-2 py-1 text-[12px] flex items-center gap-1 cursor-pointer"
                            >
                              <Play className="w-3.5 h-3.5" strokeWidth={1.75} />
                              <span>{isSpotlight ? 'Featured' : 'Preview'}</span>
                            </button>

                            {!project.isDemo && (
                              <button
                                type="button"
                                onClick={() => {
                                  if (seriesMeta) {
                                    if (onDeleteSeries) {
                                      onDeleteSeries(seriesMeta.seriesId);
                                    } else {
                                      for (const sib of seriesSiblings) {
                                        onDeleteProject(sib.id);
                                      }
                                    }
                                  } else {
                                    onDeleteProject(project.id);
                                  }
                                }}
                                title={
                                  seriesMeta
                                    ? `Delete all ${seriesMeta.partCount} parts`
                                    : 'Delete saved project'
                                }
                                aria-label={`Delete ${displayTitle}`}
                                className="p-1 rounded-[4px] text-[#6B7079] hover:text-[#E5534B] hover:bg-[#26292D] transition-colors cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                              </button>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={() => onSelectProjectForStudio(openTargetId)}
                            className="studio-btn-secondary px-2.5 py-1 text-[12px] flex items-center gap-1 cursor-pointer"
                          >
                            <span>Open</span>
                            <ArrowUpRight className="w-3.5 h-3.5" strokeWidth={1.75} />
                          </button>
                        </div>
                      </article>
                    );
                  }
                )}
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
