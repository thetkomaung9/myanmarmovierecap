/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  INITIAL_RECAP_CATALOG,
  MovieRecapProject,
} from './data/recapCatalog';
import { CatalogDiscoveryView } from './components/CatalogDiscoveryView';
import { ProductionStudioView } from './components/ProductionStudioView';
import { SyncWorkbenchView } from './components/SyncWorkbenchView';
import { StoryMemoryView } from './components/StoryMemoryView';
import { StoryStudioView } from './components/StoryStudioView';
import {
  JobInputTab,
  JobMode,
  NewRecapJobModal,
} from './components/NewRecapJobModal';
import { GitHubSyncModal } from './components/GitHubSyncModal';
import { VideoExportAndVeoModal } from './components/VideoExportAndVeoModal';
import { LiveVoiceStudioModal } from './components/LiveVoiceStudioModal';
import {
  ExportToastState,
  GlobalExportToast,
} from './components/GlobalExportToast';
import {
  buildSmartSyncPlanJson,
  buildSrtContent,
  recalculateSmartSyncUnits,
} from './utils/smartSyncEngine';
import {
  ExportFormatType,
  recordProjectExport,
} from './utils/exportHistoryStore';
import {
  deleteUploadedVideoBlob,
  deleteUserProjectFromServer,
  fetchUserProjectsFromServer,
  loadShowDemoPreference,
  loadUploadedVideoBlob,
  loadUserProjectsFromLocal,
  persistUserProjectToServer,
  saveShowDemoPreference,
  saveUploadedVideoBlob,
  saveUserProjectsToLocal,
} from './utils/projectStorage';
import {
  Download,
  Eye,
  GitBranch,
  Link2,
  Menu,
  Mic,
  Plus,
  Upload,
  X,
} from 'lucide-react';

type ActiveTab = 'catalog' | 'studio' | 'story' | 'workbench' | 'memory';

const NAV_ITEMS: Array<{ id: ActiveTab; label: string }> = [
  { id: 'catalog', label: 'Recap Catalog' },
  { id: 'studio', label: 'Production Studio' },
  { id: 'story', label: 'Story Studio (ပုံပြင်/ဝတ္ထု)' },
  { id: 'workbench', label: 'Sync Workbench' },
  { id: 'memory', label: 'Story Memory' },
];

