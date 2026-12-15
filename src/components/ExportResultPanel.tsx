import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Download,
  FileText,
  Film,
  X,
} from 'lucide-react';
import { formatBytesReadable } from '../utils/exportHistoryStore';
import { formatShortTime } from '../utils/smartSyncEngine';

export interface ExportResultPanelProps {
  blob?: Blob | null;
  objectUrl?: string | null;
  fileName: string;
  mimeType?: string;
  durationSec?: number;
  width?: number;
  height?: number;
  srtText?: string;
  srtFileName?: string;
  title?: string;
  extraActions?: React.ReactNode;
  onDismiss?: () => void;
}

export const ExportResultPanel: React.FC<ExportResultPanelProps> = ({
  blob,
  objectUrl,
  fileName,
  mimeType,
  durationSec,
  width,
  height,
  srtText,
  srtFileName,
  title,
  extraActions,
  onDismiss,
}) => {
  const [managedUrl, setManagedUrl] = useState<string | null>(objectUrl || null);
  const [realDuration, setRealDuration] = useState<number>(durationSec || 0);
  const [realWidth, setRealWidth] = useState<number>(width || 0);
  const [realHeight, setRealHeight] = useState<number>(height || 0);

  useEffect(() => {
    if (objectUrl) {
      setManagedUrl(objectUrl);
      return;
    }
    if (blob) {
      const created = URL.createObjectURL(blob);
      setManagedUrl(created);
      return () => {
        URL.revokeObjectURL(created);
      };
    }
    setManagedUrl(null);
  }, [blob, objectUrl]);

  useEffect(() => {
    setRealDuration(durationSec || 0);
    setRealWidth(width || 0);
    setRealHeight(height || 0);
  }, [managedUrl, durationSec, width, height]);

  if (!managedUrl) return null;

  const fileSizeBytes = blob?.size || 0;
  const hasSrt = Boolean(srtText && srtText.trim().length > 0);
  const effectiveSrtName =
    srtFileName || `${fileName.replace(/\.[^.]+$/, '') || 'subtitles'}.srt`;

  const handleDownloadVideo = (e: React.MouseEvent) => {
    e.stopPropagation();
    const a = document.createElement('a');
    a.href = managedUrl;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Never auto-close after download
  };

  const handleDownloadSrt = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!srtText) return;
    const srtBlob = new Blob([srtText], { type: 'text/plain;charset=utf-8' });
    const srtUrl = URL.createObjectURL(srtBlob);
    const a = document.createElement('a');
    a.href = srtUrl;
    a.download = effectiveSrtName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(srtUrl), 4000);
    // Never auto-close after download
  };

  return (
    <div className="studio-panel overflow-hidden">
      {/* Inline HTML5 Video Player (replay, seek, fullscreen) */}
      <div className="bg-black border-b border-[#2C2F34]">
        <video
          controls
          playsInline
          src={managedUrl}
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            if (Number.isFinite(v.duration) && v.duration > 0) {
              setRealDuration(Number(v.duration.toFixed(2)));
            }
            if (v.videoWidth > 0 && v.videoHeight > 0) {
              setRealWidth(v.videoWidth);
              setRealHeight(v.videoHeight);
            }
          }}
          className="w-full max-h-72 bg-black"
        />
      </div>

      {/* Single Crisp File Info Row + Primary / Secondary Download Actions */}
      <div className="px-3.5 py-2.5 bg-[#17181B] flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          {title && (
            <div className="flex items-center gap-1.5 text-xs font-medium text-[#E8E9EB] font-myanmar truncate">
              <CheckCircle2 className="w-3.5 h-3.5 text-[#3FB37F] shrink-0" strokeWidth={1.75} />
              <span className="truncate">{title}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] font-mono-tabular text-[#9A9EA6]">
            <span className="text-[#E8E9EB] truncate max-w-[260px]" title={fileName}>
              {fileName}
            </span>
            {fileSizeBytes > 0 && (
              <>
                <span className="text-[#6B7079]">·</span>
                <span>{formatBytesReadable(fileSizeBytes)}</span>
              </>
            )}
            {realDuration > 0 && (
              <>
                <span className="text-[#6B7079]">·</span>
                <span>{formatShortTime(realDuration)}</span>
              </>
            )}
            {realWidth > 0 && realHeight > 0 && (
              <>
                <span className="text-[#6B7079]">·</span>
                <span>
                  {realWidth}×{realHeight}
                </span>
              </>
            )}
            {mimeType && (
              <>
                <span className="text-[#6B7079]">·</span>
                <span className="text-[#6B7079]">{mimeType.split(';')[0]}</span>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {extraActions}

          {hasSrt && (
            <button
              type="button"
              onClick={handleDownloadSrt}
              title="Download Myanmar subtitles (.srt)"
              className="studio-btn-secondary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer"
            >
              <FileText className="w-3.5 h-3.5 text-[#9A9EA6]" strokeWidth={1.75} />
              <span>Download SRT</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleDownloadVideo}
            title="Download rendered video (ဒေါင်းလုဒ်လုပ်ရန်)"
            className="studio-btn-primary px-3 py-1.5 text-xs flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" strokeWidth={1.75} />
            <span>Download MP4</span>
          </button>

          {onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Close preview"
              className="p-1.5 text-[#6B7079] hover:text-[#E8E9EB] rounded-[6px] hover:bg-[#26292D] cursor-pointer"
            >
              <X className="w-4 h-4" strokeWidth={1.75} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
