import React, { useMemo, useState } from 'react';
import {
  Search,
  Film,
  Volume2,
  ShieldAlert,
  Plus,
  SlidersHorizontal,
} from 'lucide-react';
import { MovieRecapProject } from '../data/recapCatalog';
import {
  AtomicSyncUnit,
  buildSrtContent,
  findForeignScriptChars,
  formatTimestampMs,
  getProjectSyncWindow,
  mergeSegmentsForRecapWindowFit,
  recalculateSmartSyncUnits,
} from '../utils/smartSyncEngine';
import { synthesizeUnitTtsWithFitCheck } from '../utils/ttsAutoFit';
import {
  extractApiErrorPayload,
  extractRateLimitUrl,
  fetchWithProgress,
} from '../utils/streamApiCall';

interface SyncWorkbenchViewProps {
  project: MovieRecapProject;
  onUpdateProject: (updated: MovieRecapProject) => void;
  onOpenInStudio: (segmentId: number) => void;
}

export const SyncWorkbenchView: React.FC<SyncWorkbenchViewProps> = ({
  project,
  onUpdateProject,
  onOpenInStudio,
}) => {
  const [filterText, setFilterText] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'VERIFIED' | 'FOREIGN'>('ALL');
  const [isAuditing, setIsAuditing] = useState(false);
  const [isTranslatingAll, setIsTranslatingAll] = useState(false);
  const [synthesizingId, setSynthesizingId] = useState<number | null>(null);
  const [bannerMessage, setBannerMessage] = useState<string | null>(null);
  const [bannerRateLimitUrl, setBannerRateLimitUrl] = useState<string | null>(null);

  const filteredUnits = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return project.units.filter((u) => {
      const foreignChars = findForeignScriptChars(u.translation);
      if (statusFilter === 'FOREIGN' && foreignChars.length === 0) return false;
      if (statusFilter === 'VERIFIED' && u.auditStatus !== 'VERIFIED') return false;
      if (!q) return true;
      return (
        u.source_text.toLowerCase().includes(q) ||
        u.translation.toLowerCase().includes(q) ||
        String(u.id).includes(q)
      );
    });
  }, [project.units, filterText, statusFilter]);

  const handleUpdateUnitTranslation = (id: number, newTranslation: string) => {
    const updated = project.units.map((u) =>
      u.id === id ? { ...u, translation: newTranslation } : u
    );
    const recomputed = recalculateSmartSyncUnits(updated, {
      edgeRatePercent: project.edgeRatePercent,
      shortPauses: project.overlays.shortPauses,
      maxVideoSpeed: project.maxVideoSpeed,
      maxVideoSlow: project.maxVideoSlow,
      recapMode: project.jobMode !== 'translate',
      ...getProjectSyncWindow(project),
    });
    onUpdateProject({ ...project, units: recomputed });
  };

  // Inject & Sanitize Foreign Script Demo (demonstrates recap_planner.py _foreign_letters guard)
  const handleCleanAllForeignCharacters = () => {
    let cleanedCount = 0;
    const cleanedUnits = project.units.map((u) => {
      const foreign = findForeignScriptChars(u.translation);
      if (foreign.length === 0) return u;
      cleanedCount++;
      let nextTr = u.translation;
      for (const ch of foreign) {
        nextTr = nextTr.split(ch).join('');
      }
      return {
        ...u,
        translation: nextTr.replace(/\s+/g, ' ').trim(),
        auditStatus: 'FOREIGN_SCRIPT_CLEANED' as const,
        auditNote: `Removed foreign script chars: ${foreign.join(' ')}`,
      };
    });

    if (cleanedCount > 0) {
      onUpdateProject({
        ...project,
        units: recalculateSmartSyncUnits(cleanedUnits, {
          edgeRatePercent: project.edgeRatePercent,
          shortPauses: project.overlays.shortPauses,
          maxVideoSpeed: project.maxVideoSpeed,
          maxVideoSlow: project.maxVideoSlow,
          recapMode: project.jobMode !== 'translate',
          ...getProjectSyncWindow(project),
        }),
      });
      setBannerMessage(
        `Foreign-Script Sanitizer cleaned ${cleanedCount} line(s) of stray non-Myanmar/non-Latin characters.`
      );
    } else {
      setBannerMessage(
        'All Burmese narration lines passed the Unicode Myanmar (U+1000..U+109F) script integrity check.'
      );
    }
  };

  // Run Gemini Per-ID Alignment Audit
  const handleRunGeminiAudit = async () => {
    if (isAuditing) return;
    setIsAuditing(true);
    setBannerMessage(null);
    setBannerRateLimitUrl(null);
    try {
      const data = await fetchWithProgress<{
        auditedItems?: Array<{ id: number; translation: string; status: string; auditNote: string }>;
      }>(
        '/api/recap/audit-batch',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: project.units,
            storyContext: project.storyContext,
          }),
        },
        (msg) => setBannerMessage(msg)
      );

      const auditMap = new Map<
        number,
        { translation: string; status: string; auditNote: string }
      >();
      for (const item of data.auditedItems || []) {
        auditMap.set(Number(item.id), item);
      }

      const nextUnits: AtomicSyncUnit[] = project.units.map((u) => {
        const audited = auditMap.get(u.id);
        if (!audited) return u;
        return {
          ...u,
          translation: audited.translation || u.translation,
          auditStatus:
            audited.status === 'REPAIRED' ? 'REPAIRED' : 'VERIFIED',
          auditNote: audited.auditNote,
        };
      });

      onUpdateProject({
        ...project,
        units: recalculateSmartSyncUnits(nextUnits, {
          edgeRatePercent: project.edgeRatePercent,
          shortPauses: project.overlays.shortPauses,
          maxVideoSpeed: project.maxVideoSpeed,
          maxVideoSlow: project.maxVideoSlow,
          recapMode: project.jobMode !== 'translate',
          ...getProjectSyncWindow(project),
        }),
      });
      setBannerMessage(
        `Gemini Alignment Audit completed across ${project.units.length} atomic sync units.`
      );
    } catch (err: unknown) {
      const payload = extractApiErrorPayload(err);
      const msg = err instanceof Error ? err.message : 'Failed to run alignment audit';
      setBannerMessage(typeof payload?.error === 'string' ? payload.error : msg);
      setBannerRateLimitUrl(extractRateLimitUrl(payload, msg) || null);
    } finally {
      setIsAuditing(false);
    }
  };

  // Re-translate all units with Context-Aware Burmese Narrator Translator
  const handleRetranslateBatch = async () => {
    if (isTranslatingAll) return;
    setIsTranslatingAll(true);
    setBannerMessage(null);
    setBannerRateLimitUrl(null);
    try {
      const data = await fetchWithProgress<{
        items?: Array<{ id: number; translation: string }>;
      }>(
        '/api/recap/translate-batch',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            current: project.units,
            storyContext: project.storyContext,
            previousContext: [],
            nextContext: [],
            mode: project.jobMode || 'recap',
            targetMinutes: project.targetRecapMinutes,
            edgeRatePercent: project.edgeRatePercent,
          }),
        },
        (msg) => setBannerMessage(msg)
      );

      const trMap = new Map<number, string>();
      for (const item of data.items || []) {
        trMap.set(Number(item.id), item.translation);
      }

      const nextUnits: AtomicSyncUnit[] = project.units.map((u) => ({
        ...u,
        translation: trMap.get(u.id) || u.translation,
        auditStatus: 'VERIFIED',
      }));

      const isRecap = project.jobMode !== 'translate';
      const syncWin = getProjectSyncWindow(project);
      onUpdateProject({
        ...project,
        units: isRecap
          ? mergeSegmentsForRecapWindowFit(nextUnits, {
              edgeRatePercent: project.edgeRatePercent,
              shortPauses: project.overlays.shortPauses,
              maxVideoSpeed: project.maxVideoSpeed,
              maxVideoSlow: project.maxVideoSlow,
              ...syncWin,
            })
          : recalculateSmartSyncUnits(nextUnits, {
              edgeRatePercent: project.edgeRatePercent,
              shortPauses: project.overlays.shortPauses,
              maxVideoSpeed: project.maxVideoSpeed,
              maxVideoSlow: project.maxVideoSlow,
              ...syncWin,
            }),
      });
      setBannerMessage(
        `Translated ${project.units.length} atomic units within Burmese clip duration budgets.`
      );
    } catch (err: unknown) {
      const payload = extractApiErrorPayload(err);
      const msg = err instanceof Error ? err.message : 'Batch translation failed';
      setBannerMessage(typeof payload?.error === 'string' ? payload.error : msg);
      setBannerRateLimitUrl(extractRateLimitUrl(payload, msg) || null);
    } finally {
      setIsTranslatingAll(false);
    }
  };

  const handleSynthesizeRow = async (unit: AtomicSyncUnit) => {
    if (synthesizingId !== null) return;
    setSynthesizingId(unit.id);
    try {
      const fitRes = await synthesizeUnitTtsWithFitCheck({
        unit,
        voicePersona: project.voicePersona,
        shortPauses: project.overlays.shortPauses,
        edgeRatePercent: project.edgeRatePercent,
        storyContext: project.storyContext,
        onStatus: (msg) => setBannerMessage(msg),
      });
      if (fitRes.audioDataUrl) {
        const updated = project.units.map((u) =>
          u.id === unit.id
            ? {
                ...u,
                translation: fitRes.translation,
                audioDataUrl: fitRes.audioDataUrl,
                rawTtsDuration: fitRes.rawTtsDuration,
                ttsDuration: fitRes.ttsDuration,
                ttsRatePercent: fitRes.ttsRatePercent,
                fitStatus: fitRes.fitStatus,
              }
            : u
        );
        onUpdateProject({
          ...project,
          ttsEngine: fitRes.engine || project.ttsEngine || 'edge',
          units: recalculateSmartSyncUnits(updated, {
            edgeRatePercent: project.edgeRatePercent,
            shortPauses: project.overlays.shortPauses,
            maxVideoSpeed: project.maxVideoSpeed,
            maxVideoSlow: project.maxVideoSlow,
            recapMode: project.jobMode !== 'translate',
            ...getProjectSyncWindow(project),
          }),
        });
        setBannerMessage(
          `ID ${String(unit.id).padStart(5, '0')}: Fit ${fitRes.fitStatus} · Audio ${fitRes.ttsDuration}s${
            fitRes.ttsRatePercent > 0 ? ` (+${fitRes.ttsRatePercent}% TTS rate)` : ''
          }`
        );
        const audio = new Audio(fitRes.audioDataUrl);
        audio.playbackRate = 1 + (fitRes.ttsRatePercent || 0) / 100;
        audio.play().catch(() => {});
      }
    } catch (err: unknown) {
      setBannerMessage(
        err instanceof Error ? err.message : 'TTS synthesis failed'
      );
    } finally {
      setSynthesizingId(null);
    }
  };

  const handleAddSegmentRow = () => {
    const last = project.units[project.units.length - 1];
    const nextStart = last ? Number((last.end + 0.3).toFixed(2)) : 0;
    const nextEnd = Number((nextStart + 4.2).toFixed(2));
    const newUnit: AtomicSyncUnit = {
      id: (last?.id || 0) + 1,
      start: nextStart,
      end: nextEnd,
      video_start: nextStart,
      video_end: nextEnd,
      source_text: 'New English narrator segment ready for Burmese translation.',
      translation: 'မြန်မာနောက်ခံစကားပြော ဘာသာပြန်ရန် အပိုင်းသစ်။',
      ttsDuration: 4.2,
      speedFactor: 1.0,
      frameCount30fps: 126,
      syncDriftMs: 0,
      syncAction: 'EXACT_LOCK',
      auditStatus: 'VERIFIED',
    };
    const nextUnits = recalculateSmartSyncUnits([...project.units, newUnit], {
      edgeRatePercent: project.edgeRatePercent,
      shortPauses: project.overlays.shortPauses,
      maxVideoSpeed: project.maxVideoSpeed,
      maxVideoSlow: project.maxVideoSlow,
      recapMode: project.jobMode !== 'translate',
      ...getProjectSyncWindow(project),
    });
    onUpdateProject({ ...project, units: nextUnits });
  };

  return (
    <div className="max-w-[1440px] mx-auto px-3 sm:px-6 py-6 sm:py-8 space-y-6">
      {/* Header & Batch Actions */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-[#2C2F34] pb-5">
        <div>
          <div className="text-xs text-[#9A9EA6] font-mono-tabular">
            Sync table · {project.englishTitle}
          </div>
          <h1 className="text-xl font-semibold text-[#E8E9EB] font-myanmar mt-0.5">
            {project.myanmarTitle} · Sync workbench
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={handleRetranslateBatch}
            disabled={isTranslatingAll}
            className="studio-btn-primary px-3.5 py-2 text-xs flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span>
              {isTranslatingAll
                ? 'Translating batch...'
                : 'Re-translate all lines'}
            </span>
          </button>

          <button
            onClick={handleRunGeminiAudit}
            disabled={isAuditing}
            className="studio-btn-secondary px-3.5 py-2 text-xs flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            title="Run Gemini per-ID alignment audit across all units"
          >
            <Film className="w-3.5 h-3.5 text-[#E8833A]" strokeWidth={1.75} />
            <span>
              {isAuditing ? 'Auditing alignment...' : 'Audit alignment'}
            </span>
          </button>

          <button
            onClick={handleCleanAllForeignCharacters}
            className="studio-btn-secondary px-3.5 py-2 text-xs flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            title="Scan and remove stray non-Myanmar/non-Latin characters"
          >
            <ShieldAlert className="w-3.5 h-3.5 text-[#D9A23A]" strokeWidth={1.75} />
            <span>Clean stray script</span>
          </button>

          <button
            onClick={handleAddSegmentRow}
            className="studio-btn-secondary px-3.5 py-2 text-xs flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span>Add line</span>
          </button>
        </div>
      </div>

      {bannerMessage && (
        <div className="studio-panel border-l-[3px] border-l-[#E8833A] px-4 py-3 text-xs text-[#E8E9EB] flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-1">
            <div>{bannerMessage}</div>
            {bannerRateLimitUrl && (
              <a
                href={bannerRateLimitUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-block font-medium text-[#E8833A] hover:text-[#F0954F] underline"
              >
                Check free tier quota limits
              </a>
            )}
          </div>
          <button
            onClick={() => {
              setBannerMessage(null);
              setBannerRateLimitUrl(null);
            }}
            className="studio-btn-ghost px-2.5 py-1 text-xs cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Search & Filter Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 sm:gap-4">
        <div className="relative flex-1 min-w-[200px] max-w-md">
          <Search className="w-4 h-4 text-[#6B7079] absolute left-3 top-1/2 -translate-y-1/2" strokeWidth={1.75} />
          <input
            type="text"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="Filter by ID, English source, or မြန်မာစာ..."
            className="studio-input w-full pl-9 pr-4 py-2 text-xs font-myanmar"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1 p-1 bg-[#17181B] border border-[#2C2F34] rounded-md max-w-full overflow-x-auto">
          {(
            [
              { id: 'ALL', label: `All (${project.units.length})` },
              { id: 'VERIFIED', label: 'Verified' },
              { id: 'FOREIGN', label: 'Script alerts' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              onClick={() => setStatusFilter(tab.id)}
              className={`px-3 py-1 text-xs font-medium rounded transition-colors cursor-pointer ${
                statusFilter === tab.id
                  ? 'bg-[#E8833A] text-[#120E0B]'
                  : 'text-[#9A9EA6] hover:text-[#E8E9EB]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* High-Density Tabular Workbench */}
      <div className="studio-panel overflow-hidden">
        {filteredUnits.length === 0 ? (
          <div className="px-6 py-12 flex flex-col items-center justify-center text-center gap-2.5">
            <Search className="w-5 h-5 text-[#6B7079]" strokeWidth={1.75} />
            <p className="text-xs text-[#9A9EA6]">
              No timeline lines match your current search or filter.
            </p>
            {(filterText || statusFilter !== 'ALL') && (
              <button
                type="button"
                onClick={() => {
                  setFilterText('');
                  setStatusFilter('ALL');
                }}
                className="studio-btn-secondary px-3 py-1.5 text-xs cursor-pointer"
              >
                Reset filter
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#2C2F34] bg-[#1F2125] text-[11px] font-mono-tabular text-[#9A9EA6]">
                  <th className="py-2.5 px-4 w-20 font-medium">ID</th>
                  <th className="py-2.5 px-4 w-44 font-medium">Time window</th>
                  <th className="py-2.5 px-4 w-[32%] font-medium">English source</th>
                  <th className="py-2.5 px-4 w-[36%] font-medium">
                    Burmese narration
                  </th>
                  <th className="py-2.5 px-4 text-right w-32 font-medium">Timing</th>
                  <th className="py-2.5 px-4 text-right w-24 font-medium">Voice</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2C2F34] text-xs">
                {filteredUnits.map((unit) => {
                  const foreignChars = findForeignScriptChars(unit.translation);
                  const windowDur = (unit.video_end - unit.video_start).toFixed(2);
                  return (
                    <tr
                      key={unit.id}
                      className="hover:bg-[#1F2125]/60 transition-colors align-top"
                    >
                      <td className="py-3 px-4 font-mono-tabular">
                        <button
                          onClick={() => onOpenInStudio(unit.id)}
                          className="text-[#E8E9EB] font-semibold hover:text-[#E8833A] cursor-pointer"
                          title="Open this line in Studio Canvas"
                        >
                          {String(unit.id).padStart(5, '0')}
                        </button>
                        <div className="text-[11px] text-[#6B7079] mt-1">
                          {unit.auditStatus === 'REPAIRED' ? (
                            <span className="text-[#D9A23A]">Repaired</span>
                          ) : (
                            <span className="text-[#3FB37F]">Verified</span>
                          )}
                        </div>
                      </td>

                      <td className="py-3 px-4 font-mono-tabular text-[#9A9EA6]">
                        <div>{formatTimestampMs(unit.video_start)}</div>
                        <div className="text-[#6B7079]">
                          → {formatTimestampMs(unit.video_end)}
                        </div>
                        <div className="text-[11px] text-[#E8833A] mt-1">
                          Clip {windowDur}s · Voice {unit.ttsDuration}s
                        </div>
                      </td>

                      <td className="py-3 px-4 text-[#9A9EA6] leading-relaxed">
                        {unit.source_text}
                      </td>

                      <td className="py-3 px-4 space-y-1.5">
                        <textarea
                          rows={2}
                          value={unit.translation}
                          onChange={(e) =>
                            handleUpdateUnitTranslation(unit.id, e.target.value)
                          }
                          className="studio-input w-full px-3 py-2 text-xs sm:text-[13px] font-myanmar"
                        />
                        {foreignChars.length > 0 && (
                          <div className="text-[11px] text-[#E5534B] flex items-center gap-1">
                            <ShieldAlert className="w-3.5 h-3.5" strokeWidth={1.75} />
                            <span>
                              Non-Myanmar script: {foreignChars.join(' ')}
                            </span>
                          </div>
                        )}
                        {unit.auditNote && (
                          <div className="text-[11px] text-[#6B7079]">
                            {unit.auditNote}
                          </div>
                        )}
                      </td>

                      <td className="py-3 px-4 text-right font-mono-tabular">
                        {(() => {
                          const winNum = Math.max(0.5, unit.video_end - unit.video_start);
                          const isFitOk =
                            unit.fitStatus
                              ? unit.fitStatus === 'OK'
                              : unit.ttsDuration <= winNum * 1.1;
                          return (
                            <div className="flex flex-col items-end gap-1">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                                    isFitOk
                                      ? 'bg-[#1F2125] text-[#3FB37F] border-[#3FB37F]/40'
                                      : 'bg-[#1F2125] text-[#E5534B] border-[#E5534B]/40'
                                  }`}
                                >
                                  {isFitOk ? 'OK' : 'Long'}
                                </span>
                                <span className="text-[#E8E9EB] font-semibold">
                                  {unit.speedFactor.toFixed(2)}x
                                </span>
                              </div>
                              {unit.ttsRatePercent && unit.ttsRatePercent > 0 ? (
                                <span className="text-[10px] text-[#D9A23A]">
                                  +{unit.ttsRatePercent}% voice speed
                                </span>
                              ) : null}
                              <div
                                className="text-[11px] text-[#9A9EA6]"
                                title={`Sync mode: ${unit.syncAction}`}
                              >
                                {unit.frameCount30fps}f
                              </div>
                            </div>
                          );
                        })()}
                      </td>

                      <td className="py-3 px-4 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            onClick={() => handleSynthesizeRow(unit)}
                            disabled={synthesizingId === unit.id}
                            className="px-2.5 py-1.5 bg-[#1F2125] hover:bg-[#E8833A] text-[#E8E9EB] hover:text-[#120E0B] rounded-md border border-[#2C2F34] transition-colors cursor-pointer disabled:opacity-40"
                            title="Generate & play Burmese voice"
                          >
                            <Volume2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
