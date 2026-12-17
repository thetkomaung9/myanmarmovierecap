import { MovieRecapProject, StorySeriesMeta } from '../data/recapCatalog';
import { getProjectSyncWindow, recalculateSmartSyncUnits } from './smartSyncEngine';

const USER_PROJECTS_STORAGE_KEY = 'recapmm_user_projects_v1';
const SHOW_DEMO_STORAGE_KEY = 'recapmm_show_demo_projects_v1';
const STORY_SERIES_STORAGE_KEY = 'recapmm_story_series_v1';

const VIDEO_DB_NAME = 'recapmm_media_db_v1';
const VIDEO_STORE_NAME = 'uploaded_videos';

/**
 * Strip transient fields or oversized inline audio before saving to localStorage/server
 * while keeping full text, timestamps, story memory, and overlay configuration intact.
 */
function sanitizeProjectForStorage(
  project: MovieRecapProject,
  preserveAudio = false,
  preserveImages = true
): MovieRecapProject {
  return {
    ...project,
    overlays: preserveImages
      ? project.overlays
      : {
          ...project.overlays,
          logoImageDataUrl: undefined,
        },
    units: project.units.map((u) => {
      const next = { ...u };
      if (!preserveAudio) {
        delete next.audioDataUrl;
      }
      if (!preserveImages && next.imageUrl && next.imageUrl.startsWith('data:')) {
        delete next.imageUrl;
      }
      return next;
    }),
  };
}

export function loadShowDemoPreference(): boolean {
  try {
    return window.localStorage.getItem(SHOW_DEMO_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function saveShowDemoPreference(show: boolean): void {
  try {
    window.localStorage.setItem(SHOW_DEMO_STORAGE_KEY, show ? 'true' : 'false');
  } catch {
    // Ignore storage errors
  }
}

export function repairSeriesPartSyncWindows(
  project: MovieRecapProject
): MovieRecapProject {
  if (
    !project ||
    !project.series ||
    !Array.isArray(project.units) ||
    project.units.length === 0
  ) {
    return project;
  }

  const win = getProjectSyncWindow(project);
  if (
    typeof win.windowStartSec !== 'number' ||
    typeof win.windowEndSec !== 'number'
  ) {
    return project;
  }

  const isRecap = project.jobMode !== 'translate';
  const startBound = win.windowStartSec;
  const endBound = win.windowEndSec;

  const needsRepair = project.units.some((u) => {
    if (u.video_start < startBound - 0.001 || u.video_end > endBound + 0.001) {
      return true;
    }
    if (isRecap && u.video_start < Math.max(startBound, u.start - 1.5) - 0.001) {
      return true;
    }
    return false;
  });

  if (!needsRepair) {
    return project;
  }

  const repairedUnits = recalculateSmartSyncUnits(project.units, {
    edgeRatePercent: project.edgeRatePercent,
    shortPauses: project.overlays?.shortPauses ?? true,
    maxVideoSpeed: project.maxVideoSpeed,
    maxVideoSlow: project.maxVideoSlow,
    recapMode: isRecap,
    windowStartSec: startBound,
    windowEndSec: endBound,
  });

  return {
    ...project,
    units: repairedUnits,
  };
}

export function recoverStuckAnalyzingParts(
  projects: MovieRecapProject[]
): MovieRecapProject[] {
  if (!Array.isArray(projects) || projects.length === 0) {
    return projects;
  }

  const projectsById = new Map<string, MovieRecapProject>();
  for (const project of projects) {
    if (project && typeof project.id === 'string') {
      projectsById.set(project.id, project);
    }
  }

  return projects.map((project) => {
    if (!project.series || !Array.isArray(project.series.parts)) {
      return project;
    }

    const needsRecovery = project.series.parts.some(
      (part) => part.status === 'analyzing' || part.previousStatus !== undefined
    );
    if (!needsRecovery) {
      return project;
    }

    const recoveredParts = project.series.parts.map((part) => {
      if (part.status !== 'analyzing') {
        if (part.previousStatus === undefined) {
          return part;
        }
        return {
          ...part,
          previousStatus: undefined,
        };
      }

      const partProject = projectsById.get(part.projectId);
      const hasGeneratedUnits = Boolean(
        partProject && Array.isArray(partProject.units) && partProject.units.length > 0
      );
      const fallbackStatus =
        part.previousStatus === 'ready' ||
        part.previousStatus === 'rendered' ||
        part.previousStatus === 'pending'
          ? part.previousStatus
          : hasGeneratedUnits
          ? 'ready'
          : 'pending';

      return {
        ...part,
        status: fallbackStatus,
        previousStatus: undefined,
      };
    });

    return {
      ...project,
      series: {
        ...project.series,
        parts: recoveredParts,
      },
    };
  });
}

export function loadUserProjectsFromLocal(): MovieRecapProject[] {
  try {
    const raw = window.localStorage.getItem(USER_PROJECTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const normalized = parsed
        .filter((p) => p && typeof p.id === 'string' && !p.isDemo)
        .map(repairSeriesPartSyncWindows);
      return recoverStuckAnalyzingParts(normalized);
    }
  } catch {
    // Ignore storage parse error
  }
  return [];
}

export function saveUserProjectsToLocal(projects: MovieRecapProject[]): void {
  const userOnly = projects.filter((p) => !p.isDemo);
  try {
    window.localStorage.setItem(
      USER_PROJECTS_STORAGE_KEY,
      JSON.stringify(userOnly.map((p) => sanitizeProjectForStorage(p, true, true)))
    );
  } catch {
    // Retry without inline WAV audio first
    try {
      window.localStorage.setItem(
        USER_PROJECTS_STORAGE_KEY,
        JSON.stringify(userOnly.map((p) => sanitizeProjectForStorage(p, false, true)))
      );
    } catch {
      // Final fallback: strip inline images as well if quota is tight
      try {
        window.localStorage.setItem(
          USER_PROJECTS_STORAGE_KEY,
          JSON.stringify(userOnly.map((p) => sanitizeProjectForStorage(p, false, false)))
        );
      } catch {
        // Ignore if storage is disabled
      }
    }
  }
}

export async function fetchUserProjectsFromServer(): Promise<MovieRecapProject[]> {
  try {
    const res = await fetch('/api/projects');
    if (!res.ok) return [];
    const data = await res.json();
    if (Array.isArray(data.projects)) {
      const normalized = data.projects
        .filter(
          (p: MovieRecapProject) => p && typeof p.id === 'string' && !p.isDemo
        )
        .map(repairSeriesPartSyncWindows);
      return recoverStuckAnalyzingParts(normalized);
    }
  } catch {
    // Offline or server unavailable
  }
  return [];
}

export async function persistUserProjectToServer(
  project: MovieRecapProject
): Promise<void> {
  if (project.isDemo) return;
  try {
    await fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: sanitizeProjectForStorage(project, false),
      }),
    });
  } catch {
    // Keep localStorage copy even if server call fails
  }
}

