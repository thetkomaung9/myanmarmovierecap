import React, { useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  Clock,
  Download,
  FileCode2,
  FileText,
  Film,
  HardDrive,
  Play,
  Trash2,
  Video,
} from 'lucide-react';
import { MovieRecapProject } from '../data/recapCatalog';
import {
  ExportFormatType,
  ExportHistoryEntry,
  clearExportHistoryForProject,
  formatBytesReadable,
  formatExportTimestamp,
} from '../utils/exportHistoryStore';
import {
  RENDERS_UPDATED_EVENT,
  SavedRenderRecord,
  deleteRender,
  getRender,
  listRenders,
} from '../utils/renderStore';
import { formatShortTime } from '../utils/smartSyncEngine';
import { ExportResultPanel } from './ExportResultPanel';

interface ExportAnalyticsPanelProps {
  project: MovieRecapProject;
  history: ExportHistoryEntry[];
  onSwitchToExportTab: () => void;
}

const FORMAT_LABELS: Record<ExportFormatType, string> = {
  VIDEO_MP4: 'Final Recap Video (.mp4)',
  VIDEO_WEBM: 'Final Sync Video (.webm)',
  VEO_MP4: 'Veo 3 Scene (.mp4)',
  PACKAGE_JSON: 'Smart Sync Bundle (.json)',
  SUBTITLE_SRT: 'Myanmar Subtitles (.srt)',
};

const FORMAT_BAR_COLORS: Record<ExportFormatType, string> = {
  VIDEO_MP4: 'bg-[#E8833A]',
  VIDEO_WEBM: 'bg-[#E8833A]',
  VEO_MP4: 'bg-[#E8833A]',
  PACKAGE_JSON: 'bg-[#3FB37F]',
  SUBTITLE_SRT: 'bg-[#D9A23A]',
};

const FORMAT_TEXT_COLORS: Record<ExportFormatType, string> = {
  VIDEO_MP4: 'text-[#E8833A]',
  VIDEO_WEBM: 'text-[#E8833A]',
  VEO_MP4: 'text-[#E8833A]',
  PACKAGE_JSON: 'text-[#3FB37F]',
  SUBTITLE_SRT: 'text-[#D9A23A]',
};

const RenderThumbnail: React.FC<{ blob?: Blob }> = ({ blob }) => {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) {
      setUrl(null);
      return;
    }
    const obj = URL.createObjectURL(blob);
    setUrl(obj);
    return () => URL.revokeObjectURL(obj);
  }, [blob]);

  if (!url) {
    return (
      <div className="w-16 aspect-video rounded-[4px] bg-[#0F1012] border border-[#2C2F34] flex items-center justify-center shrink-0">
        <Film className="w-3.5 h-3.5 text-[#6B7079]" strokeWidth={1.75} />
      </div>
    );
  }
  return (
    <div className="w-16 aspect-video rounded-[4px] bg-black border border-[#2C2F34] overflow-hidden shrink-0">
      <video
        src={url}
        muted
        playsInline
        preload="metadata"
        className="w-full h-full object-cover pointer-events-none"
      />
    </div>
  );
};

