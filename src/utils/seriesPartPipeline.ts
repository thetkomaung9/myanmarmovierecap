import {
  MovieRecapProject,
  MovieSeriesMeta,
  MovieSeriesPart,
} from '../data/recapCatalog';
import {
  buildPreviousPartsSummary,
  getPreviousPartStoryContext,
  snapPartBoundary,
  updateSeriesPartStatus,
} from './movieSeriesHelpers';
import { loadUploadedVideoBlob } from './projectStorage';
import {
  AtomicSyncUnit,
  StoryContextMemory,
  mergeSegmentsForRecapWindowFit,
  mergeShortInitialRecapSegments,
  recalculateSmartSyncUnits,
  selectRecapUnitsForTargetDuration,
} from './smartSyncEngine';
import { fetchWithProgress } from './streamApiCall';
import { synthesizeUnitTtsWithFitCheck } from './ttsAutoFit';

export interface GenerateSeriesPartOptions {
  targetProject: MovieRecapProject;
  allProjects: MovieRecapProject[];
  part: MovieSeriesPart;
  onStatus?: (message: string) => void;
  shouldCancel?: () => boolean;
}

export interface GenerateSeriesPartResult {
  updatedPartProject: MovieRecapProject;
  nextSeries: MovieSeriesMeta;
}

interface RawVideoAnalysisResponse {
  englishTitle?: string;
  myanmarTitle?: string;
  sourceDurationMinutes?: number;
  effectiveTargetMinutes?: number;
  loglineEn?: string;
  loglineMm?: string;
  partSummary?: string;
  geminiFileUri?: string;
  geminiFileMimeType?: string;
  segments?: Array<{ id?: number; start?: number; end?: number; text?: string }>;
}

function buildInitialUnitsFromAnalysis(
  segments: Array<{ id?: number; start?: number; end?: number; text?: string }>,
  edgeRatePercent: number,
  maxVideoSlow: number,
  syncWindow?: { windowStartSec?: number; windowEndSec?: number }
): AtomicSyncUnit[] {
  const rawUnits: AtomicSyncUnit[] = [];
  let cursor = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const cleanText = String(seg.text || '').trim();
    if (!cleanText) continue;

    let start = Number(seg.start);
    let end = Number(seg.end);
    if (!Number.isFinite(start) || start < 0) start = cursor;
    if (!Number.isFinite(end) || end <= start) end = Number((start + 4.2).toFixed(2));
    cursor = end + 0.15;

    rawUnits.push({
      id: rawUnits.length + 1,
      start: Number(start.toFixed(2)),
      end: Number(end.toFixed(2)),
      video_start: Number(start.toFixed(2)),
      video_end: Number(end.toFixed(2)),
      source_text: cleanText,
      translation: '',
      ttsDuration: Number(Math.max(1.8, end - start).toFixed(2)),
      speedFactor: 1.0,
      frameCount30fps: Math.max(30, Math.round((end - start) * 30)),
      syncDriftMs: 0,
      syncAction: 'EXACT_LOCK',
      auditStatus: 'PENDING',
    });
  }

  const windowed = mergeShortInitialRecapSegments(rawUnits, 6.2, 12.5);
  return recalculateSmartSyncUnits(windowed, {
    edgeRatePercent,
    shortPauses: true,
    maxVideoSpeed: 1.1,
    maxVideoSlow,
    recapMode: true,
    ...(syncWindow || {}),
  });
}

function isFileUriExpiredError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  const lower = msg.toLowerCase();
  return (
    lower.includes('403') ||
    lower.includes('404') ||
    lower.includes('permission') ||
    lower.includes('expired') ||
    lower.includes('not found') ||
    lower.includes('invalid_file_uri')
  );
}