export default function App() {
  const [userProjects, setUserProjects] = useState<MovieRecapProject[]>(() =>
    loadUserProjectsFromLocal()
  );
  const [showDemoProjects, setShowDemoProjects] = useState<boolean>(() =>
    loadShowDemoPreference()
  );
  const [attachedVideoUrls, setAttachedVideoUrls] = useState<
    Record<string, string>
  >({});

  const visibleProjects = useMemo(
    () =>
      showDemoProjects
        ? [...userProjects, ...INITIAL_RECAP_CATALOG]
        : userProjects,
    [userProjects, showDemoProjects]
  );

  const [activeTab, setActiveTab] = useState<ActiveTab>('catalog');
  const [activeProjectId, setActiveProjectId] = useState<string>(
    () => loadUserProjectsFromLocal()[0]?.id || INITIAL_RECAP_CATALOG[0].id
  );
  const [studioJumpSegmentId, setStudioJumpSegmentId] = useState<
    number | undefined
  >(undefined);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState<boolean>(false);

  const [newJobModalConfig, setNewJobModalConfig] = useState<{
    isOpen: boolean;
    youtubeUrl?: string;
    inputTab?: JobInputTab;
    jobMode?: JobMode;
  }>({ isOpen: false });

  const [isGitHubModalOpen, setIsGitHubModalOpen] = useState<boolean>(false);
  const [isLiveVoiceModalOpen, setIsLiveVoiceModalOpen] =
    useState<boolean>(false);
  const [isGlobalVideoExportModalOpen, setIsGlobalVideoExportModalOpen] =
    useState<boolean>(false);
  const [pendingAutoRenderProjectId, setPendingAutoRenderProjectId] =
    useState<string | null>(null);

  const [exportToastState, setExportToastState] = useState<ExportToastState>({
    isOpen: false,
    isGenerating: false,
    progressPercent: 0,
    currentStageLabel: '',
    completedFiles: [],
    project: null,
  });

  const exportTimerIdsRef = useRef<number[]>([]);
  const attachedVideoUrlsRef = useRef<Record<string, string>>({});

  useEffect(() => {
    attachedVideoUrlsRef.current = attachedVideoUrls;
  }, [attachedVideoUrls]);

  // Cleanup blob object URLs on unmount
  useEffect(() => {
    return () => {
      Object.values(attachedVideoUrlsRef.current).forEach((url) => {
        if (typeof url === 'string' && url.startsWith('blob:')) {
          URL.revokeObjectURL(url);
        }
      });
    };
  }, []);

  // Hydrate user projects from server (.data/projects.json), IndexedDB blobs & cached server YouTube videos
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const serverProjects = await fetchUserProjectsFromServer();
      if (cancelled) return;

      let mergedList: MovieRecapProject[] = [];
      setUserProjects((prevLocal) => {
        const map = new Map<string, MovieRecapProject>();
        for (const p of prevLocal) map.set(p.id, p);
        for (const sp of serverProjects) {
          if (!map.has(sp.id)) {
            map.set(sp.id, sp);
          }
        }
        mergedList = Array.from(map.values());
        saveUserProjectsToLocal(mergedList);
        return mergedList;
      });

      const localOrServer =
        mergedList.length > 0 ? mergedList : loadUserProjectsFromLocal();
      for (const proj of localOrServer) {
        if (proj.hasUploadedVideo && !attachedVideoUrlsRef.current[proj.id]) {
          const blob = await loadUploadedVideoBlob(proj.id);
          if (blob && !cancelled) {
            const objUrl = URL.createObjectURL(blob);
            setAttachedVideoUrls((prev) => ({
              ...prev,
              [proj.id]: objUrl,
            }));
            continue;
          }
        }
        if (proj.sourceVideoUrl && !attachedVideoUrlsRef.current[proj.id]) {
          try {
            const headRes = await fetch(proj.sourceVideoUrl, { method: 'HEAD' });
            if (headRes.ok && !cancelled) {
              setAttachedVideoUrls((prev) => ({
                ...prev,
                [proj.id]: proj.sourceVideoUrl!,
              }));
            }
          } catch {
            // Expired or unreachable server temp file
          }
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const activeProject =
    visibleProjects.find((p) => p.id === activeProjectId) || visibleProjects[0];

  const handleToggleShowDemoProjects = (next: boolean) => {
    setShowDemoProjects(next);
    saveShowDemoPreference(next);
  };

  const openNewJobModal = (options?: {
    youtubeUrl?: string;
    inputTab?: JobInputTab;
    jobMode?: JobMode;
  }) => {
    setNewJobModalConfig({
      isOpen: true,
      youtubeUrl: options?.youtubeUrl,
      inputTab: options?.inputTab,
      jobMode: options?.jobMode,
    });
    setIsMobileMenuOpen(false);
  };

  const handleAttachLocalVideoFile = useCallback(
    (projectId: string, file: File) => {
      const prevUrl = attachedVideoUrlsRef.current[projectId];
      if (prevUrl && prevUrl.startsWith('blob:')) {
        URL.revokeObjectURL(prevUrl);
      }
      const nextUrl = URL.createObjectURL(file);
      setAttachedVideoUrls((prev) => ({ ...prev, [projectId]: nextUrl }));
      void saveUploadedVideoBlob(projectId, file);

      setUserProjects((prev) => {
        const exists = prev.some((p) => p.id === projectId);
        if (!exists) return prev;
        const next = prev.map((p) =>
          p.id === projectId
            ? {
                ...p,
                hasUploadedVideo: true,
                sourceDownloadError: undefined,
                sourceDownloadErrorMm: undefined,
                sourceDownloadErrorDetail: undefined,
              }
            : p
        );
        saveUserProjectsToLocal(next);
        const updatedProj = next.find((p) => p.id === projectId);
        if (updatedProj) void persistUserProjectToServer(updatedProj);
        return next;
      });
    },
    []
  );

  const handleUpdateProject = (updated: MovieRecapProject) => {
    if (updated.sourceVideoUrl) {
      setAttachedVideoUrls((prev) => ({
        ...prev,
        [updated.id]: updated.sourceVideoUrl!,
      }));
    }

    if (updated.isDemo) {
      // Promote modified demo copy into userProjects so edits persist cleanly
      const promoted: MovieRecapProject = {
        ...updated,
        id: `${updated.id}-copy-${Date.now()}`,
        isDemo: false,
      };
      setUserProjects((prev) => {
        const next = [promoted, ...prev];
        saveUserProjectsToLocal(next);
        return next;
      });
      setActiveProjectId(promoted.id);
      void persistUserProjectToServer(promoted);
      return;
    }

    setUserProjects((prev) => {
      const next = prev.map((p) => (p.id === updated.id ? updated : p));
      saveUserProjectsToLocal(next);
      return next;
    });
    void persistUserProjectToServer(updated);
  };

  const handleCreateOrUpdateStoryProject = (
    storyProject: MovieRecapProject,
    options?: { selectAsActive?: boolean }
  ) => {
    const cleanStory: MovieRecapProject = {
      ...storyProject,
      isDemo: false,
      jobMode: 'story',
      sourceType: 'story',
    };

    setUserProjects((prev) => {
      const exists = prev.some((p) => p.id === cleanStory.id);
      const next = exists
        ? prev.map((p) => (p.id === cleanStory.id ? cleanStory : p))
        : [cleanStory, ...prev];
      saveUserProjectsToLocal(next);
      return next;
    });
    void persistUserProjectToServer(cleanStory);
    if (options?.selectAsActive !== false) {
      setActiveProjectId(cleanStory.id);
    }
  };

  const handleCreateProject = (
    newProj: MovieRecapProject,
    attachedVideoFile?: File,
    options?: { autoStartRenderMp4?: boolean }
  ) => {
    const cleanProject: MovieRecapProject = {
      ...newProj,
      isDemo: false,
      hasUploadedVideo: Boolean(attachedVideoFile) || Boolean(newProj.sourceVideoUrl),
    };

    if (attachedVideoFile) {
      const objUrl = URL.createObjectURL(attachedVideoFile);
      setAttachedVideoUrls((prev) => ({
        ...prev,
        [cleanProject.id]: objUrl,
      }));
      void saveUploadedVideoBlob(cleanProject.id, attachedVideoFile);
    } else if (cleanProject.sourceVideoUrl) {
      setAttachedVideoUrls((prev) => ({
        ...prev,
        [cleanProject.id]: cleanProject.sourceVideoUrl!,
      }));
    }

    setUserProjects((prev) => {
      const next = [cleanProject, ...prev];
      saveUserProjectsToLocal(next);
      return next;
    });
    void persistUserProjectToServer(cleanProject);

    setActiveProjectId(cleanProject.id);
    setStudioJumpSegmentId(undefined);
    setActiveTab('studio');
    if (options?.autoStartRenderMp4) {
      setPendingAutoRenderProjectId(cleanProject.id);
    }
  };

  const handleDeleteProject = (projectId: string) => {
    const existingUrl = attachedVideoUrlsRef.current[projectId];
    if (existingUrl) {
      if (existingUrl.startsWith('blob:')) {
        URL.revokeObjectURL(existingUrl);
      }
      setAttachedVideoUrls((prev) => {
        const copy = { ...prev };
        delete copy[projectId];
        return copy;
      });
    }
    void deleteUploadedVideoBlob(projectId);
    void deleteUserProjectFromServer(projectId);

    setUserProjects((prev) => {
      const next = prev.filter((p) => p.id !== projectId);
      saveUserProjectsToLocal(next);
      return next;
    });
  };

  const downloadBlobFile = useCallback(
    (
      fileName: string,
      content: string,
      mimeType: string,
      proj?: MovieRecapProject,
      format: ExportFormatType = 'PACKAGE_JSON'
    ) => {
      const blob = new Blob([content], { type: mimeType });
      if (proj) {
        recordProjectExport({
          projectId: proj.id,
          projectTitle: proj.englishTitle,
          fileName,
          format,
          fileSizeBytes: blob.size,
          outputRatio: proj.overlays.outputRatio,
          unitCount: proj.units.length,
        });
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
    },
    []
  );

  const buildCompleteExportBundle = useCallback((proj: MovieRecapProject) => {
    const syncedUnits = recalculateSmartSyncUnits(proj.units, {
      edgeRatePercent: proj.edgeRatePercent,
      shortPauses: proj.overlays.shortPauses,
      maxVideoSpeed: proj.maxVideoSpeed,
      maxVideoSlow: proj.maxVideoSlow,
    });

    const smartSyncPlan = buildSmartSyncPlanJson(
      proj.englishTitle,
      syncedUnits,
      proj.storyContext,
      proj.overlays
    );

    const timestampTranslations = {
      planner_mode: 'timestamp_translation_en_to_mm_narrator_v1',
      source_title: proj.englishTitle,
      myanmar_title: proj.myanmarTitle,
      voice_persona: proj.voicePersona,
      items: syncedUnits.map((u) => ({
        id: u.id,
        start: u.start,
        end: u.end,
        video_start: u.video_start,
        video_end: u.video_end,
        source_text: u.source_text,
        translation: u.translation,
      })),
    };

    const myanmarSrt = buildSrtContent(syncedUnits, 'mm_only');
    const bilingualSrt = buildSrtContent(syncedUnits, 'bilingual');

    const fullBundlePayload = {
      exported_at: new Date().toISOString(),
      project_id: proj.id,
      english_title: proj.englishTitle,
      myanmar_title: proj.myanmarTitle,
      smart_sync_plan: smartSyncPlan,
      timestamp_translations: timestampTranslations,
      subtitles: {
        myanmar_srt: myanmarSrt,
        bilingual_srt: bilingualSrt,
      },
    };

    return {
      fullBundlePayload,
      myanmarSrt,
    };
  }, []);

  const triggerGlobalProjectExport = useCallback(() => {
    if (!activeProject) return;

    exportTimerIdsRef.current.forEach((id) => window.clearTimeout(id));
    exportTimerIdsRef.current = [];

    const proj = activeProject;
    const planFile = `${proj.id}_smart_sync_plan.json`;
    const transFile = `${proj.id}_timestamp_translations.json`;
    const srtFile = `${proj.id}_myanmar.srt`;
    const bundleFile = `${proj.id}_recapmm_export_package.json`;

    setExportToastState({
      isOpen: true,
      isGenerating: true,
      progressPercent: 18,
      currentStageLabel:
        'Step 1/4 · Calculating 30fps V2 Midpoint Boundaries & Smart Sync...',
      completedFiles: [],
      project: proj,
    });

    const t1 = window.setTimeout(() => {
      setExportToastState((prev) => ({
        ...prev,
        progressPercent: 48,
        currentStageLabel:
          'Step 2/4 · Compiling Story Context & Per-ID Burmese Translations...',
        completedFiles: [planFile],
      }));
    }, 320);

    const t2 = window.setTimeout(() => {
      setExportToastState((prev) => ({
        ...prev,
        progressPercent: 78,
        currentStageLabel:
          'Step 3/4 · Formatting Myanmar & Bilingual .SRT Subtitle Tracks...',
        completedFiles: [planFile, transFile, srtFile],
      }));
    }, 680);

    const t3 = window.setTimeout(() => {
      const { fullBundlePayload } = buildCompleteExportBundle(proj);
      downloadBlobFile(
        bundleFile,
        JSON.stringify(fullBundlePayload, null, 2),
        'application/json',
        proj,
        'PACKAGE_JSON'
      );

      setExportToastState((prev) => ({
        ...prev,
        isGenerating: false,
        progressPercent: 100,
        currentStageLabel: `Step 4/4 · Exported ${bundleFile}`,
        completedFiles: [planFile, transFile, srtFile, bundleFile],
      }));
    }, 1050);

    exportTimerIdsRef.current = [t1, t2, t3];
  }, [activeProject, buildCompleteExportBundle, downloadBlobFile]);

  // Global Keyboard Shortcut Listener: Cmd+E (macOS) or Ctrl+E (Windows/Linux) from any view
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        triggerGlobalProjectExport();
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => {
      window.removeEventListener('keydown', handleGlobalKeyDown);
    };
  }, [triggerGlobalProjectExport]);

  const handleSelectNav = (tab: ActiveTab) => {
    setActiveTab(tab);
    setIsMobileMenuOpen(false);
  };

  const renderEmptyProjectFallback = () => (
    <div className="max-w-2xl mx-auto px-4 py-12 text-center">
      <div className="border border-[#1E2430] bg-[#11151E] rounded-2xl p-6 sm:p-10 space-y-4">
        <div className="w-12 h-12 rounded-xl bg-[#162033] border border-[#2B3B55] flex items-center justify-center text-[#60A5FA] mx-auto">
          <Link2 className="w-6 h-6" />
        </div>
        <h2 className="text-lg sm:text-xl font-bold text-white font-myanmar">
          No active recap project yet
        </h2>
        <p className="text-xs sm:text-sm text-[#94A3B8] font-myanmar">
          YouTube လင့်ခ် သို့မဟုတ် ဗီဒီယိုဖိုင် ထည့်သွင်း၍ Recap အသစ်ဖန်တီးပါ (သို့မဟုတ် Demo project များကို ဖွင့်ကြည့်နိုင်ပါသည်)။
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2.5 pt-2">
          <button
            onClick={() => openNewJobModal({ inputTab: 'link', jobMode: 'recap' })}
            className="px-4 py-2.5 bg-[#3B82F6] hover:bg-[#2563EB] text-white text-xs font-semibold rounded-lg flex items-center gap-2 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>New Recap Job</span>
          </button>
          <button
            onClick={() => handleToggleShowDemoProjects(true)}
            className="px-4 py-2.5 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-white text-xs font-medium rounded-lg flex items-center gap-2 cursor-pointer"
          >
            <Eye className="w-4 h-4 text-[#60A5FA]" />
            <span>Show demo projects</span>
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#0B0E14] text-[#E7EAF0]">
      {/* Responsive Top Navigation Header (Clean on 375px phone, <900px, and Desktop) */}
      <header className="border-b border-[#1E2430] bg-[#0B0E14]/95 sticky top-0 z-40 backdrop-blur-xs">
        <div className="flex items-center justify-between gap-3 px-3 sm:px-6 py-3 sm:py-4">
          {/* Zone 1: Wordmark */}
          <a
            href="#catalog"
            onClick={(e) => {
              e.preventDefault();
              handleSelectNav('catalog');
            }}
            className="text-base sm:text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0"
          >
            RecapMM Studio
          </a>

          {/* Zone 2 (Desktop >= 900px): Full 4 navigation links */}
          <nav className="hidden min-[900px]:flex items-center gap-6 text-sm font-medium text-[#94A3B8]">
            {NAV_ITEMS.map((item) => (
              <a
                key={item.id}
                href={`#${item.id}`}
                onClick={(e) => {
                  e.preventDefault();
                  handleSelectNav(item.id);
                }}
                className={`transition-colors whitespace-nowrap shrink-0 py-1 ${
                  activeTab === item.id
                    ? 'text-white underline underline-offset-8 decoration-[#3B82F6] decoration-2'
                    : 'hover:text-white'
                }`}
              >
                {item.label}
              </a>
            ))}
          </nav>

          {/* Zone 3: Primary CTA + Mobile Menu Toggle (<900px) */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => openNewJobModal({ inputTab: 'link', jobMode: 'recap' })}
              className="px-3 sm:px-4 py-2 text-xs font-semibold text-white bg-[#3B82F6] rounded-lg hover:bg-[#2563EB] transition-colors whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5 sm:hidden" />
              <span>New Recap Job</span>
            </button>

            <button
              type="button"
              onClick={() => setIsMobileMenuOpen((prev) => !prev)}
              aria-label={isMobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
              aria-expanded={isMobileMenuOpen}
              className="min-[900px]:hidden p-2 rounded-lg border border-[#242B3A] bg-[#11151E] text-[#CBD5E1] hover:text-white cursor-pointer"
            >
              {isMobileMenuOpen ? (
                <X className="w-4 h-4" />
              ) : (
                <Menu className="w-4 h-4" />
              )}
            </button>
          </div>
        </div>

        {/* Horizontal Scrollable Mobile/Tablet Tabs (<900px) — never truncates "Production Studio" */}
        <nav
          aria-label="Primary sections"
          className="min-[900px]:hidden flex items-center gap-1.5 px-3 py-2 border-t border-[#181E2B] bg-[#0D1118] overflow-x-auto"
        >
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => handleSelectNav(item.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                activeTab === item.id
                  ? 'bg-[#3B82F6] text-white font-semibold'
                  : 'bg-[#131823] text-[#94A3B8] hover:text-white'
              }`}
            >
              {item.label}
            </button>
          ))}
        </nav>

        {/* Collapsible Mobile Hamburger Drawer (<900px) */}
        {isMobileMenuOpen && (
          <div className="min-[900px]:hidden border-t border-[#1E2430] bg-[#0E131C] px-4 py-3 space-y-2.5">
            <div className="grid grid-cols-2 gap-2">
              {NAV_ITEMS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleSelectNav(item.id)}
                  className={`px-3 py-2 rounded-lg text-xs font-medium text-left border transition-colors cursor-pointer ${
                    activeTab === item.id
                      ? 'bg-[#17253B] border-[#3B82F6] text-white'
                      : 'bg-[#11151E] border-[#1E2430] text-[#CBD5E1]'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </header>

      {/* GitHub Sync, Live Voice & Global Export Toolbar (wraps cleanly on 375px) */}
      <div className="border-b border-[#1E2430] bg-[#0E131C] px-3 sm:px-6 py-2.5">
        <div className="max-w-[1400px] mx-auto flex flex-col lg:flex-row lg:items-center justify-between gap-2.5 text-xs">
          <div className="flex items-center gap-2 text-[#CBD5E1] font-mono-tabular min-w-0">
            <GitBranch className="w-3.5 h-3.5 text-[#60A5FA] shrink-0" />
            <span className="shrink-0 hidden sm:inline">Git Remote:</span>
            <span className="text-white font-semibold truncate">
              https://github.com/thetkomaung9/myanmarmovierecap.git
            </span>
            <span className="text-[#4ADE80] shrink-0 hidden md:inline">
              (main)
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => setIsLiveVoiceModalOpen(true)}
              disabled={!activeProject}
              className="px-2.5 sm:px-3 py-1.5 bg-[#1E293B] hover:bg-[#28354C] disabled:opacity-40 border border-[#3B82F6]/50 rounded-md text-[#60A5FA] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Mic className="w-3.5 h-3.5 text-[#4ADE80] shrink-0" />
              <span>Live Voice</span>
            </button>

            <button
              onClick={triggerGlobalProjectExport}
              disabled={!activeProject}
              title="Global Shortcut: Cmd+E (or Ctrl+E)"
              className="px-2.5 sm:px-3 py-1.5 bg-[#16A34A]/20 hover:bg-[#16A34A]/30 disabled:opacity-40 border border-[#16A34A]/40 rounded-md text-[#4ADE80] font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 shrink-0" />
              <span>Export</span>
              <kbd className="px-1 py-0.5 text-[10px] font-mono-tabular bg-[#0B0E14] border border-[#242B3A] rounded text-[#CBD5E1]">
                ⌘E
              </kbd>
            </button>

            <a
              href="/api/github/archive"
              download="myanmarmovierecap-source.tar.gz"
              className="px-2.5 sm:px-3 py-1.5 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] rounded-md text-[#CBD5E1] transition-colors cursor-pointer"
            >
              Source .tar.gz
            </a>

            <button
              onClick={() => setIsGitHubModalOpen(true)}
              className="px-2.5 sm:px-3 py-1.5 bg-[#1D4ED8] hover:bg-[#2563EB] text-white font-semibold rounded-md flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5 shrink-0" />
              <span>Push GitHub</span>
            </button>
          </div>
        </div>
      </div>

      {/* Main Content Area */}
      <main className="flex-1">
        {activeTab === 'catalog' && (
          <CatalogDiscoveryView
            projects={visibleProjects}
            activeProjectId={activeProject?.id || ''}
            showDemoProjects={showDemoProjects}
            onToggleShowDemoProjects={handleToggleShowDemoProjects}
            userProjectCount={userProjects.length}
            attachedVideoUrls={attachedVideoUrls}
            onAttachLocalVideoFile={handleAttachLocalVideoFile}
            onSelectProjectForStudio={(projectId, jumpSegmentId) => {
              const target = visibleProjects.find((p) => p.id === projectId);
              setActiveProjectId(projectId);
              setStudioJumpSegmentId(jumpSegmentId);
              setActiveTab(target?.jobMode === 'story' && !jumpSegmentId ? 'story' : 'studio');
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            onSelectProjectForWorkbench={(projectId) => {
              setActiveProjectId(projectId);
              setActiveTab('workbench');
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            onUpdateProject={handleUpdateProject}
            onDeleteProject={handleDeleteProject}
            onOpenNewJobModal={openNewJobModal}
          />
        )}

        {activeTab === 'story' && (
          <StoryStudioView
            activeProject={activeProject}
            storyProjects={userProjects.filter((p) => p.jobMode === 'story')}
            onCreateOrUpdateStoryProject={handleCreateOrUpdateStoryProject}
            onSelectStoryProject={(id) => {
              setActiveProjectId(id);
            }}
          />
        )}

        {activeTab === 'studio' &&
          (activeProject ? (
            <ProductionStudioView
              project={activeProject}
              projects={visibleProjects}
              initialSegmentId={studioJumpSegmentId}
              attachedVideoUrl={
                attachedVideoUrls[activeProject.id] ||
                activeProject.sourceVideoUrl ||
                null
              }
              autoOpenRenderProjectId={pendingAutoRenderProjectId}
              onClearAutoOpenRender={() => setPendingAutoRenderProjectId(null)}
              onAttachLocalVideoFile={handleAttachLocalVideoFile}
              onSelectProject={(id) => {
                setActiveProjectId(id);
                setStudioJumpSegmentId(undefined);
              }}
              onUpdateProject={handleUpdateProject}
              onOpenNewJobModal={() =>
                openNewJobModal({ inputTab: 'link', jobMode: 'recap' })
              }
              onOpenLiveVoiceModal={() => setIsLiveVoiceModalOpen(true)}
            />
          ) : (
            renderEmptyProjectFallback()
          ))}

        {activeTab === 'workbench' &&
          (activeProject ? (
            <SyncWorkbenchView
              project={activeProject}
              onUpdateProject={handleUpdateProject}
              onOpenInStudio={(segId) => {
                setStudioJumpSegmentId(segId);
                setActiveTab('studio');
              }}
            />
          ) : (
            renderEmptyProjectFallback()
          ))}

        {activeTab === 'memory' &&
          (activeProject ? (
            <StoryMemoryView
              project={activeProject}
              onUpdateProject={handleUpdateProject}
            />
          ) : (
            renderEmptyProjectFallback()
          ))}
      </main>

      {/* Quiet Editorial Footer */}
      <footer className="border-t border-[#1E2430] bg-[#0B0E14] px-4 sm:px-6 py-6 mt-12">
        <div className="max-w-[1400px] mx-auto flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-[#64748B] text-center sm:text-left">
          <div>
            RecapMM Studio — English to Myanmar Movie Narrator & 30fps Smart Sync Platform
          </div>
          <div className="flex flex-wrap items-center justify-center sm:justify-end gap-3 sm:gap-4">
            <button
              onClick={() => handleSelectNav('catalog')}
              className="hover:text-white transition-colors cursor-pointer"
            >
              Recap Catalog
            </button>
            <button
              onClick={() => handleSelectNav('studio')}
              className="hover:text-white transition-colors cursor-pointer"
            >
              Production Studio
            </button>
            <button
              onClick={() => handleSelectNav('story')}
              className="hover:text-white transition-colors cursor-pointer font-myanmar"
            >
              Story Studio (ပုံပြင်/ဝတ္ထု)
            </button>
            <button
              onClick={() => handleSelectNav('workbench')}
              className="hover:text-white transition-colors cursor-pointer"
            >
              Sync Workbench
            </button>
            <button
              onClick={() => handleSelectNav('memory')}
              className="hover:text-white transition-colors cursor-pointer"
            >
              Story Memory
            </button>
            {activeProject && (
              <button
                onClick={() => setIsLiveVoiceModalOpen(true)}
                className="text-[#4ADE80] hover:text-white transition-colors cursor-pointer font-mono-tabular"
              >
                Live Voice Studio
              </button>
            )}
            <button
              onClick={() => setIsGitHubModalOpen(true)}
              className="text-[#60A5FA] hover:text-white transition-colors cursor-pointer font-mono-tabular"
            >
              GitHub Sync
            </button>
          </div>
        </div>
      </footer>

      <NewRecapJobModal
        isOpen={newJobModalConfig.isOpen}
        initialYoutubeUrl={newJobModalConfig.youtubeUrl}
        initialInputTab={newJobModalConfig.inputTab}
        initialJobMode={newJobModalConfig.jobMode}
        onClose={() => setNewJobModalConfig({ isOpen: false })}
        onCreateProject={handleCreateProject}
      />

      <GitHubSyncModal
        isOpen={isGitHubModalOpen}
        onClose={() => setIsGitHubModalOpen(false)}
      />

      {activeProject && (
        <LiveVoiceStudioModal
          isOpen={isLiveVoiceModalOpen}
          project={activeProject}
          onClose={() => setIsLiveVoiceModalOpen(false)}
          onUpdateProject={handleUpdateProject}
        />
      )}

      {activeProject && (
        <VideoExportAndVeoModal
          isOpen={isGlobalVideoExportModalOpen}
          initialMode="export"
          project={activeProject}
          customVideoUrl={
            attachedVideoUrls[activeProject.id] ||
            activeProject.sourceVideoUrl ||
            null
          }
          onAttachLocalVideoFile={handleAttachLocalVideoFile}
          onClose={() => setIsGlobalVideoExportModalOpen(false)}
          onUpdateProject={handleUpdateProject}
          onAttachGeneratedVeoVideo={() => {}}
        />
      )}

      <GlobalExportToast
        toastState={exportToastState}
        onDismiss={() =>
          setExportToastState((prev) => ({ ...prev, isOpen: false }))
        }
        onDownloadBundleAgain={() => {
          const targetProj = exportToastState.project || activeProject;
          if (!targetProj) return;
          const { fullBundlePayload } = buildCompleteExportBundle(targetProj);
          downloadBlobFile(
            `${targetProj.id}_recapmm_export_package.json`,
            JSON.stringify(fullBundlePayload, null, 2),
            'application/json',
            targetProj,
            'PACKAGE_JSON'
          );
        }}
        onDownloadMyanmarSrt={() => {
          const targetProj = exportToastState.project || activeProject;
          if (!targetProj) return;
          const { myanmarSrt } = buildCompleteExportBundle(targetProj);
          downloadBlobFile(
            `${targetProj.id}_myanmar.srt`,
            myanmarSrt,
            'text/plain;charset=utf-8',
            targetProj,
            'SUBTITLE_SRT'
          );
        }}
        onOpenFinalVideoModal={() => {
          setIsGlobalVideoExportModalOpen(true);
        }}
      />
    </div>
  );
}