export const ExportAnalyticsPanel: React.FC<ExportAnalyticsPanelProps> = ({
  project,
  history,
  onSwitchToExportTab,
}) => {
  const [savedRenders, setSavedRenders] = useState<SavedRenderRecord[]>([]);
  const [replayingRender, setReplayingRender] =
    useState<SavedRenderRecord | null>(null);

  useEffect(() => {
    let cancelled = false;
    const loadSaved = async () => {
      const list = await listRenders(project.id);
      if (!cancelled) {
        setSavedRenders(list);
        setReplayingRender((prev) =>
          prev && list.some((item) => item.id === prev.id) ? prev : null
        );
      }
    };
    void loadSaved();

    const onUpdated = () => {
      void loadSaved();
    };
    window.addEventListener(RENDERS_UPDATED_EVENT, onUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener(RENDERS_UPDATED_EVENT, onUpdated);
    };
  }, [project.id]);

  const handleReplaySavedRender = async (id: string) => {
    const rec = await getRender(id);
    if (!rec) return;
    setReplayingRender(rec);
  };

  const handleDownloadSavedRender = async (id: string) => {
    const rec = await getRender(id);
    if (!rec) return;
    const url = URL.createObjectURL(rec.blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = rec.fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  const handleDeleteSavedRender = async (id: string) => {
    await deleteRender(id);
    if (replayingRender?.id === id) {
      setReplayingRender(null);
    }
    setSavedRenders((prev) => prev.filter((item) => item.id !== id));
  };

  const stats = useMemo(() => {
    const totalCount = history.length;
    const totalBytes = history.reduce((acc, item) => acc + item.fileSizeBytes, 0);
    const avgBytes = totalCount > 0 ? Math.round(totalBytes / totalCount) : 0;
    const maxBytes =
      history.reduce((max, item) => Math.max(max, item.fileSizeBytes), 0) || 1;
    const latestEntry = history[0] || null;

    return {
      totalCount,
      totalBytes,
      avgBytes,
      maxBytes,
      latestEntry,
    };
  }, [history]);

  const handleDownloadCsvReport = () => {
    const header = [
      'Export ID',
      'Timestamp (ISO)',
      'Project ID',
      'File Name',
      'Format',
      'Output Ratio',
      'Units',
      'File Size (Bytes)',
      'File Size (Readable)',
    ].join(',');

    const rows = history.map((entry) =>
      [
        entry.id,
        entry.timestampIso,
        entry.projectId,
        `"${entry.fileName.replace(/"/g, '""')}"`,
        entry.format,
        entry.outputRatio,
        entry.unitCount,
        entry.fileSizeBytes,
        formatBytesReadable(entry.fileSizeBytes),
      ].join(',')
    );

    const csvContent = [header, ...rows].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project.id}_export_analytics.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const renderFormatIcon = (format: ExportFormatType) => {
    if (format === 'VIDEO_MP4' || format === 'VIDEO_WEBM')
      return <Film className="w-3.5 h-3.5 text-[#E8833A] shrink-0" />;
    if (format === 'VEO_MP4')
      return <Video className="w-3.5 h-3.5 text-[#E8833A] shrink-0" />;
    if (format === 'PACKAGE_JSON')
      return <FileCode2 className="w-3.5 h-3.5 text-[#3FB37F] shrink-0" />;
    return <FileText className="w-3.5 h-3.5 text-[#D9A23A] shrink-0" />;
  };

  return (
    <div className="space-y-4 text-[13px]">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5 min-w-0">
          <div className="flex items-baseline gap-2">
            <h2 className="text-[16px] font-semibold text-[#E8E9EB]">
              Exports &amp; history
            </h2>
            <span className="text-xs text-[#6B7079] truncate font-myanmar">
              {project.englishTitle}
            </span>
          </div>
          <p className="text-xs text-[#9A9EA6]">
            Saved MP4 renders, clips, subtitle files, and export log.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {history.length > 0 && (
            <>
              <button
                type="button"
                onClick={handleDownloadCsvReport}
                className="studio-btn-secondary px-2.5 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-[#9A9EA6]" strokeWidth={1.75} />
                <span>Export CSV</span>
              </button>
              <button
                type="button"
                onClick={() => clearExportHistoryForProject(project.id)}
                className="studio-btn-secondary px-2.5 py-1.5 text-xs text-[#9A9EA6] hover:text-[#E5534B] flex items-center gap-1.5 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                <span>Clear log</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* 4 Compact Metric Cells */}
      <div className="studio-panel grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-[#2C2F34]">
        <div className="p-3 space-y-0.5">
          <div className="flex items-center justify-between text-[11px] text-[#9A9EA6]">
            <span>Exports</span>
            <BarChart3 className="w-3.5 h-3.5 text-[#6B7079]" strokeWidth={1.75} />
          </div>
          <div className="text-base font-semibold font-mono-tabular text-[#E8E9EB]">
            {stats.totalCount}
          </div>
        </div>

        <div className="p-3 space-y-0.5">
          <div className="flex items-center justify-between text-[11px] text-[#9A9EA6]">
            <span>Total size</span>
            <HardDrive className="w-3.5 h-3.5 text-[#6B7079]" strokeWidth={1.75} />
          </div>
          <div className="text-base font-semibold font-mono-tabular text-[#E8E9EB]">
            {formatBytesReadable(stats.totalBytes)}
          </div>
        </div>

        <div className="p-3 space-y-0.5">
          <div className="flex items-center justify-between text-[11px] text-[#9A9EA6]">
            <span>Latest size</span>
            <Film className="w-3.5 h-3.5 text-[#6B7079]" strokeWidth={1.75} />
          </div>
          <div className="text-base font-semibold font-mono-tabular text-[#E8E9EB]">
            {stats.latestEntry
              ? formatBytesReadable(stats.latestEntry.fileSizeBytes)
              : '—'}
          </div>
        </div>

        <div className="p-3 space-y-0.5">
          <div className="flex items-center justify-between text-[11px] text-[#9A9EA6]">
            <span>Latest export</span>
            <Clock className="w-3.5 h-3.5 text-[#6B7079]" strokeWidth={1.75} />
          </div>
          <div className="text-xs font-medium font-mono-tabular text-[#E8E9EB] pt-1 truncate">
            {stats.latestEntry
              ? formatExportTimestamp(stats.latestEntry.timestampIso)
              : '—'}
          </div>
        </div>
      </div>

      {/* Inline Replay Player */}
      {replayingRender && (
        <ExportResultPanel
          blob={replayingRender.blob}
          fileName={replayingRender.fileName}
          mimeType={replayingRender.mimeType}
          durationSec={replayingRender.duration}
          width={replayingRender.width}
          height={replayingRender.height}
          srtText={replayingRender.srtText}
          srtFileName={replayingRender.srtFileName}
          title={`Replay · ${replayingRender.fileName}`}
          onDismiss={() => setReplayingRender(null)}
        />
      )}

      {/* Saved Renders Table */}
      <div className="studio-panel overflow-hidden">
        <div className="px-4 py-2.5 border-b border-[#2C2F34] bg-[#1F2125] flex items-center justify-between text-xs">
          <span className="font-semibold text-[#E8E9EB]">
            Saved renders
          </span>
          <span className="text-[11px] font-mono-tabular text-[#6B7079]">
            {savedRenders.length} item{savedRenders.length === 1 ? '' : 's'}
          </span>
        </div>

        {savedRenders.length === 0 ? (
          <div className="p-6 text-center space-y-2.5">
            <Film className="w-5 h-5 text-[#6B7079] mx-auto" strokeWidth={1.75} />
            <p className="text-xs text-[#9A9EA6]">
              No saved video renders for this project yet.
            </p>
            <button
              type="button"
              onClick={onSwitchToExportTab}
              className="studio-btn-primary px-3 py-1.5 text-xs cursor-pointer"
            >
              Open render queue
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#2C2F34] text-[11px] text-[#6B7079] bg-[#0F1012]">
                  <th className="py-2 px-3.5 font-medium">Preview</th>
                  <th className="py-2 px-3 font-medium">Name</th>
                  <th className="py-2 px-3 font-medium">Duration</th>
                  <th className="py-2 px-3 font-medium">Size</th>
                  <th className="py-2 px-3 font-medium">Date</th>
                  <th className="py-2 px-3.5 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2C2F34]">
                {savedRenders.map((item) => {
                  const isReplaying = replayingRender?.id === item.id;
                  return (
                    <tr
                      key={item.id}
                      className="hover:bg-[#26292D] transition-colors"
                    >
                      <td className="py-2.5 px-3.5 w-20">
                        <RenderThumbnail blob={item.blob} />
                      </td>
                      <td className="py-2.5 px-3 max-w-[240px]">
                        <div className="text-xs font-medium text-[#E8E9EB] truncate font-mono-tabular">
                          {item.fileName}
                        </div>
                        {item.width && item.height ? (
                          <div className="text-[11px] text-[#6B7079] font-mono-tabular">
                            {item.width}×{item.height}
                          </div>
                        ) : null}
                      </td>
                      <td className="py-2.5 px-3 font-mono-tabular text-[#9A9EA6] whitespace-nowrap">
                        {item.duration > 0 ? formatShortTime(item.duration) : '—'}
                      </td>
                      <td className="py-2.5 px-3 font-mono-tabular text-[#9A9EA6] whitespace-nowrap">
                        {formatBytesReadable(item.size)}
                      </td>
                      <td className="py-2.5 px-3 font-mono-tabular text-[#6B7079] whitespace-nowrap">
                        {formatExportTimestamp(item.createdAt)}
                      </td>
                      <td className="py-2.5 px-3.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              isReplaying
                                ? setReplayingRender(null)
                                : void handleReplaySavedRender(item.id)
                            }
                            className={`px-2 py-1 rounded-[6px] border text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                              isReplaying
                                ? 'bg-[#E8833A] border-[#E8833A] text-[#120E0B]'
                                : 'bg-[#1F2125] hover:bg-[#2C2F34] border-[#2C2F34] text-[#E8E9EB]'
                            }`}
                          >
                            <Play className="w-3 h-3" />
                            <span>{isReplaying ? 'Playing' : 'Play'}</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => void handleDownloadSavedRender(item.id)}
                            className="studio-btn-secondary px-2 py-1 text-[11px] inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Download className="w-3 h-3 text-[#E8833A]" />
                            <span>Download</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => void handleDeleteSavedRender(item.id)}
                            aria-label={`Delete ${item.fileName}`}
                            className="studio-btn-secondary px-2 py-1 text-[11px] text-[#9A9EA6] hover:text-[#E5534B] inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Delete</span>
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

      {/* Export History Table */}
      {history.length === 0 ? (
        <div className="studio-panel p-6 text-center space-y-2.5">
          <Clock className="w-5 h-5 text-[#6B7079] mx-auto" strokeWidth={1.75} />
          <p className="text-xs text-[#9A9EA6]">
            No exports recorded for {project.englishTitle} yet.
          </p>
          <button
            type="button"
            onClick={onSwitchToExportTab}
            className="studio-btn-primary px-3.5 py-1.5 text-xs cursor-pointer"
          >
            Go to render queue
          </button>
        </div>
      ) : (
        <div className="studio-panel overflow-hidden">
          <div className="px-4 py-2.5 border-b border-[#2C2F34] bg-[#1F2125] flex items-center justify-between text-xs">
            <span className="font-semibold text-[#E8E9EB]">
              Export history
            </span>
            <span className="text-[11px] font-mono-tabular text-[#6B7079]">
              {history.length} record{history.length === 1 ? '' : 's'}
            </span>
          </div>

          <div className="overflow-x-auto max-h-64">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#2C2F34] text-[11px] text-[#6B7079] bg-[#0F1012]">
                  <th className="py-2 px-3.5 font-medium">Date</th>
                  <th className="py-2 px-3 font-medium">File name</th>
                  <th className="py-2 px-3 font-medium">Format</th>
                  <th className="py-2 px-3 font-medium">Ratio</th>
                  <th className="py-2 px-3.5 font-medium text-right">Size</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2C2F34] font-mono-tabular">
                {history.map((entry) => (
                  <tr
                    key={entry.id}
                    className="hover:bg-[#26292D] transition-colors"
                  >
                    <td className="py-2 px-3.5 text-[#9A9EA6] whitespace-nowrap">
                      {formatExportTimestamp(entry.timestampIso)}
                    </td>
                    <td className="py-2 px-3 text-[#E8E9EB] max-w-[230px] truncate">
                      <span className="inline-flex items-center gap-1.5">
                        {renderFormatIcon(entry.format)}
                        <span className="truncate">{entry.fileName}</span>
                      </span>
                    </td>
                    <td
                      className={`py-2 px-3 whitespace-nowrap ${
                        FORMAT_TEXT_COLORS[entry.format]
                      }`}
                    >
                      {FORMAT_LABELS[entry.format]}
                    </td>
                    <td className="py-2 px-3 text-[#9A9EA6] whitespace-nowrap">
                      {entry.outputRatio}
                    </td>
                    <td className="py-2 px-3.5 text-right text-[#E8E9EB] whitespace-nowrap">
                      {formatBytesReadable(entry.fileSizeBytes)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
