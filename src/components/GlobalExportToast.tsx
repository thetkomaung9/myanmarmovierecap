import React from 'react';
import {
  CheckCircle2,
  Download,
  FileText,
  Film,
  Loader2,
  X,
} from 'lucide-react';
import { MovieRecapProject } from '../data/recapCatalog';

export interface ExportToastState {
  isOpen: boolean;
  isGenerating: boolean;
  progressPercent: number;
  currentStageLabel: string;
  completedFiles: string[];
  project: MovieRecapProject | null;
}

interface GlobalExportToastProps {
  toastState: ExportToastState;
  onDismiss: () => void;
  onDownloadBundleAgain: () => void;
  onDownloadMyanmarSrt: () => void;
  onOpenFinalVideoModal: () => void;
}

export const GlobalExportToast: React.FC<GlobalExportToastProps> = ({
  toastState,
  onDismiss,
  onDownloadBundleAgain,
  onDownloadMyanmarSrt,
  onOpenFinalVideoModal,
}) => {
  if (!toastState.isOpen || !toastState.project) return null;

  const { isGenerating, progressPercent, currentStageLabel, completedFiles, project } =
    toastState;

  return (
    <div
      role="status"
      aria-live="polite"
      className={`fixed bottom-3 sm:bottom-5 left-3 right-3 sm:left-auto sm:right-5 z-50 sm:w-full sm:max-w-md border border-[#2C2F34] border-l-[3px] ${
        progressPercent >= 100 ? 'border-l-[#3FB37F]' : 'border-l-[#E8833A]'
      } bg-[#17181B] rounded-[8px] shadow-[0_12px_32px_rgba(0,0,0,0.55)] overflow-hidden transition-all duration-200`}
    >
      {/* Thin Progress Bar */}
      <div className="h-0.5 w-full bg-[#26292D] overflow-hidden">
        <div
          className={`h-full transition-all duration-200 ${
            progressPercent >= 100 ? 'bg-[#3FB37F]' : 'bg-[#E8833A]'
          }`}
          style={{ width: `${Math.min(100, Math.max(4, progressPercent))}%` }}
        />
      </div>

      <div className="p-3.5 space-y-2.5">
        {/* Header Row */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            {isGenerating ? (
              <Loader2 className="w-4 h-4 text-[#E8833A] animate-spin shrink-0 mt-0.5" strokeWidth={1.75} />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-[#3FB37F] shrink-0 mt-0.5" strokeWidth={1.75} />
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h4 className="text-xs font-semibold text-[#E8E9EB]">
                  {isGenerating
                    ? 'Exporting package...'
                    : 'Export package ready'}
                </h4>
                <span className="text-[11px] font-mono-tabular text-[#6B7079]">
                  {progressPercent}%
                </span>
              </div>
              <p className="text-xs text-[#9A9EA6] font-myanmar truncate max-w-[290px]">
                {project.englishTitle} · {project.myanmarTitle}
              </p>
            </div>
          </div>

          <button
            onClick={onDismiss}
            aria-label="Close export notification"
            className="text-[#6B7079] hover:text-[#E8E9EB] transition-colors cursor-pointer p-0.5"
          >
            <X className="w-4 h-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* File Checklist */}
        <div className="bg-[#0F1012] border border-[#2C2F34] rounded-[6px] px-3 py-2 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] font-mono-tabular">
            <span className="text-[#9A9EA6] truncate">{currentStageLabel}</span>
            <span className="text-[#6B7079] shrink-0 ml-2">
              {project.units.length} units · {project.overlays.outputRatio}
            </span>
          </div>

          {completedFiles.length > 0 && (
            <div className="pt-1 border-t border-[#2C2F34] grid grid-cols-1 gap-1">
              {completedFiles.map((fileName) => (
                <div
                  key={fileName}
                  className="flex items-center justify-between text-[11px] font-mono-tabular text-[#9A9EA6]"
                >
                  <span className="flex items-center gap-1.5 truncate text-[#E8E9EB]">
                    <CheckCircle2 className="w-3 h-3 text-[#3FB37F] shrink-0" strokeWidth={1.75} />
                    <span className="truncate">{fileName}</span>
                  </span>
                  <span className="text-[10px] text-[#3FB37F] shrink-0">Ready</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Actions */}
        {!isGenerating && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <button
                onClick={onDownloadBundleAgain}
                className="studio-btn-secondary px-2.5 py-1 text-[11px] flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3 h-3 text-[#9A9EA6]" strokeWidth={1.75} />
                <span>Save JSON</span>
              </button>
              <button
                onClick={onDownloadMyanmarSrt}
                className="studio-btn-secondary px-2.5 py-1 text-[11px] flex items-center gap-1.5 cursor-pointer"
              >
                <FileText className="w-3 h-3 text-[#9A9EA6]" strokeWidth={1.75} />
                <span>Save SRT</span>
              </button>
            </div>

            <button
              onClick={onOpenFinalVideoModal}
              className="studio-btn-primary px-3 py-1 text-[11px] flex items-center gap-1.5 cursor-pointer"
            >
              <Film className="w-3 h-3" strokeWidth={1.75} />
              <span>Render video</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
