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
    <div className="border border-[#16A34A]/50 bg-[#0B0E14] rounded-xl p-4 space-y-3">
      {/* Header Row: Status, Metadata, Download Actions */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-2 text-xs text-[#4ADE80] font-semibold font-myanmar">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span className="truncate">
              {title || 'Render Ready · ပြန်ကြည့်ရန်နှင့် ဒေါင်းလုဒ်လုပ်ရန် အသင့်ဖြစ်ပါပြီ'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] font-mono-tabular text-[#94A3B8]">
            <span className="text-white truncate max-w-[260px]" title={fileName}>
              {fileName}
            </span>
            {fileSizeBytes > 0 && (
              <span>{formatBytesReadable(fileSizeBytes)}</span>
            )}
            {realDuration > 0 && (
              <span className="text-[#60A5FA]">
                {formatShortTime(realDuration)}
              </span>
            )}
            {realWidth > 0 && realHeight > 0 && (
              <span className="text-[#CBD5E1]">
                {realWidth}×{realHeight}
              </span>
            )}
            {mimeType && (
              <span className="text-[#64748B]">{mimeType.split(';')[0]}</span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {extraActions}

          {hasSrt && (
            <button
              type="button"
              onClick={handleDownloadSrt}
              className="px-3 py-1.5 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] text-[#E7EAF0] text-xs font-medium rounded-lg flex items-center gap-1.5 cursor-pointer font-myanmar"
            >
              <FileText className="w-3.5 h-3.5 text-[#60A5FA]" />
              <span>Download SRT · စာတန်းထိုး</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleDownloadVideo}
            className="px-3.5 py-1.5 bg-[#16A34A] hover:bg-[#15803D] text-white text-xs font-semibold rounded-lg flex items-center gap-1.5 cursor-pointer font-myanmar"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download MP4 · ဒေါင်းလုဒ်</span>
          </button>

          {onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Close preview"
              className="p-1.5 text-[#64748B] hover:text-white rounded-lg hover:bg-[#19202E] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Inline HTML5 Video Player (replay, seek, fullscreen) */}
      <div className="rounded-lg overflow-hidden border border-[#1E2430] bg-black">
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

        <div className="px-3 py-1.5 bg-[#0D1118] border-t border-[#181E2B] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#94A3B8]">
          <span className="flex items-center gap-1.5 font-myanmar">
            <Film className="w-3 h-3 text-[#60A5FA] shrink-0" />
            <span>
              Saved in browser · ပြန်ဖွင့်ကြည့်ခြင်း / ရှေ့နောက်ကျော်ကြည့်ခြင်း / Fullscreen ပြုလုပ်နိုင်ပါသည်
            </span>
          </span>
          <span className="font-mono-tabular text-[#CBD5E1]">
            {realDuration > 0 ? formatShortTime(realDuration) : '—'}
            {realWidth > 0 && realHeight > 0 ? ` · ${realWidth}×${realHeight}` : ''}
          </span>
        </div>
      </div>
    </div>
  );
};