export async function persistUserProjectsBatchToServer(
  projects: MovieRecapProject[]
): Promise<void> {
  const userOnly = projects.filter((p) => !p.isDemo);
  if (userOnly.length === 0) return;
  try {
    await fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projects: userOnly.map((p) => sanitizeProjectForStorage(p, false)),
      }),
    });
  } catch {
    // Keep localStorage copy even if server call fails
  }
}

export async function deleteUserProjectFromServer(
  projectId: string
): Promise<void> {
  try {
    await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
    });
  } catch {
    // Ignore network error
  }
}

// --- IndexedDB for persisting uploaded MP4 / MOV / WEBM blobs across page refreshes ---

function openMediaDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(VIDEO_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(VIDEO_STORE_NAME)) {
        db.createObjectStore(VIDEO_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveUploadedVideoBlob(
  projectId: string,
  fileBlob: Blob
): Promise<void> {
  try {
    const db = await openMediaDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(VIDEO_STORE_NAME, 'readwrite');
      tx.objectStore(VIDEO_STORE_NAME).put(fileBlob, projectId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore IndexedDB error
  }
}

export async function loadUploadedVideoBlob(
  projectId: string
): Promise<Blob | null> {
  try {
    const db = await openMediaDb();
    const result = await new Promise<Blob | null>((resolve, reject) => {
      const tx = db.transaction(VIDEO_STORE_NAME, 'readonly');
      const req = tx.objectStore(VIDEO_STORE_NAME).get(projectId);
      req.onsuccess = () => resolve((req.result as Blob) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return result;
  } catch {
    return null;
  }
}

export async function deleteUploadedVideoBlob(projectId: string): Promise<void> {
  try {
    const db = await openMediaDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(VIDEO_STORE_NAME, 'readwrite');
      tx.objectStore(VIDEO_STORE_NAME).delete(projectId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore IndexedDB error
  }
}

export function loadStorySeriesFromLocal(): StorySeriesMeta[] {
  try {
    const raw = window.localStorage.getItem(STORY_SERIES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((s) => s && typeof s.id === 'string');
    }
  } catch {
    // Ignore storage parse error
  }
  return [];
}

export function saveStorySeriesToLocal(seriesList: StorySeriesMeta[]): void {
  try {
    window.localStorage.setItem(
      STORY_SERIES_STORAGE_KEY,
      JSON.stringify(seriesList.slice(0, 30))
    );
  } catch {
    // Ignore storage quota error
  }
}

export function mergeSeriesWithProjects(
  localSeries: StorySeriesMeta[],
  projects: MovieRecapProject[]
): StorySeriesMeta[] {
  const map = new Map<string, StorySeriesMeta>();
  for (const s of localSeries) {
    if (s && s.id) map.set(s.id, s);
  }
  for (const p of projects) {
    if (!p.seriesId) continue;
    if (!map.has(p.seriesId)) {
      map.set(p.seriesId, {
        id: p.seriesId,
        titleEn: p.seriesTitleEn || p.englishTitle || 'Story Series',
        titleMm: p.seriesTitleMm || p.myanmarTitle || 'ဇာတ်လမ်းတွဲ',
        episodeCount: p.totalEpisodes || 1,
        minutesPerEpisode: p.targetRecapMinutes || 3,
        detectedLanguage: p.storyDetectedLanguage,
        adaptMode: p.storyAdaptMode,
        voicePersona: p.voicePersona,
        ttsEngine: p.ttsEngine,
        outputRatio: p.overlays?.outputRatio || '16:9',
        stylePreset: p.storyStylePreset || 'watercolor_storybook',
        customStyleText: p.storyCustomStyle || '',
        storyBible: p.storyBible || {
          characters: [],
          locations: [],
          era: '',
          globalStyleLine: '',
          summary: '',
        },
        createdAt: new Date().toISOString(),
      });
    }
  }
  return Array.from(map.values()).sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}