export async function generateSeriesPartProject(
  options: GenerateSeriesPartOptions
): Promise<GenerateSeriesPartResult> {
  const { targetProject, allProjects, part, onStatus, shouldCancel } = options;
  const series = targetProject.series;
  if (!series) {
    throw new Error('Project is not part of a movie series.');
  }

  const desiredMinutes = Math.max(
    1,
    Math.min(20, Number(targetProject.targetRecapMinutes) || 5)
  );
  const previousPartsSummary = buildPreviousPartsSummary(
    series,
    part.index,
    allProjects
  );
  const prevStoryContext = getPreviousPartStoryContext(
    series,
    part.index,
    allProjects
  );

  const partRange = {
    startSec: Math.max(0, Math.round(part.startSec)),
    endSec: Math.max(Math.round(part.startSec) + 1, Math.round(part.endSec)),
  };

  let analysisData: RawVideoAnalysisResponse | null = null;

  if (targetProject.sourceYoutubeUrl) {
    onStatus?.(
      `Part ${part.index}/${series.partCount}: Analyzing video window...`
    );
    analysisData = await fetchWithProgress<RawVideoAnalysisResponse>(
      '/api/recap/analyze-youtube',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          youtubeUrl: targetProject.sourceYoutubeUrl,
          mode: 'recap',
          targetMinutes: desiredMinutes,
          partRange,
          partIndex: part.index,
          partCount: series.partCount,
          previousPartsSummary,
        }),
      },
      (msg) => onStatus?.(`Part ${part.index}: ${msg}`)
    );
  } else {
    const knownDurationSec =
      targetProject.sourceDurationMinutes > 0
        ? Math.round(targetProject.sourceDurationMinutes * 60)
        : undefined;

    if (series.geminiFileUri) {
      try {
        onStatus?.(
          `Part ${part.index}/${series.partCount}: Analyzing uploaded movie window...`
        );
        analysisData = await fetchWithProgress<RawVideoAnalysisResponse>(
          '/api/recap/analyze-uploaded-file',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              fileUri: series.geminiFileUri,
              mimeType: series.geminiFileMimeType || 'video/mp4',
              fileName: series.title || targetProject.englishTitle,
              mode: 'recap',
              targetMinutes: desiredMinutes,
              durationSec: knownDurationSec,
              partRange,
              partIndex: part.index,
              partCount: series.partCount,
              previousPartsSummary,
            }),
          },
          (msg) => onStatus?.(`Part ${part.index}: ${msg}`)
        );
      } catch (reuseErr) {
        if (!isFileUriExpiredError(reuseErr)) {
          throw reuseErr;
        }
      }
    }

    if (!analysisData) {
      const localBlob =
        (await loadUploadedVideoBlob(series.seriesId)) ||
        (await loadUploadedVideoBlob(targetProject.id));
      if (!localBlob) {
        throw new Error(
          'Source MP4 file not found in browser storage. Please attach the local MP4 file first.'
        );
      }
      onStatus?.(
        `Part ${part.index}/${series.partCount}: Re-uploading MP4 for window analysis...`
      );
      const uploadHeaders: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
        'x-file-name': encodeURIComponent(`${series.title || 'movie'}.mp4`),
        'x-mime-type': localBlob.type || 'video/mp4',
        'x-mode': 'recap',
        'x-target-minutes': String(desiredMinutes),
        'x-part-range': JSON.stringify(partRange),
        'x-part-index': String(part.index),
        'x-part-count': String(series.partCount),
      };
      if (knownDurationSec) {
        uploadHeaders['x-duration-sec'] = String(knownDurationSec);
      }
      if (previousPartsSummary) {
        uploadHeaders['x-previous-parts-summary'] =
          encodeURIComponent(previousPartsSummary);
      }

      analysisData = await fetchWithProgress<RawVideoAnalysisResponse>(
        '/api/recap/upload-video',
        {
          method: 'POST',
          headers: uploadHeaders,
          body: localBlob,
        },
        (msg) => onStatus?.(`Part ${part.index}: ${msg}`)
      );
    }
  }

  if (shouldCancel?.()) {
    throw new Error('Cancelled');
  }

  const rawSegments = analysisData?.segments || [];
  let workingUnits = buildInitialUnitsFromAnalysis(
    rawSegments,
    targetProject.edgeRatePercent,
    targetProject.maxVideoSlow,
    {
      windowStartSec: partRange.startSec,
      windowEndSec: partRange.endSec,
    }
  );

  if (workingUnits.length === 0) {
    throw new Error(
      `No scenes could be extracted for Part ${part.index}.`
    );
  }

  const resolvedSourceMinutes =
    Number(analysisData?.sourceDurationMinutes) ||
    targetProject.sourceDurationMinutes ||
    15;
  const effectiveTargetMinutes =
    typeof analysisData?.effectiveTargetMinutes === 'number' &&
    Number.isFinite(analysisData.effectiveTargetMinutes)
      ? analysisData.effectiveTargetMinutes
      : desiredMinutes;

  workingUnits = selectRecapUnitsForTargetDuration(
    workingUnits,
    effectiveTargetMinutes,
    resolvedSourceMinutes
  );

  if (shouldCancel?.()) {
    throw new Error('Cancelled');
  }

  onStatus?.(
    `Part ${part.index}/${series.partCount}: Updating Story Context Memory...`
  );
  let finalMemory: StoryContextMemory = prevStoryContext;
  const ctxData = await fetchWithProgress<{ memory?: StoryContextMemory }>(
    '/api/recap/story-context',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        movieTitle: series.title || targetProject.englishTitle,
        units: workingUnits.slice(0, 80),
        existingMemory: prevStoryContext,
      }),
    },
    (msg) => onStatus?.(`Part ${part.index}: ${msg}`)
  );
  if (ctxData.memory) {
    finalMemory = ctxData.memory;
  }

  if (shouldCancel?.()) {
    throw new Error('Cancelled');
  }

  onStatus?.(
    `Part ${part.index}/${series.partCount}: Writing Burmese recap narration...`
  );
  const translatedMap = new Map<number, string>();
  const batchSize = 35;
  for (let i = 0; i < workingUnits.length; i += batchSize) {
    if (shouldCancel?.()) {
      throw new Error('Cancelled');
    }
    const batch = workingUnits.slice(i, i + batchSize);
    const trData = await fetchWithProgress<{
      items?: Array<{ id: number; translation: string }>;
    }>(
      '/api/recap/translate-batch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          current: batch,
          storyContext: finalMemory,
          previousContext: i > 0 ? workingUnits.slice(Math.max(0, i - 3), i) : [],
          nextContext: workingUnits.slice(i + batchSize, i + batchSize + 3),
          mode: 'recap',
          targetMinutes: effectiveTargetMinutes,
          edgeRatePercent: targetProject.edgeRatePercent,
        }),
      },
      (msg) => onStatus?.(`Part ${part.index}: ${msg}`)
    );
    for (const item of trData.items || []) {
      translatedMap.set(Number(item.id), String(item.translation || '').trim());
    }
  }

  let finalUnits: AtomicSyncUnit[] = workingUnits.map((u) => ({
    ...u,
    translation: translatedMap.get(u.id) || u.source_text,
    auditStatus: 'VERIFIED',
  }));

  if (targetProject.autoDubbing !== false) {
    const ttsSubset = finalUnits.slice(0, 16);
    const fitMap = new Map<
      number,
      {
        translation: string;
        audioDataUrl: string;
        rawTtsDuration: number;
        ttsDuration: number;
        ttsRatePercent: number;
        fitStatus: 'OK' | 'LONG';
      }
    >();
    let detectedEngine = targetProject.ttsEngine;

    for (let idx = 0; idx < ttsSubset.length; idx++) {
      if (shouldCancel?.()) {
        throw new Error('Cancelled');
      }
      const unit = ttsSubset[idx];
      onStatus?.(
        `Part ${part.index}/${series.partCount}: Synthesizing Burmese voice (${idx + 1}/${ttsSubset.length})...`
      );
      try {
        const fitRes = await synthesizeUnitTtsWithFitCheck({
          unit,
          voicePersona: targetProject.voicePersona,
          shortPauses: targetProject.overlays.shortPauses,
          edgeRatePercent: targetProject.edgeRatePercent,
          storyContext: finalMemory,
          onStatus: (msg) => onStatus?.(`Part ${part.index}: ${msg}`),
        });
        if (fitRes.engine) detectedEngine = fitRes.engine;
        if (fitRes.audioDataUrl) {
          fitMap.set(unit.id, fitRes);
        }
      } catch {
        // Keep text ready if individual line TTS fails transiently
      }
    }

    finalUnits = finalUnits.map((u) => {
      const fit = fitMap.get(u.id);
      return fit
        ? {
            ...u,
            translation: fit.translation,
            audioDataUrl: fit.audioDataUrl,
            rawTtsDuration: fit.rawTtsDuration,
            ttsDuration: fit.ttsDuration,
            ttsRatePercent: fit.ttsRatePercent,
            fitStatus: fit.fitStatus,
          }
        : u;
    });

    targetProject.ttsEngine = detectedEngine;
  }

  const snappedParts = snapPartBoundary(series.parts, part.index, rawSegments);
  const activeSnappedPart =
    snappedParts.find((p) => p.index === part.index) || part;

  const syncedUnits = mergeSegmentsForRecapWindowFit(finalUnits, {
    edgeRatePercent: targetProject.edgeRatePercent,
    shortPauses: targetProject.overlays.shortPauses,
    maxVideoSpeed: 1.1,
    maxVideoSlow: targetProject.maxVideoSlow,
    windowStartSec: activeSnappedPart.startSec,
    windowEndSec: activeSnappedPart.endSec,
  });

  const totalRecapMinutes = Number(
    Math.max(
      0.1,
      syncedUnits.reduce((acc, u) => acc + u.ttsDuration, 0) / 60
    ).toFixed(2)
  );

  const partSummary =
    analysisData?.partSummary?.trim() ||
    analysisData?.loglineEn?.trim() ||
    syncedUnits[syncedUnits.length - 1]?.source_text ||
    '';

  let nextSeries = updateSeriesPartStatus(
    {
      ...series,
      parts: snappedParts,
    },
    part.index,
    {
      status: 'ready',
      partSummary,
    }
  );
  nextSeries = {
    ...nextSeries,
    ...(analysisData?.geminiFileUri
      ? { geminiFileUri: analysisData.geminiFileUri }
      : {}),
    ...(analysisData?.geminiFileMimeType
      ? { geminiFileMimeType: analysisData.geminiFileMimeType }
      : {}),
  };

  const updatedPartProject: MovieRecapProject = {
    ...targetProject,
    sourceDurationMinutes: resolvedSourceMinutes,
    recapDurationMinutes: totalRecapMinutes,
    targetRecapMinutes: effectiveTargetMinutes,
    loglineEn:
      analysisData?.loglineEn ||
      syncedUnits[0]?.source_text ||
      targetProject.englishTitle,
    loglineMm:
      analysisData?.loglineMm ||
      syncedUnits[0]?.translation ||
      targetProject.myanmarTitle,
    storyContext: finalMemory,
    units: syncedUnits,
    series: nextSeries,
  };

  return { updatedPartProject, nextSeries };
}
