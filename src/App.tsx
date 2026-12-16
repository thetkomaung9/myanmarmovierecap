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
import { ExportAnalyticsPanel } from './components/ExportAnalyticsPanel';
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
  getProjectSyncWindow,
  recalculateSmartSyncUnits,
} from './utils/smartSyncEngine';
import {
  EXPORT_HISTORY_EVENT,
  ExportFormatType,
  ExportHistoryEntry,
  getExportHistoryForProject,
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
  persistUserProjectsBatchToServer,
  saveShowDemoPreference,
  saveUploadedVideoBlob,
  saveUserProjectsToLocal,
} from './utils/projectStorage';
import {
  AudioLines,
  BookMarked,
  BookOpen,
  Download,
  Eye,
  Film,
  FolderKanban,
  FolderOutput,
  GitBranch,
  Link2,
  Menu,
  Mic,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  SlidersHorizontal,
  Terminal,
  Upload,
  X,
} from 'lucide-react';

type ActiveTab = 'catalog' | 'studio' | 'story' | 'workbench' | 'memory' | 'exports';

const NAV_ITEMS: Array<{
  id: ActiveTab;
  label: string;
  labelMm: string;
  sectionTitle: string;
  sectionTitleMm: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
}> = [
  {
    id: 'catalog',
    label: 'Projects',
    labelMm: 'ပရောဂျက်များ',
    sectionTitle: 'Projects',
    sectionTitleMm: 'ပရောဂျက်များ',
    icon: FolderKanban,
  },
  {
    id: 'studio',
    label: 'Production',
    labelMm: 'ထုတ်လုပ်ရေး',
    sectionTitle: 'Production Studio',
    sectionTitleMm: 'ထုတ်လုပ်ရေးစတူဒီယို',
    icon: SlidersHorizontal,
  },
  {
    id: 'story',
    label: 'Story Studio',
    labelMm: 'ပုံပြင်/ဝတ္ထု',
    sectionTitle: 'Story Studio',
    sectionTitleMm: 'ပုံပြင်/ဝတ္ထု',
    icon: BookOpen,
  },
  {
    id: 'workbench',
    label: 'Sync Workbench',
    labelMm: 'အချိန်ကိုက်ညှိ',
    sectionTitle: 'Sync Workbench',
    sectionTitleMm: 'အချိန်ကိုက်ညှိစက်',
    icon: AudioLines,
  },
  {
    id: 'memory',
    label: 'Story Memory',
    labelMm: 'ဇာတ်ကြောင်းမှတ်ဉာဏ်',
    sectionTitle: 'Story Memory',
    sectionTitleMm: 'ဇာတ်ကြောင်းမှတ်ဉာဏ်',
    icon: BookMarked,
  },
  {
    id: 'exports',
    label: 'Exports',
    labelMm: 'ထုတ်ယူထားသည်များ',
    sectionTitle: 'Exports',
    sectionTitleMm: 'ထုတ်ယူထားသည်များ',
    icon: FolderOutput,
  },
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
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState<boolean>(false);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState<boolean>(false);
  const [isSettingsMenuOpen, setIsSettingsMenuOpen] = useState<boolean>(false);
  const [isDeveloperModalOpen, setIsDeveloperModalOpen] = useState<boolean>(false);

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

  const [exportsHistory, setExportsHistory] = useState<ExportHistoryEntry[]>([]);

  const exportTimerIdsRef = useRef<number[]>([]);
  const attachedVideoUrlsRef = useRef<Record<string, string>>({});
  const settingsMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    attachedVideoUrlsRef.current = attachedVideoUrls;
  }, [attachedVideoUrls]);

  // Close settings dropdown on outside click or Escape
  useEffect(() => {
    if (!isSettingsMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        settingsMenuRef.current &&
        !settingsMenuRef.current.contains(e.target as Node)
      ) {
        setIsSettingsMenuOpen(false);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsSettingsMenuOpen(false);
    };
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleEscape);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [isSettingsMenuOpen]);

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
      const seriesBlobUrlCache = new Map<string, string>();
      for (const proj of localOrServer) {
        if (proj.hasUploadedVideo && !attachedVideoUrlsRef.current[proj.id]) {
          const seriesKey = proj.series?.seriesId;
          let objUrl = seriesKey ? seriesBlobUrlCache.get(seriesKey) : undefined;
          if (!objUrl) {
            const blob =
              (await loadUploadedVideoBlob(proj.id)) ||
              (seriesKey ? await loadUploadedVideoBlob(seriesKey) : null);
            if (blob && !cancelled) {
              objUrl = URL.createObjectURL(blob);
              if (seriesKey) seriesBlobUrlCache.set(seriesKey, objUrl);
            }
          }
          if (objUrl && !cancelled) {
            setAttachedVideoUrls((prev) => ({
              ...prev,
              [proj.id]: objUrl!,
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

  // Keep export history reactive for the Exports sidebar screen
  useEffect(() => {
    if (!activeProject) {
      setExportsHistory([]);
      return;
    }
    const refresh = () => {
      setExportsHistory(getExportHistoryForProject(activeProject.id));
    };
    refresh();
    window.addEventListener(EXPORT_HISTORY_EVENT, refresh);
    return () => {
      window.removeEventListener(EXPORT_HISTORY_EVENT, refresh);
    };
  }, [activeProject]);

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
    setIsSettingsMenuOpen(false);
  };

  const handleAttachLocalVideoFile = useCallback(
    (projectId: string, file: File) => {
      const nextUrl = URL.createObjectURL(file);

      setUserProjects((prev) => {
        const target = prev.find((p) => p.id === projectId);
        if (!target) {
          const prevUrl = attachedVideoUrlsRef.current[projectId];
          if (prevUrl && prevUrl.startsWith('blob:')) {
            URL.revokeObjectURL(prevUrl);
          }
          setAttachedVideoUrls((u) => ({ ...u, [projectId]: nextUrl }));
          void saveUploadedVideoBlob(projectId, file);
          return prev;
        }

        const seriesId = target.series?.seriesId;
        const targetIds = seriesId
          ? prev.filter((p) => p.series?.seriesId === seriesId).map((p) => p.id)
          : [projectId];

        setAttachedVideoUrls((u) => {
          const copy = { ...u };
          for (const tid of targetIds) {
            copy[tid] = nextUrl;
          }
          return copy;
        });

        void saveUploadedVideoBlob(seriesId || projectId, file);

        const next = prev.map((p) =>
          targetIds.includes(p.id)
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
        const changed = next.filter((p) => targetIds.includes(p.id));
        if (changed.length > 1) {
          void persistUserProjectsBatchToServer(changed);
        } else if (changed[0]) {
          void persistUserProjectToServer(changed[0]);
        }
        return next;
      });
    },
    []
  );

  const handleUpdateProject = useCallback((updated: MovieRecapProject) => {
    if (updated.isDemo) {
      // Promote modified demo copy into userProjects so edits persist cleanly
      const promoted: MovieRecapProject = {
        ...updated,
        id: `${updated.id}-copy-${Date.now()}`,
        isDemo: false,
      };
      if (promoted.sourceVideoUrl) {
        setAttachedVideoUrls((prev) => ({
          ...prev,
          [promoted.id]: promoted.sourceVideoUrl!,
        }));
      }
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
      const seriesId = updated.series?.seriesId;
      const next = prev.map((p) => {
        if (p.id === updated.id) return updated;
        if (seriesId && p.series?.seriesId === seriesId) {
          return {
            ...p,
            series: updated.series,
            ...(updated.sourceVideoUrl ? { sourceVideoUrl: updated.sourceVideoUrl } : {}),
            ...(updated.sourceDownloadJobId
              ? { sourceDownloadJobId: updated.sourceDownloadJobId }
              : {}),
            ...(updated.hasUploadedVideo ? { hasUploadedVideo: true } : {}),
          };
        }
        return p;
      });
      saveUserProjectsToLocal(next);

      if (seriesId) {
        const siblings = next.filter((p) => p.series?.seriesId === seriesId);
        if (updated.sourceVideoUrl) {
          setAttachedVideoUrls((u) => {
            const copy = { ...u };
            for (const sib of siblings) {
              copy[sib.id] = updated.sourceVideoUrl!;
            }
            return copy;
          });
        }
        void persistUserProjectsBatchToServer(siblings);
      } else {
        if (updated.sourceVideoUrl) {
          setAttachedVideoUrls((u) => ({
            ...u,
            [updated.id]: updated.sourceVideoUrl!,
          }));
        }
        void persistUserProjectToServer(updated);
      }
      return next;
    });
  }, []);

  const handleUpdateProjectsBatch = useCallback((updatedList: MovieRecapProject[]) => {
    if (updatedList.length === 0) return;
    const byId = new Map(updatedList.map((u) => [u.id, u]));
    setUserProjects((prev) => {
      const next = prev.map((p) => byId.get(p.id) || p);
      saveUserProjectsToLocal(next);
      return next;
    });
    void persistUserProjectsBatchToServer(updatedList);
  }, []);

  const handleSelectStudioProject = useCallback((projectId: string, jumpSegmentId?: number) => {
    setActiveProjectId(projectId);
    setStudioJumpSegmentId(jumpSegmentId);
    setUserProjects((prev) => {
      const target = prev.find((p) => p.id === projectId);
      const series = target?.series;
      if (!series) return prev;
      const activePart = series.parts.find((pt) => pt.projectId === projectId);
      if (!activePart || series.lastOpenedPartIndex === activePart.index) {
        return prev;
      }
      const nextSeries = { ...series, lastOpenedPartIndex: activePart.index };
      const next = prev.map((p) =>
        p.series?.seriesId === series.seriesId ? { ...p, series: nextSeries } : p
      );
      saveUserProjectsToLocal(next);
      return next;
    });
  }, []);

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

  const handleCreateSeriesProjects = (
    projectsToCreate: MovieRecapProject[],
    attachedVideoFile?: File,
    options?: { autoStartRenderMp4?: boolean }
  ) => {
    if (projectsToCreate.length === 0) return;
    const cleanProjects: MovieRecapProject[] = projectsToCreate.map((p) => ({
      ...p,
      isDemo: false,
      hasUploadedVideo: Boolean(attachedVideoFile) || Boolean(p.sourceVideoUrl),
    }));

    const seriesKey = cleanProjects[0]?.series?.seriesId || cleanProjects[0].id;
    if (attachedVideoFile) {
      const objUrl = URL.createObjectURL(attachedVideoFile);
      setAttachedVideoUrls((prev) => {
        const copy = { ...prev };
        for (const p of cleanProjects) {
          copy[p.id] = objUrl;
        }
        return copy;
      });
      void saveUploadedVideoBlob(seriesKey, attachedVideoFile);
    } else if (cleanProjects[0]?.sourceVideoUrl) {
      const sharedUrl = cleanProjects[0].sourceVideoUrl!;
      setAttachedVideoUrls((prev) => {
        const copy = { ...prev };
        for (const p of cleanProjects) {
          copy[p.id] = sharedUrl;
        }
        return copy;
      });
    }

    const incomingIds = new Set(cleanProjects.map((p) => p.id));
    setUserProjects((prev) => {
      const next = [...cleanProjects, ...prev.filter((p) => !incomingIds.has(p.id))];
      saveUserProjectsToLocal(next);
      return next;
    });
    void persistUserProjectsBatchToServer(cleanProjects);

    const firstPart = cleanProjects[0];
    setActiveProjectId(firstPart.id);
    setStudioJumpSegmentId(undefined);
    setActiveTab('studio');
    if (options?.autoStartRenderMp4) {
      setPendingAutoRenderProjectId(firstPart.id);
    }
  };

  const handleDeleteProject = (projectId: string) => {
    const existingUrl = attachedVideoUrlsRef.current[projectId];
    if (existingUrl) {
      setAttachedVideoUrls((prev) => {
        const copy = { ...prev };
        delete copy[projectId];
        if (existingUrl.startsWith('blob:') && !Object.values(copy).includes(existingUrl)) {
          URL.revokeObjectURL(existingUrl);
        }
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

  const handleDeleteSeries = (seriesId: string) => {
    const targetProjects = userProjects.filter((p) => p.series?.seriesId === seriesId);
    const targetIds = new Set(targetProjects.map((p) => p.id));

    setAttachedVideoUrls((prev) => {
      const copy = { ...prev };
      for (const tid of targetIds) {
        const u = copy[tid];
        delete copy[tid];
        if (u && u.startsWith('blob:') && !Object.values(copy).includes(u)) {
          URL.revokeObjectURL(u);
        }
      }
      return copy;
    });

    void deleteUploadedVideoBlob(seriesId);
    for (const tid of targetIds) {
      void deleteUploadedVideoBlob(tid);
      void deleteUserProjectFromServer(tid);
    }

    setUserProjects((prev) => {
      const next = prev.filter((p) => !targetIds.has(p.id));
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
      recapMode: proj.jobMode !== 'translate',
      ...getProjectSyncWindow(proj),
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

  const activeNavMeta =
    NAV_ITEMS.find((item) => item.id === activeTab) || NAV_ITEMS[0];

  const renderEmptyProjectFallback = () => (
    <div className="max-w-xl mx-auto px-4 py-12">
      <div className="border border-[#2C2F34] bg-[#17181B] rounded-[8px] p-6 sm:p-8 space-y-4 text-center">
        <div className="w-10 h-10 rounded-[6px] bg-[#1F2125] border border-[#2C2F34] flex items-center justify-center text-[#9A9EA6] mx-auto">
          <Link2 className="w-4 h-4" strokeWidth={1.75} />
        </div>
        <div className="space-y-1">
          <h2 className="text-[18px] font-semibold text-[#E8E9EB]">
            No active project selected
          </h2>
          <p className="text-[13px] text-[#9A9EA6] font-myanmar">
            YouTube လင့်ခ် သို့မဟုတ် ဗီဒီယိုဖိုင် ထည့်သွင်း၍ ပရောဂျက်အသစ် ဖန်တီးပါ (သို့မဟုတ် Demo project များကို ဖွင့်ကြည့်နိုင်ပါသည်)။
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
          <button
            type="button"
            onClick={() => openNewJobModal({ inputTab: 'link', jobMode: 'recap' })}
            className="studio-btn-primary px-3.5 py-2 flex items-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-4 h-4" strokeWidth={1.75} />
            <span>New project</span>
          </button>
          <button
            type="button"
            onClick={() => handleToggleShowDemoProjects(true)}
            className="studio-btn-secondary px-3.5 py-2 flex items-center gap-1.5 cursor-pointer"
          >
            <Eye className="w-4 h-4 text-[#9A9EA6]" strokeWidth={1.75} />
            <span>Show demo projects</span>
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-[#0F1012] text-[#E8E9EB]">
      {/* Fixed Left Sidebar (220px expanded, collapsible to 56px icons) */}
      <aside
        aria-label="Primary workspace navigation"
        className={`hidden md:flex flex-col justify-between sticky top-0 h-screen shrink-0 border-r border-[#2C2F34] bg-[#17181B] transition-[width] duration-150 ${
          isSidebarCollapsed ? 'w-[56px]' : 'w-[220px]'
        }`}
      >
        <div className="flex flex-col min-h-0">
          {/* Wordmark & Sidebar Collapse Toggle */}
          <div
            className={`h-12 flex items-center border-b border-[#2C2F34] shrink-0 ${
              isSidebarCollapsed ? 'justify-center px-2' : 'justify-between px-3.5'
            }`}
          >
            {!isSidebarCollapsed && (
              <a
                href="#catalog"
                onClick={(e) => {
                  e.preventDefault();
                  handleSelectNav('catalog');
                }}
                className="text-[15px] font-semibold tracking-tight text-[#E8E9EB] whitespace-nowrap truncate"
              >
                RecapMM Studio
              </a>
            )}
            <button
              type="button"
              onClick={() => setIsSidebarCollapsed((prev) => !prev)}
              title={isSidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              aria-label={isSidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              className="p-1.5 rounded-[6px] text-[#9A9EA6] hover:bg-[#26292D] hover:text-[#E8E9EB] transition-colors cursor-pointer shrink-0"
            >
              {isSidebarCollapsed ? (
                <PanelLeftOpen className="w-4 h-4" strokeWidth={1.75} />
              ) : (
                <PanelLeftClose className="w-4 h-4" strokeWidth={1.75} />
              )}
            </button>
          </div>

          {/* Navigation Items */}
          <nav className="p-2 space-y-0.5 overflow-y-auto">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleSelectNav(item.id)}
                  title={`${item.label} · ${item.labelMm}`}
                  className={`relative w-full flex items-center gap-2.5 rounded-[6px] text-[13px] transition-colors cursor-pointer ${
                    isSidebarCollapsed ? 'justify-center px-2 py-2.5' : 'px-3 py-2 text-left'
                  } ${
                    isActive
                      ? 'bg-[#1F2125] text-[#E8E9EB] font-medium'
                      : 'text-[#9A9EA6] hover:bg-[#26292D] hover:text-[#E8E9EB]'
                  }`}
                >
                  {isActive && (
                    <span
                      aria-hidden="true"
                      className="absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-r bg-[#E8833A]"
                    />
                  )}
                  <Icon
                    className={`w-4 h-4 shrink-0 ${
                      isActive ? 'text-[#E8833A]' : 'text-[#9A9EA6]'
                    }`}
                    strokeWidth={1.75}
                  />
                  {!isSidebarCollapsed && (
                    <span className="min-w-0 flex-1 truncate">
                      <span>{item.label}</span>
                      {item.id === 'story' && (
                        <span className="ml-1.5 text-[11px] text-[#6B7079] font-myanmar">
                          {item.labelMm}
                        </span>
                      )}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Active Project Footer inside Sidebar */}
        {!isSidebarCollapsed && activeProject && (
          <div className="p-3 border-t border-[#2C2F34] space-y-1 shrink-0">
            <div className="text-[11px] text-[#6B7079]">
              Active project · လက်ရှိ
            </div>
            <div className="text-[12px] font-medium text-[#E8E9EB] truncate">
              {activeProject.englishTitle}
            </div>
            <div className="text-[11px] text-[#9A9EA6] font-myanmar truncate">
              {activeProject.myanmarTitle}
            </div>
          </div>
        )}
      </aside>

      {/* Mobile Navigation Drawer (< md) */}
      {isMobileMenuOpen && (
        <div
          className="fixed inset-0 z-50 md:hidden bg-black/70 flex"
          onClick={() => setIsMobileMenuOpen(false)}
        >
          <aside
            className="w-[240px] h-full bg-[#17181B] border-r border-[#2C2F34] flex flex-col justify-between p-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-3">
              <div className="flex items-center justify-between pb-2 border-b border-[#2C2F34]">
                <span className="text-[15px] font-semibold text-[#E8E9EB]">
                  RecapMM Studio
                </span>
                <button
                  type="button"
                  onClick={() => setIsMobileMenuOpen(false)}
                  aria-label="Close navigation menu"
                  className="p-1.5 rounded-[6px] text-[#9A9EA6] hover:bg-[#26292D] hover:text-[#E8E9EB] cursor-pointer"
                >
                  <X className="w-4 h-4" strokeWidth={1.75} />
                </button>
              </div>
              <nav className="space-y-1">
                {NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  const isActive = activeTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleSelectNav(item.id)}
                      className={`relative w-full flex items-center gap-2.5 px-3 py-2 rounded-[6px] text-[13px] text-left transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-[#1F2125] text-[#E8E9EB] font-medium'
                          : 'text-[#9A9EA6] hover:bg-[#26292D] hover:text-[#E8E9EB]'
                      }`}
                    >
                      {isActive && (
                        <span
                          aria-hidden="true"
                          className="absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-r bg-[#E8833A]"
                        />
                      )}
                      <Icon
                        className={`w-4 h-4 shrink-0 ${
                          isActive ? 'text-[#E8833A]' : 'text-[#9A9EA6]'
                        }`}
                        strokeWidth={1.75}
                      />
                      <span className="truncate">
                        {item.label}
                        <span className="ml-1.5 text-[11px] text-[#6B7079] font-myanmar">
                          {item.labelMm}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </nav>
            </div>
            {activeProject && (
              <div className="pt-3 border-t border-[#2C2F34] space-y-0.5">
                <div className="text-[11px] text-[#6B7079]">Active project</div>
                <div className="text-[12px] font-medium text-[#E8E9EB] truncate">
                  {activeProject.englishTitle}
                </div>
              </div>
            )}
          </aside>
        </div>
      )}

      {/* Right Workspace Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Slim 48px Top Bar */}
        <header className="h-12 border-b border-[#2C2F34] bg-[#17181B] px-3 sm:px-5 flex items-center justify-between gap-3 sticky top-0 z-40 shrink-0">
          {/* Left: Mobile drawer trigger + current section title */}
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setIsMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="md:hidden p-1.5 rounded-[6px] border border-[#2C2F34] bg-[#1F2125] text-[#E8E9EB] hover:bg-[#26292D] cursor-pointer shrink-0"
            >
              <Menu className="w-4 h-4" strokeWidth={1.75} />
            </button>
            <div className="flex items-baseline gap-2 min-w-0 truncate">
              <h1 className="text-[15px] font-semibold text-[#E8E9EB] whitespace-nowrap">
                {activeNavMeta.sectionTitle}
              </h1>
              <span className="text-[12px] text-[#6B7079] font-myanmar truncate hidden sm:inline">
                · {activeNavMeta.sectionTitleMm}
              </span>
            </div>
          </div>

          {/* Right: Primary "New project" button + Settings gear menu */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() =>
                openNewJobModal({ inputTab: 'link', jobMode: 'recap' })
              }
              className="studio-btn-primary px-3 py-1.5 flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-4 h-4 shrink-0" strokeWidth={1.75} />
              <span>New project</span>
            </button>

            <div className="relative" ref={settingsMenuRef}>
              <button
                type="button"
                onClick={() => setIsSettingsMenuOpen((prev) => !prev)}
                aria-label="Workspace settings and developer options"
                aria-expanded={isSettingsMenuOpen}
                className="p-1.5 rounded-[6px] border border-[#2C2F34] bg-[#1F2125] hover:bg-[#26292D] text-[#9A9EA6] hover:text-[#E8E9EB] transition-colors cursor-pointer"
              >
                <Settings className="w-4 h-4" strokeWidth={1.75} />
              </button>

              {isSettingsMenuOpen && (
                <div className="studio-menu absolute right-0 mt-1.5 w-64 py-1.5 z-50">
                  <div className="px-3 py-1.5 text-[11px] text-[#6B7079] border-b border-[#2C2F34]">
                    Workspace tools · ဆက်တင်များ
                  </div>

                  <button
                    type="button"
                    disabled={!activeProject}
                    onClick={() => {
                      setIsSettingsMenuOpen(false);
                      setIsLiveVoiceModalOpen(true);
                    }}
                    className="w-full px-3 py-2 text-left text-[13px] text-[#E8E9EB] hover:bg-[#26292D] disabled:opacity-45 flex items-center justify-between gap-2 cursor-pointer"
                  >
                    <span className="flex items-center gap-2">
                      <Mic className="w-4 h-4 text-[#9A9EA6]" strokeWidth={1.75} />
                      <span>Live Voice</span>
                    </span>
                    <span className="text-[11px] text-[#6B7079] font-myanmar">
                      တိုက်ရိုက်အသံ
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={!activeProject}
                    onClick={() => {
                      setIsSettingsMenuOpen(false);
                      setIsGlobalVideoExportModalOpen(true);
                    }}
                    className="w-full px-3 py-2 text-left text-[13px] text-[#E8E9EB] hover:bg-[#26292D] disabled:opacity-45 flex items-center justify-between gap-2 cursor-pointer"
                  >
                    <span className="flex items-center gap-2">
                      <Film className="w-4 h-4 text-[#9A9EA6]" strokeWidth={1.75} />
                      <span>Render &amp; export video</span>
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={!activeProject}
                    onClick={() => {
                      setIsSettingsMenuOpen(false);
                      triggerGlobalProjectExport();
                    }}
                    className="w-full px-3 py-2 text-left text-[13px] text-[#E8E9EB] hover:bg-[#26292D] disabled:opacity-45 flex items-center justify-between gap-2 cursor-pointer"
                  >
                    <span className="flex items-center gap-2">
                      <Download
                        className="w-4 h-4 text-[#9A9EA6]"
                        strokeWidth={1.75}
                      />
                      <span>Export package</span>
                    </span>
                    <span className="text-[11px] font-mono-tabular text-[#6B7079]">
                      ⌘E
                    </span>
                  </button>

                  <div className="my-1 border-t border-[#2C2F34]" />

                  <button
                    type="button"
                    onClick={() =>
                      handleToggleShowDemoProjects(!showDemoProjects)
                    }
                    className="w-full px-3 py-2 text-left text-[13px] text-[#E8E9EB] hover:bg-[#26292D] flex items-center justify-between gap-2 cursor-pointer"
                  >
                    <span className="flex items-center gap-2">
                      <Eye className="w-4 h-4 text-[#9A9EA6]" strokeWidth={1.75} />
                      <span>Demo projects</span>
                    </span>
                    <span className="text-[11px] text-[#9A9EA6]">
                      {showDemoProjects ? 'Shown' : 'Hidden'}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setIsSettingsMenuOpen(false);
                      setIsDeveloperModalOpen(true);
                    }}
                    className="w-full px-3 py-2 text-left text-[13px] text-[#E8E9EB] hover:bg-[#26292D] flex items-center justify-between gap-2 cursor-pointer"
                  >
                    <span className="flex items-center gap-2">
                      <Terminal
                        className="w-4 h-4 text-[#9A9EA6]"
                        strokeWidth={1.75}
                      />
                      <span>Developer &amp; Git</span>
                    </span>
                    <span className="text-[11px] text-[#6B7079]">Ops</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Main Content Area */}
        <main className="flex-1 min-w-0">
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
                handleSelectStudioProject(projectId, jumpSegmentId);
                setActiveTab(
                  target?.jobMode === 'story' && !jumpSegmentId ? 'story' : 'studio'
                );
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              onSelectProjectForWorkbench={(projectId) => {
                setActiveProjectId(projectId);
                setActiveTab('workbench');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              onUpdateProject={handleUpdateProject}
              onDeleteProject={handleDeleteProject}
              onDeleteSeries={handleDeleteSeries}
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
                  handleSelectStudioProject(id);
                }}
                onUpdateProject={handleUpdateProject}
                onUpdateProjectsBatch={handleUpdateProjectsBatch}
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

          {activeTab === 'exports' &&
            (activeProject ? (
              <div className="max-w-[1400px] mx-auto px-4 sm:px-6 py-5 space-y-4">
                <div className="studio-panel p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h2 className="text-[15px] font-semibold text-[#E8E9EB]">
                      {activeProject.englishTitle}
                      <span className="ml-2 text-[13px] font-normal text-[#9A9EA6] font-myanmar">
                        · {activeProject.myanmarTitle}
                      </span>
                    </h2>
                    <p className="text-[12px] text-[#6B7079] mt-0.5">
                      Rendered videos saved in browser storage and export package history
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={triggerGlobalProjectExport}
                      className="studio-btn-secondary px-3 py-1.5 flex items-center gap-1.5 cursor-pointer"
                    >
                      <Download className="w-4 h-4" strokeWidth={1.75} />
                      <span>Export JSON &amp; SRT</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsGlobalVideoExportModalOpen(true)}
                      className="studio-btn-primary px-3 py-1.5 flex items-center gap-1.5 cursor-pointer"
                    >
                      <Film className="w-4 h-4" strokeWidth={1.75} />
                      <span>Render MP4</span>
                    </button>
                  </div>
                </div>

                <ExportAnalyticsPanel
                  project={activeProject}
                  history={exportsHistory}
                  onSwitchToExportTab={() =>
                    setIsGlobalVideoExportModalOpen(true)
                  }
                />
              </div>
            ) : (
              renderEmptyProjectFallback()
            ))}
        </main>
      </div>

      {/* Developer & Repository Modal (moved out of main view) */}
      {isDeveloperModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
          onClick={() => setIsDeveloperModalOpen(false)}
        >
          <div
            className="studio-menu w-full max-w-lg overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-[#2C2F34] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Terminal className="w-4 h-4 text-[#E8833A]" strokeWidth={1.75} />
                <h2 className="text-[15px] font-semibold text-[#E8E9EB]">
                  Developer &amp; repository tools
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setIsDeveloperModalOpen(false)}
                aria-label="Close developer dialog"
                className="p-1 rounded-[6px] text-[#9A9EA6] hover:bg-[#26292D] hover:text-[#E8E9EB] cursor-pointer"
              >
                <X className="w-4 h-4" strokeWidth={1.75} />
              </button>
            </div>

            <div className="p-4 space-y-4">
              {/* Git Remote Info */}
              <div className="studio-raised p-3 space-y-2">
                <div className="flex items-center justify-between gap-2 text-[12px]">
                  <span className="text-[#9A9EA6] flex items-center gap-1.5">
                    <GitBranch className="w-4 h-4" strokeWidth={1.75} />
                    <span>Git remote</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5 text-[11px] text-[#9A9EA6]">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#3FB37F]" />
                    <span>main</span>
                  </span>
                </div>
                <div className="text-[12px] font-mono-tabular text-[#E8E9EB] break-all">
                  https://github.com/thetkomaung9/myanmarmovierecap.git
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setIsDeveloperModalOpen(false);
                      setIsGitHubModalOpen(true);
                    }}
                    className="studio-btn-primary px-3 py-1.5 flex items-center gap-1.5 cursor-pointer"
                  >
                    <Upload className="w-4 h-4" strokeWidth={1.75} />
                    <span>Push GitHub</span>
                  </button>
                  <a
                    href="/api/github/archive"
                    download="myanmarmovierecap-source.tar.gz"
                    className="studio-btn-secondary px-3 py-1.5 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-4 h-4" strokeWidth={1.75} />
                    <span>Source .tar.gz</span>
                  </a>
                </div>
              </div>

              {/* Studio Tools & Shortcuts */}
              <div className="studio-raised p-3 space-y-2.5">
                <div className="text-[12px] font-medium text-[#E8E9EB]">
                  Studio tools &amp; shortcuts
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={!activeProject}
                    onClick={() => {
                      setIsDeveloperModalOpen(false);
                      setIsLiveVoiceModalOpen(true);
                    }}
                    className="studio-btn-secondary px-3 py-1.5 flex items-center gap-1.5 cursor-pointer"
                  >
                    <Mic className="w-4 h-4" strokeWidth={1.75} />
                    <span>Live Voice</span>
                  </button>
                  <button
                    type="button"
                    disabled={!activeProject}
                    onClick={() => {
                      setIsDeveloperModalOpen(false);
                      triggerGlobalProjectExport();
                    }}
                    className="studio-btn-secondary px-3 py-1.5 flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-4 h-4" strokeWidth={1.75} />
                    <span>Export package</span>
                  </button>
                </div>
                <div className="pt-2 border-t border-[#2C2F34] flex items-center justify-between text-[12px] text-[#9A9EA6]">
                  <span>Export Smart Sync JSON &amp; SRT package</span>
                  <span className="font-mono-tabular text-[#E8E9EB]">
                    ⌘E / Ctrl+E
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      <NewRecapJobModal
        isOpen={newJobModalConfig.isOpen}
        initialYoutubeUrl={newJobModalConfig.youtubeUrl}
        initialInputTab={newJobModalConfig.inputTab}
        initialJobMode={newJobModalConfig.jobMode}
        onClose={() => setNewJobModalConfig({ isOpen: false })}
        onCreateProject={handleCreateProject}
        onCreateSeriesProjects={handleCreateSeriesProjects}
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
