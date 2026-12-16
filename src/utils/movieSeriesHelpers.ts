import {
  MovieRecapProject,
  MovieSeriesMeta,
  MovieSeriesPart,
  MovieSeriesPartStatus,
} from '../data/recapCatalog';
import {
  StoryContextMemory,
  getProjectSyncWindow,
  mmNumber,
} from './smartSyncEngine';

export { getProjectSyncWindow };

export function computeEqualPartRanges(
  totalSec: number,
  partCount: number
): Array<{ index: number; startSec: number; endSec: number }> {
  const safeCount = Math.max(1, Math.min(12, Math.round(partCount || 1)));
  const safeTotal = Math.max(safeCount, Math.round(totalSec || 0));
  const ranges: Array<{ index: number; startSec: number; endSec: number }> = [];

  for (let i = 0; i < safeCount; i++) {
    const startSec = Math.round((i * safeTotal) / safeCount);
    const endSec =
      i === safeCount - 1
        ? safeTotal
        : Math.round(((i + 1) * safeTotal) / safeCount);
    ranges.push({
      index: i + 1,
      startSec,
      endSec: Math.max(startSec + 1, endSec),
    });
  }
  return ranges;
}

export function formatDefaultPartEpisodeLabel(
  partIndex: number,
  partCount: number
): string {
  if (partCount > 1 && partIndex === partCount) {
    return 'ဇာတ်သိမ်းပိုင်း';
  }
  return `အပိုင်း (${mmNumber(Math.max(1, partIndex))})`;
}

export function snapPartBoundary(
  parts: MovieSeriesPart[],
  completedPartIndex: number,
  returnedSegments: Array<{ start?: number; end?: number }>
): MovieSeriesPart[] {
  const idx = parts.findIndex((p) => p.index === completedPartIndex);
  if (idx < 0 || idx >= parts.length - 1 || returnedSegments.length === 0) {
    return parts;
  }

  const current = parts[idx];
  const next = parts[idx + 1];
  const maxSegEnd = returnedSegments.reduce(
    (max, s) => Math.max(max, Number(s.end) || 0),
    0
  );
  if (!Number.isFinite(maxSegEnd) || maxSegEnd <= 0) {
    return parts;
  }

  const roundedEnd = Math.round(maxSegEnd);
  const diffFromNominal = Math.abs(roundedEnd - current.endSec);
  const fitsBounds =
    roundedEnd >= current.startSec + 10 &&
    roundedEnd <= next.endSec - 10 &&
    diffFromNominal <= 120;

  if (!fitsBounds) {
    return parts;
  }

  return parts.map((p, i) => {
    if (i === idx) return { ...p, endSec: roundedEnd };
    if (i === idx + 1) return { ...p, startSec: roundedEnd };
    return p;
  });
}

export function getActiveSeriesPart(
  project: MovieRecapProject
): MovieSeriesPart | undefined {
  if (!project.series) return undefined;
  return project.series.parts.find((p) => p.projectId === project.id);
}

export function updateSeriesPartStatus(
  series: MovieSeriesMeta,
  partIndex: number,
  patch: Partial<MovieSeriesPart> & { status?: MovieSeriesPartStatus }
): MovieSeriesMeta {
  return {
    ...series,
    parts: series.parts.map((p) =>
      p.index === partIndex ? { ...p, ...patch } : p
    ),
  };
}

export function syncSeriesAcrossProjects(
  projects: MovieRecapProject[],
  seriesId: string,
  updater: (prev: MovieSeriesMeta) => MovieSeriesMeta,
  sharedSourcePatch?: Partial<MovieRecapProject>
): MovieRecapProject[] {
  const sample = projects.find((p) => p.series?.seriesId === seriesId)?.series;
  if (!sample) return projects;
  const nextSeries = updater(sample);

  return projects.map((p) => {
    if (p.series?.seriesId !== seriesId) return p;
    return {
      ...p,
      ...(sharedSourcePatch || {}),
      series: nextSeries,
    };
  });
}

export function buildPreviousPartsSummary(
  series: MovieSeriesMeta,
  targetPartIndex: number,
  allProjects: MovieRecapProject[]
): string {
  const chunks: string[] = [];
  for (const part of series.parts) {
    if (part.index >= targetPartIndex) break;
    let summary = part.partSummary?.trim();
    if (!summary) {
      const partProj = allProjects.find((p) => p.id === part.projectId);
      if (partProj) {
        const lastLine =
          partProj.units[partProj.units.length - 1]?.source_text || '';
        summary = [partProj.loglineEn, lastLine]
          .filter(Boolean)
          .join(' ')
          .trim();
      }
    }
    if (summary) {
      chunks.push(`Part ${part.index}: ${summary}`);
    }
  }
  return chunks.join('\n').slice(0, 1200);
}

export function getPreviousPartStoryContext(
  series: MovieSeriesMeta,
  targetPartIndex: number,
  allProjects: MovieRecapProject[]
): StoryContextMemory {
  const empty: StoryContextMemory = {
    characters: [],
    relationships: [],
    places: [],
    terms: [],
    plot_state: [],
    name_consistency: [],
    unresolved: [],
  };

  const candidates = series.parts
    .filter((p) => p.index < targetPartIndex)
    .sort((a, b) => b.index - a.index);

  for (const part of candidates) {
    const partProj = allProjects.find((p) => p.id === part.projectId);
    if (
      partProj?.storyContext &&
      (partProj.storyContext.characters.length > 0 ||
        partProj.storyContext.name_consistency.length > 0 ||
        partProj.storyContext.plot_state.length > 0)
    ) {
      return partProj.storyContext;
    }
  }
  return empty;
}
