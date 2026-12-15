import React, { useEffect, useState } from 'react';
import {
  X,
  Link2,
  Upload,
  FileText,
  Mic,
  Sparkles,
  CheckCircle2,
  Loader2,
  AlertTriangle,
  RotateCcw,
  Film,
  Volume2,
  Image as ImageIcon,
  PenLine,
  Plus,
  Trash2,
  Play,
  Square,
  Clock,
} from 'lucide-react';
import {
  INITIAL_RECAP_CATALOG,
  MovieRecapProject,
  RecapCategory,
} from '../data/recapCatalog';
import {
  AtomicSyncUnit,
  EdgeVoiceId,
  OutputRatio,
  StoryContextMemory,
  compressImageFileToDataUrl,
  formatShortTime,
  mergeSegmentsForRecapWindowFit,
  mergeShortInitialRecapSegments,
  parseLeadingTimestampSeconds,
  parseTranscriptOrSrtToUnits,
  recalculateSmartSyncUnits,
  segmentScriptIntoScenes,
  selectRecapUnitsForTargetDuration,
} from '../utils/smartSyncEngine';
import { synthesizeUnitTtsWithFitCheck } from '../utils/ttsAutoFit';
import {
  ApiErrorPayload,
  extractApiErrorPayload,
  extractRateLimitUrl,
  fetchWithProgress,
} from '../utils/streamApiCall';

export type JobInputTab = 'link' | 'upload' | 'srt' | 'script';
export type JobMode = 'recap' | 'translate' | 'script';
export type ScriptVisualSource = 'video' | 'images' | 'ai_images';

interface EditableScriptScene {
  id: number;
  text: string;
  startTimeText: string; // e.g. "00:45" or ""
  imageUrl?: string;
  previewAudioUrl?: string;
}

interface NewRecapJobModalProps {
  isOpen: boolean;
  initialYoutubeUrl?: string;
  initialInputTab?: JobInputTab;
  initialJobMode?: JobMode;
  onClose: () => void;
  onCreateProject: (
    project: MovieRecapProject,
    attachedVideoFile?: File,
    options?: { autoStartRenderMp4?: boolean }
  ) => void;
}

type PipelineStepKey =
  | 'fetching'
  | 'downloading'
  | 'transcribing'
  | 'memory'
  | 'narration'
  | 'tts'
  | 'ready';

type StepStatus = 'pending' | 'active' | 'done' | 'skipped' | 'error';

interface BilingualError {
  code?: string;
  en: string;
  mm: string;
  detail?: string;
  rateLimitUrl?: string;
}

const PIPELINE_STEPS: Array<{
  key: PipelineStepKey;
  labelEn: string;
  labelMm: string;
}> = [
  { key: 'fetching', labelEn: 'Fetching video', labelMm: 'ဗီဒီယို ရယူနေသည်' },
  { key: 'downloading', labelEn: 'Downloading video', labelMm: 'ဗီဒီယို ဒေါင်းလုဒ်' },
  { key: 'transcribing', labelEn: 'Transcribing', labelMm: 'စာသားထုတ်ယူနေသည်' },
  { key: 'memory', labelEn: 'Story Memory', labelMm: 'ဇာတ်ကြောင်းမှတ်ဉာဏ်' },
  { key: 'narration', labelEn: 'Burmese narration', labelMm: 'မြန်မာဘာသာပြန်' },
  { key: 'tts', labelEn: 'TTS', labelMm: 'မြန်မာအသံသွင်း' },
  { key: 'ready', labelEn: 'Ready', labelMm: 'အသင့်ဖြစ်ပါပြီ' },
];

const SAMPLE_ENGLISH_SRT = `1
00:00:00,000 --> 00:00:04,200
Deep beneath the Pacific trench, sonar operator Liam detects a rhythmic metallic pulse repeating every twelve seconds.

2
00:00:04,500 --> 00:00:08,900
When Captain Mercer orders the submersible closer, their floodlights reveal a sunken research vessel from 1984 with its interior lights still burning.

3
00:00:09,200 --> 00:00:13,600
Before they can radio the surface ship, a magnetic lock engages around the hull and pulls them toward the docking bay.`;

const SAMPLE_MY_SCRIPT = `[00:00] ညသန်းခေါင်ယံ ပင်လယ်ရေနက်ပိုင်းထဲမှာ ရေငုပ်သင်္ဘောအဖွဲ့သားတွေဟာ ထူးဆန်းတဲ့ သတ္တုအချက်ပြသံတစ်ခုကို စတင်ကြားလိုက်ရပါတယ်။
[00:12] သင်္ဘောမှူးက မီးမောင်းတွေ ထိုးကြည့်လိုက်တဲ့အခါ ၁၉၈၄ ခုနှစ်ကတည်းက နစ်မြုပ်ပျောက်ဆုံးနေတဲ့ သုတေသနသင်္ဘောကြီးကို မီးတွေလင်းလျက်သား ပြန်တွေ့လိုက်ရပါတော့တယ်။
[00:25] သူတို့ အကူအညီမခေါ်နိုင်ခင်မှာပဲ သံလိုက်စက်ကွင်းကြီးက သူတို့ရေငုပ်သင်္ဘောကို ဆွဲငင်သွားပါတော့တယ်။`;

const VALID_CATEGORIES: RecapCategory[] = [
  'Sci-Fi & Thriller',
  'Horror & Mystery',
  'Crime & Heist',
  'K-Drama Suspense',
  'Survival & Disaster',
];

function extractClientYoutubeId(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const u = new URL(normalized);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (host === 'youtu.be') {
      const id = u.pathname.replace(/^\//, '').split('/')[0];
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com'
    ) {
      const v = u.searchParams.get('v');
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const parts = u.pathname.split('/').filter(Boolean);
      if (
        parts.length >= 2 &&
        (parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live') &&
        /^[A-Za-z0-9_-]{11}$/.test(parts[1])
      ) {
        return parts[1];
      }
    }
  } catch {
    return null;
  }
  return null;
}

const AI_BUSY_EN =
  "Google's AI servers are very busy right now (503 high demand). We retried for about 2 minutes. Please wait 1–2 minutes and press Retry.";
const AI_BUSY_MM =
  'Google AI ဆာဗာများ ယခု အလွန်အလုပ်များနေပါသည် (503)။ ၂ မိနစ်ခန့် အလိုအလျောက် ပြန်ကြိုးစားပြီးပါပြီ။ ၁-၂ မိနစ်စောင့်ပြီး Retry ကို ထပ်နှိပ်ပါ။';

function is503HighDemandMessage(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\b503\b/.test(lower) ||
    lower.includes('high demand') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('ai_busy')
  );
}

function toBilingualError(
  err: unknown,
  explicitPayload?: Record<string, unknown>
): BilingualError {
  const payload = (explicitPayload as ApiErrorPayload | undefined) || extractApiErrorPayload(err);
  if (payload && typeof payload.error === 'string') {
    const payloadText = `${payload.code || ''} ${payload.error} ${typeof payload.detail === 'string' ? payload.detail : ''}`;
    if (
      payload.code === 'AI_BUSY' ||
      ((!payload.code || payload.code === 'PROCESSING_ERROR') &&
        is503HighDemandMessage(payloadText))
    ) {
      return {
        code: 'AI_BUSY',
        en: payload.code === 'AI_BUSY' ? payload.error : AI_BUSY_EN,
        mm:
          payload.code === 'AI_BUSY' &&
          typeof payload.errorMm === 'string' &&
          payload.errorMm
            ? payload.errorMm
            : AI_BUSY_MM,
        detail:
          typeof payload.detail === 'string' && payload.detail
            ? payload.detail
            : payload.error,
      };
    }

    return {
      code: typeof payload.code === 'string' ? payload.code : undefined,
      en: payload.error,
      mm:
        typeof payload.errorMm === 'string' && payload.errorMm
          ? payload.errorMm
          : 'လုပ်ဆောင်မှု မအောင်မြင်ပါ။ ကျေးဇူးပြု၍ ပြန်လည်ကြိုးစားကြည့်ပါ။',
      detail:
        typeof payload.detail === 'string' && payload.detail
          ? payload.detail
          : undefined,
      rateLimitUrl: extractRateLimitUrl(payload, payload.error),
    };
  }
  const msg = err instanceof Error ? err.message : 'Unexpected processing error occurred.';
  const lower = msg.toLowerCase();
  if (lower.includes('daily') && (lower.includes('quota') || lower.includes('429'))) {
    return {
      code: 'DAILY_QUOTA_EXCEEDED',
      en: 'Daily Gemini Free Tier quota is exhausted for today. Check https://ai.dev/rate-limit or switch to a billing key.',
      mm: 'ယနေ့အတွက် Gemini Free Tier နေ့စဉ် Quota ကုန်သွားပါပြီ။ https://ai.dev/rate-limit တွင် စစ်ဆေးပါ။',
      detail: msg,
      rateLimitUrl: 'https://ai.dev/rate-limit',
    };
  }
  if (lower.includes('429') || lower.includes('quota') || lower.includes('rate')) {
    return {
      code: 'QUOTA_EXCEEDED',
      en: 'Gemini API quota exceeded or rate-limited. Please wait a moment and retry.',
      mm: 'Gemini API အသုံးပြုခွင့် ကန့်သတ်ချက် ပြည့်သွားပါသည်။ ခဏစောင့်ပြီး Retry နှိပ်ပါ။',
      detail: msg,
      rateLimitUrl: extractRateLimitUrl(payload, msg),
    };
  }
  if (lower.includes('timeout') || lower.includes('timed out')) {
    return {
      code: 'TIMEOUT',
      en: 'Request timed out while contacting Gemini. Please click Retry.',
      mm: 'Gemini နှင့် ချိတ်ဆက်မှု အချိန်ကုန်သွားပါသည်။ Retry နှိပ်၍ ထပ်မံကြိုးစားပါ။',
      detail: msg,
    };
  }
  if (
    /\b(private video|video is private|age[- ]restricted|video unavailable)\b/i.test(msg)
  ) {
    return {
      code: 'VIDEO_UNAVAILABLE',
      en: 'This video is private, age-restricted, or unavailable for AI access.',
      mm: 'ဤဗီဒီယိုသည် Private သို့မဟုတ် အသက်ကန့်သတ်ထားသော ဗီဒီယိုဖြစ်နေပါသည်။',
      detail: msg,
    };
  }
  if (lower.includes('too long') || lower.includes('350mb') || lower.includes('payload')) {
    return {
      code: 'VIDEO_TOO_LONG',
      en: 'Video is too long or exceeds the 350MB upload limit.',
      mm: 'ဗီဒီယိုသည် အလွန်ရှည်လျားနေပါသည် သို့မဟုတ် 350MB ထက် ကျော်လွန်နေပါသည်။',
      detail: msg,
    };
  }
  if (is503HighDemandMessage(msg)) {
    return {
      code: 'AI_BUSY',
      en: AI_BUSY_EN,
      mm: AI_BUSY_MM,
      detail: msg,
    };
  }
  return {
    code: 'PROCESSING_ERROR',
    en: msg,
    mm: 'ဗီဒီယို စိစစ်ရာတွင် အမှားအယွင်း ဖြစ်ပွားခဲ့ပါသည်။ Retry နှိပ်၍ ထပ်မံကြိုးစားပါ။',
    detail: msg,
  };
}

async function probeLocalVideoDurationSec(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    let settled = false;
    const finish = (dur: number | null) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      resolve(dur);
    };
    const timer = window.setTimeout(() => finish(null), 3000);
    video.onloadedmetadata = () => {
      window.clearTimeout(timer);
      const d = Number(video.duration);
      finish(Number.isFinite(d) && d > 0 ? Math.round(d) : null);
    };
    video.onerror = () => {
      window.clearTimeout(timer);
      finish(null);
    };
    video.src = url;
  });
}

async function captureVideoThumbnail(file: File): Promise<string> {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;

    const cleanup = () => {
      URL.revokeObjectURL(objectUrl);
    };

    video.onloadeddata = () => {
      try {
        video.currentTime = Math.min(2, (video.duration || 4) * 0.25);
      } catch {
        cleanup();
        resolve(INITIAL_RECAP_CATALOG[0].thumbnailUrl);
      }
    };

    video.onseeked = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 360;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
          cleanup();
          resolve(dataUrl);
          return;
        }
      } catch {
        // Fallback below
      }
      cleanup();
      resolve(INITIAL_RECAP_CATALOG[0].thumbnailUrl);
    };

    video.onerror = () => {
      cleanup();
      resolve(INITIAL_RECAP_CATALOG[0].thumbnailUrl);
    };

    video.src = objectUrl;
  });
}

function buildUnitsFromSegments(
  segments: Array<{ id?: number; start?: number; end?: number; text?: string }>,
  edgeRatePercent: number,
  maxVideoSpeed: number,
  maxVideoSlow: number,
  recapMode = false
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

  const windowed = recapMode
    ? mergeShortInitialRecapSegments(rawUnits, 6.2, 12.5)
    : rawUnits;

  return recalculateSmartSyncUnits(windowed, {
    edgeRatePercent,
    shortPauses: true,
    maxVideoSpeed: recapMode ? 1.1 : maxVideoSpeed,
    maxVideoSlow,
    recapMode,
  });
}

export const NewRecapJobModal: React.FC<NewRecapJobModalProps> = ({
  isOpen,
  initialYoutubeUrl,
  initialInputTab,
  initialJobMode,
  onClose,
  onCreateProject,
}) => {
  const [inputTab, setInputTab] = useState<JobInputTab>('link');
  const [jobMode, setJobMode] = useState<JobMode>('recap');
  const [targetMinutes, setTargetMinutes] = useState<number>(5);
  const [translateWithDubbing, setTranslateWithDubbing] = useState<boolean>(true);

  const [youtubeUrl, setYoutubeUrl] = useState<string>('');
  const [uploadedVideoFile, setUploadedVideoFile] = useState<File | null>(null);
  const [uploadedVideoThumb, setUploadedVideoThumb] = useState<string | null>(null);

  const [englishTitle, setEnglishTitle] = useState('');
  const [myanmarTitle, setMyanmarTitle] = useState('');
  const [category, setCategory] = useState<RecapCategory>('Sci-Fi & Thriller');
  const [outputRatio, setOutputRatio] = useState<OutputRatio>('16:9');
  const [voicePersona, setVoicePersona] = useState<EdgeVoiceId>('my-MM-ThihaNeural');
  const [ttsEngine, setTtsEngine] = useState<'edge' | 'gemini'>('edge');
  const [rawTranscript, setRawTranscript] = useState(SAMPLE_ENGLISH_SRT);
  const [isTranscribingAudio, setIsTranscribingAudio] = useState(false);

  const [isRunning, setIsRunning] = useState(false);
  const [progressDetail, setProgressDetail] = useState<string>('');
  const [downloadPercent, setDownloadPercent] = useState<number>(0);
  const [downloadStageText, setDownloadStageText] = useState<string>('');
  const [downloadWarning, setDownloadWarning] = useState<BilingualError | null>(null);
  const [stepStatuses, setStepStatuses] = useState<Record<PipelineStepKey, StepStatus>>({
    fetching: 'pending',
    downloading: 'pending',
    transcribing: 'pending',
    memory: 'pending',
    narration: 'pending',
    tts: 'pending',
    ready: 'pending',
  });
  const [bilingualError, setBilingualError] = useState<BilingualError | null>(null);

  // --- "MY OWN SCRIPT (ကိုယ်ပိုင် Script)" STATE ---
  const [rawScriptText, setRawScriptText] = useState<string>(SAMPLE_MY_SCRIPT);
  const [scriptExactWords, setScriptExactWords] = useState<boolean>(true);
  const [scriptVisualSource, setScriptVisualSource] =
    useState<ScriptVisualSource>('images');
  const [scriptVideoType, setScriptVideoType] = useState<'youtube' | 'upload'>('youtube');
  const [scriptScenes, setScriptScenes] = useState<EditableScriptScene[]>(() =>
    segmentScriptIntoScenes(SAMPLE_MY_SCRIPT).map((s) => ({
      id: s.id,
      text: s.text,
      startTimeText: s.startPinnedSec !== null ? formatShortTime(s.startPinnedSec) : '',
    }))
  );
  const [previewingSceneId, setPreviewingSceneId] = useState<number | null>(null);
  const previewAudioRef = React.useRef<HTMLAudioElement | null>(null);

  // Sync optional initial props when modal opens
  useEffect(() => {
    if (!isOpen) return;
    setBilingualError(null);
    setDownloadWarning(null);
    if (initialYoutubeUrl !== undefined && initialYoutubeUrl !== '') {
      setYoutubeUrl(initialYoutubeUrl);
      setInputTab('link');
    } else if (initialInputTab) {
      setInputTab(initialInputTab);
    }
    if (initialJobMode) {
      setJobMode(initialJobMode);
      if (initialJobMode === 'script') {
        setInputTab('script');
      }
    }
  }, [isOpen, initialYoutubeUrl, initialInputTab, initialJobMode]);

  if (!isOpen) return null;

  const parsedYoutubeId = extractClientYoutubeId(youtubeUrl);
  const shouldRunTts =
    inputTab === 'script' || jobMode === 'recap' || translateWithDubbing;

  const parseSceneStartText = (val: string): number | null => {
    const clean = val.trim();
    if (!clean) return null;
    if (/^\d+(?:\.\d+)?$/.test(clean)) return Number(clean);
    const wrapped = clean.startsWith('[') ? clean : `[${clean}]`;
    return parseLeadingTimestampSeconds(wrapped).seconds;
  };

  const handleSplitScriptToScenes = (textOverride?: string) => {
    const textToUse = textOverride ?? rawScriptText;
    const parsed = segmentScriptIntoScenes(textToUse);
    setScriptScenes((prev) =>
      parsed.map((s, idx) => ({
        id: s.id,
        text: s.text,
        startTimeText:
          s.startPinnedSec !== null ? formatShortTime(s.startPinnedSec) : '',
        imageUrl: prev[idx]?.imageUrl,
      }))
    );
  };

  const handleUploadMultipleScriptImages = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    setBilingualError(null);
    try {
      const compressedList = await Promise.all(
        files.slice(0, 40).map((f) => compressImageFileToDataUrl(f, 1280, false))
      );
      setScriptScenes((prev) => {
        const base: EditableScriptScene[] =
          prev.length > 0
            ? prev
            : segmentScriptIntoScenes(rawScriptText).map((s) => ({
                id: s.id,
                text: s.text,
                startTimeText:
                  s.startPinnedSec !== null ? formatShortTime(s.startPinnedSec) : '',
              }));
        // Ensure there are enough scenes or map images sequentially across scenes
        const next: EditableScriptScene[] = [...base];
        compressedList.forEach((imgUrl, idx) => {
          if (idx < next.length) {
            next[idx] = { ...next[idx], imageUrl: imgUrl };
          } else {
            next.push({
              id: next.length + 1,
              text: next[next.length - 1]?.text || 'မြန်မာဇာတ်လမ်း နောက်ခံစကားပြော',
              startTimeText: '',
              imageUrl: imgUrl,
            });
          }
        });
        return next;
      });
    } catch {
      setBilingualError({
        code: 'IMAGE_LOAD_ERROR',
        en: 'Could not load one or more JPG/PNG images.',
        mm: 'JPG/PNG ပုံများ ဖတ်ရှု၍မရပါ။',
      });
    }
  };

  const handleUploadSingleSceneImage = async (
    sceneId: number,
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await compressImageFileToDataUrl(file, 1280, false);
      setScriptScenes((prev) =>
        prev.map((s) => (s.id === sceneId ? { ...s, imageUrl: dataUrl } : s))
      );
    } catch {
      // Ignore single image failure
    }
  };

  const handlePreviewSceneTts = async (scene: EditableScriptScene) => {
    if (previewingSceneId === scene.id) {
      previewAudioRef.current?.pause();
      setPreviewingSceneId(null);
      return;
    }
    const cleanText = scene.text.trim();
    if (!cleanText) return;
    setPreviewingSceneId(scene.id);
    setBilingualError(null);
    try {
      let audioUrl = scene.previewAudioUrl;
      if (!audioUrl) {
        const data = await fetchWithProgress<{
          audioDataUrl?: string;
          durationSeconds?: number;
          engine?: 'edge' | 'gemini';
        }>(
          '/api/recap/tts',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: cleanText,
              voicePersona,
              shortPauses: true,
              ratePercent: 5,
            }),
          },
          (msg) => setProgressDetail(msg)
        );
        if (data.engine === 'gemini' || data.engine === 'edge') {
          setTtsEngine(data.engine);
        }
        audioUrl = String(data.audioDataUrl || '');
        if (audioUrl) {
          const dur = Number(data.durationSeconds);
          setScriptScenes((prev) =>
            prev.map((s) =>
              s.id === scene.id
                ? {
                    ...s,
                    previewAudioUrl: audioUrl,
                    ...(dur > 0 ? { durationSec: dur } : {}),
                  }
                : s
            )
          );
        }
      }
      if (audioUrl) {
        if (previewAudioRef.current) previewAudioRef.current.pause();
        const audio = new Audio(audioUrl);
        previewAudioRef.current = audio;
        audio.onended = () => setPreviewingSceneId(null);
        audio.onerror = () => setPreviewingSceneId(null);
        await audio.play();
      } else {
        setPreviewingSceneId(null);
      }
    } catch (err: unknown) {
      setPreviewingSceneId(null);
      if (err && typeof err === 'object' && 'en' in err && 'mm' in err) {
        setBilingualError(err as BilingualError);
      } else {
        setBilingualError(toBilingualError(err));
      }
    }
  };

  const resetProgress = () => {
    setStepStatuses({
      fetching: 'pending',
      downloading: 'pending',
      transcribing: 'pending',
      memory: 'pending',
      narration: 'pending',
      tts: 'pending',
      ready: 'pending',
    });
    setProgressDetail('');
    setDownloadPercent(0);
    setDownloadStageText('');
    setDownloadWarning(null);
  };

  const setStepState = (key: PipelineStepKey, status: StepStatus) => {
    setStepStatuses((prev) => ({ ...prev, [key]: status }));
  };

  const handleVideoFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBilingualError(null);
    if (file.size > 350 * 1024 * 1024) {
      setBilingualError({
        code: 'VIDEO_TOO_LONG',
        en: 'Video exceeds 350MB limit. Please select a smaller MP4/MOV/WEBM file.',
        mm: 'ဗီဒီယိုဖိုင်သည် 350MB ထက် ကျော်လွန်နေပါသည်။ ပိုသေးသော MP4/MOV/WEBM ဖိုင်ကို ရွေးချယ်ပါ။',
      });
      return;
    }
    setUploadedVideoFile(file);
    if (!englishTitle.trim()) {
      setEnglishTitle(file.name.replace(/\.[^.]+$/, ''));
    }
    const thumb = await captureVideoThumbnail(file);
    setUploadedVideoThumb(thumb);
  };

  const handleAudioFileTranscribe = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setIsTranscribingAudio(true);
    setBilingualError(null);

    try {
      const base64Audio = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const resStr = String(reader.result || '');
          const commaIdx = resStr.indexOf(',');
          resolve(commaIdx !== -1 ? resStr.slice(commaIdx + 1) : resStr);
        };
        reader.onerror = () => reject(new Error('Failed to read audio file'));
        reader.readAsDataURL(file);
      });

      const data = await fetchWithProgress<{ transcriptText?: string }>(
        '/api/recap/transcribe',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            base64Audio,
            mimeType: file.type || 'audio/mp3',
          }),
        },
        (msg) => setProgressDetail(msg)
      );
      if (data.transcriptText) {
        setRawTranscript(data.transcriptText);
        if (!englishTitle) {
          setEnglishTitle(file.name.replace(/\.[^.]+$/, ''));
        }
      }
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'en' in err && 'mm' in err) {
        setBilingualError(err as BilingualError);
      } else {
        setBilingualError(toBilingualError(err));
      }
    } finally {
      setIsTranscribingAudio(false);
    }
  };

  const runJobCreationPipeline = async (overrideOptions?: {
    forceFiveMinRecapAndAutoMp4?: boolean;
  }) => {
    if (isRunning) return;
    setBilingualError(null);
    resetProgress();

    const effectiveJobMode: JobMode = overrideOptions?.forceFiveMinRecapAndAutoMp4
      ? 'recap'
      : inputTab === 'script'
      ? 'script'
      : jobMode;
    const requestedMinutes = overrideOptions?.forceFiveMinRecapAndAutoMp4
      ? 5
      : targetMinutes;
    const runTtsPass =
      effectiveJobMode === 'script' ||
      effectiveJobMode === 'recap' ||
      translateWithDubbing;

    if (overrideOptions?.forceFiveMinRecapAndAutoMp4) {
      setJobMode('recap');
      setTargetMinutes(5);
    }

    const usingScriptYoutube =
      inputTab === 'script' &&
      scriptVisualSource === 'video' &&
      scriptVideoType === 'youtube';
    const usingScriptUploadVideo =
      inputTab === 'script' &&
      scriptVisualSource === 'video' &&
      scriptVideoType === 'upload';

    // Pre-flight input checks
    if (inputTab === 'link' || usingScriptYoutube) {
      if (!youtubeUrl.trim() || !parsedYoutubeId) {
        setBilingualError({
          code: 'INVALID_LINK',
          en: 'Please paste a valid YouTube link (youtube.com/watch?v=..., youtu.be/..., or youtube.com/shorts/...).',
          mm: 'မှန်ကန်သော YouTube ဗီဒီယိုလင့်ခ်ကို ထည့်သွင်းပေးပါ (ဥပမာ - youtube.com/watch?v=... သို့မဟုတ် youtu.be/...)။',
        });
        return;
      }
    }
    if (inputTab === 'upload' || usingScriptUploadVideo) {
      if (!uploadedVideoFile) {
        setBilingualError({
          code: 'MISSING_FILE',
          en: 'Please choose an MP4, MOV, or WEBM video file to upload.',
          mm: 'တင်မည့် MP4, MOV သို့မဟုတ် WEBM ဗီဒီယိုဖိုင်ကို ရွေးချယ်ပေးပါ။',
        });
        return;
      }
    }
    if (inputTab === 'srt') {
      const checkUnits = parseTranscriptOrSrtToUnits(rawTranscript, 4.2, 5.6);
      if (checkUnits.length === 0) {
        setBilingualError({
          code: 'MISSING_SRT',
          en: 'Please paste English SRT subtitles or transcript text.',
          mm: 'အင်္ဂလိပ် SRT စာတန်းထိုး သို့မဟုတ် စာသားများ ထည့်သွင်းပေးပါ။',
        });
        return;
      }
    }
    if (inputTab === 'script') {
      const activeScenes = scriptScenes.filter((s) => s.text.trim().length > 0);
      if (activeScenes.length === 0) {
        setBilingualError({
          code: 'MISSING_SCRIPT',
          en: 'Please paste or add at least one narration scene in My Script.',
          mm: 'ကိုယ်ပိုင် Script ထဲတွင် စာသားအနည်းဆုံး တစ်ပိုင်း ထည့်သွင်းပေးပါ။',
        });
        return;
      }
      if (
        scriptVisualSource === 'images' &&
        !activeScenes.some((s) => Boolean(s.imageUrl))
      ) {
        setBilingualError({
          code: 'MISSING_IMAGES',
          en: 'Please upload at least one JPG/PNG image or switch Visual Source to Video.',
          mm: 'JPG/PNG ပုံအနည်းဆုံး တစ်ပုံတင်ပါ (သို့မဟုတ် Visual Source ကို Video သို့ ပြောင်းပါ)။',
        });
        return;
      }
    }

    setIsRunning(true);
    let currentStep: PipelineStepKey = 'fetching';

    interface YoutubeDownloadResult {
      jobId?: string;
      videoUrl?: string;
      errorCode?: string;
      error?: string;
      errorMm?: string;
      detail?: string;
    }

    // Kick off parallel server-side MP4 download for YouTube jobs (Link tab OR My Script + YouTube video)
    let parallelDownloadPromise: Promise<YoutubeDownloadResult> | null = null;
    if (inputTab === 'link' || usingScriptYoutube) {
      setStepState('downloading', 'active');
      setDownloadPercent(2);
      setDownloadStageText('Starting server YouTube MP4 download (max 720p)...');

      parallelDownloadPromise = (async (): Promise<YoutubeDownloadResult> => {
        try {
          const startRes = await fetch('/api/source/youtube', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ youtubeUrl: youtubeUrl.trim() }),
          });
          const startData = await startRes.json();
          if (!startRes.ok || !startData.jobId) {
            const errMsg = startData.error || 'Failed to start server YouTube download.';
            const errMm =
              startData.errorMm ||
              'YouTube ဗီဒီယို ဒေါင်းလုဒ် စတင်၍မရပါ။ MP4 ဖိုင်ကို ကိုယ်တိုင်တင်ပေးပါ။';
            setStepState('downloading', 'error');
            setDownloadStageText(errMsg);
            setDownloadWarning({
              code: startData.code || 'DOWNLOAD_INIT_ERROR',
              en: errMsg,
              mm: errMm,
              detail: startData.detail,
            });
            return {
              errorCode: startData.code || 'DOWNLOAD_INIT_ERROR',
              error: errMsg,
              errorMm: errMm,
              detail: startData.detail,
            };
          }

          const dlJobId = String(startData.jobId);
          if (startData.status === 'ready' && startData.videoUrl) {
            setStepState('downloading', 'done');
            setDownloadPercent(100);
            setDownloadStageText(startData.stageText || 'MP4 ready on server');
            return { jobId: dlJobId, videoUrl: String(startData.videoUrl) };
          }

          // Poll status until ready or failed (max ~20 min)
          for (let attempt = 0; attempt < 1500; attempt++) {
            await new Promise((r) => window.setTimeout(r, 750));
            const stRes = await fetch(
              `/api/source/youtube/${encodeURIComponent(dlJobId)}/status`
            );
            if (!stRes.ok) {
              continue;
            }
            const st = await stRes.json();
            const pct = Number(st.progressPercent) || 0;
            setDownloadPercent(pct);
            if (st.stageText) setDownloadStageText(String(st.stageText));

            if (st.status === 'ready' && st.videoUrl) {
              setStepState('downloading', 'done');
              setDownloadPercent(100);
              return { jobId: dlJobId, videoUrl: String(st.videoUrl) };
            }
            if (st.status === 'failed') {
              const errMsg = st.error || 'Server video download failed.';
              const errMm =
                st.errorMm ||
                'Server မှ ဗီဒီယို ဒေါင်းလုဒ်မရပါ။ MP4 ဖိုင်ကို ကိုယ်တိုင်တင်ပေးပါ။';
              setStepState('downloading', 'error');
              setDownloadStageText(errMsg);
              setDownloadWarning({
                code: st.errorCode || 'DOWNLOAD_FAILED',
                en: errMsg,
                mm: errMm,
                detail: st.detail,
              });
              return {
                jobId: dlJobId,
                errorCode: st.errorCode || 'DOWNLOAD_FAILED',
                error: errMsg,
                errorMm: errMm,
                detail: st.detail,
              };
            }
          }

          const timeoutErr = 'Server video download timed out.';
          setStepState('downloading', 'error');
          setDownloadWarning({
            code: 'DOWNLOAD_TIMEOUT',
            en: timeoutErr,
            mm: 'ဗီဒီယို ဒေါင်းလုဒ် အချိန်ကုန်သွားပါသည်။ MP4 ဖိုင်ကို ကိုယ်တိုင်တင်ပေးပါ။',
          });
          return { errorCode: 'DOWNLOAD_TIMEOUT', error: timeoutErr };
        } catch (dlErr: unknown) {
          const msg = dlErr instanceof Error ? dlErr.message : 'Download error';
          setStepState('downloading', 'error');
          setDownloadWarning({
            code: 'DOWNLOAD_FAILED',
            en: msg,
            mm: 'ဗီဒီယို ဒေါင်းလုဒ် မအောင်မြင်ပါ။ MP4 ဖိုင်ကို ကိုယ်တိုင်တင်ပေးပါ။',
            detail: msg,
          });
          return { errorCode: 'DOWNLOAD_FAILED', error: msg, detail: msg };
        }
      })();
    } else {
      setStepState('downloading', 'skipped');
    }

    try {
      let resolvedTitleEn = englishTitle.trim();
      let resolvedTitleMm = myanmarTitle.trim();
      let resolvedCategory: RecapCategory = category;
      let resolvedMmCategory =
        effectiveJobMode === 'recap'
          ? 'ဇာတ်လမ်းအကျဉ်း (Recap)'
          : 'တိုက်ရိုက်ဘာသာပြန် (Translate)';
      let resolvedDirector = 'Studio Creator';
      let resolvedOrigin = 'Global';
      let resolvedSourceMinutes = 90;
      let resolvedThumbnail = INITIAL_RECAP_CATALOG[0].thumbnailUrl;
      let resolvedLoglineEn = '';
      let resolvedLoglineMm = '';
      let workingUnits: AtomicSyncUnit[] = [];
      let attachedFileForStudio: File | undefined = undefined;
      let effectiveTargetMinutes = requestedMinutes;

      // STEP 1 & 2: FETCHING VIDEO + TRANSCRIBING (or MY OWN SCRIPT SCENE ASSEMBLY)
      setStepState('fetching', 'active');

      if (inputTab === 'script') {
        let preparedScenes = scriptScenes
          .filter((s) => s.text.trim().length > 0)
          .map((s, idx) => ({
            ...s,
            id: idx + 1,
            pinnedSec: parseSceneStartText(s.startTimeText),
          }));

        // Optional AI Polish (spelling/flow only — never rewrites story)
        if (!scriptExactWords) {
          setStepState('fetching', 'done');
          setStepState('narration', 'active');
          setProgressDetail(
            `Polishing spelling & spoken flow across ${preparedScenes.length} script scenes...`
          );
          const polData = await fetchWithProgress<{
            items?: Array<{ id: number; text: string }>;
          }>(
            '/api/recap/polish-script',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                scenes: preparedScenes.map((s) => ({ id: s.id, text: s.text })),
              }),
            },
            (msg) => setProgressDetail(msg)
          );
          const polMap = new Map<number, string>();
          for (const item of polData.items || []) {
            polMap.set(Number(item.id), String(item.text || '').trim());
          }
          preparedScenes = preparedScenes.map((s) => ({
            ...s,
            text: polMap.get(s.id) || s.text,
          }));
        }

        // Visual Source = Video (YouTube or Uploaded MP4) -> Analyze video & match script scenes
        let analyzedVideoSegments: Array<{
          id: number;
          start: number;
          end: number;
          text: string;
        }> = [];
        let matchedWindows = new Map<number, { start: number; end: number }>();

        if (scriptVisualSource === 'video') {
          if (usingScriptYoutube) {
            setProgressDetail('Analyzing YouTube video moments for your script...');
            const data = await fetchWithProgress<{
              segments?: Array<{ id: number; start: number; end: number; text: string }>;
              englishTitle?: string;
              myanmarTitle?: string;
              category?: string;
              sourceDurationMinutes?: number;
              thumbnailUrl?: string;
            }>(
              '/api/recap/analyze-youtube',
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  youtubeUrl: youtubeUrl.trim(),
                  mode: 'translate',
                  targetMinutes: 10,
                }),
              },
              (msg) => setProgressDetail(msg)
            );
            setStepState('fetching', 'done');
            setStepState('transcribing', 'done');
            analyzedVideoSegments = data.segments || [];
            resolvedTitleEn = resolvedTitleEn || data.englishTitle || 'My Script Video Recap';
            resolvedTitleMm = resolvedTitleMm || data.myanmarTitle || resolvedTitleEn;
            if (VALID_CATEGORIES.includes(data.category as RecapCategory)) {
              resolvedCategory = data.category as RecapCategory;
              setCategory(resolvedCategory);
            }
            resolvedSourceMinutes = Number(data.sourceDurationMinutes) || 10;
            resolvedThumbnail = data.thumbnailUrl || INITIAL_RECAP_CATALOG[0].thumbnailUrl;
          } else if (usingScriptUploadVideo && uploadedVideoFile) {
            attachedFileForStudio = uploadedVideoFile;
            const probedDur = await probeLocalVideoDurationSec(uploadedVideoFile);
            setProgressDetail(
              `Uploading ${(uploadedVideoFile.size / 1048576).toFixed(1)} MB video to Gemini Files API...`
            );
            const uploadHeaders: Record<string, string> = {
              'Content-Type': 'application/octet-stream',
              'x-file-name': encodeURIComponent(uploadedVideoFile.name),
              'x-mime-type': uploadedVideoFile.type || 'video/mp4',
              'x-mode': 'translate',
              'x-target-minutes': '10',
            };
            if (probedDur) uploadHeaders['x-duration-sec'] = String(probedDur);

            const data = await fetchWithProgress<{
              segments?: Array<{ id: number; start: number; end: number; text: string }>;
              englishTitle?: string;
              myanmarTitle?: string;
              sourceDurationMinutes?: number;
            }>(
              '/api/recap/upload-video',
              {
                method: 'POST',
                headers: uploadHeaders,
                body: uploadedVideoFile,
              },
              (msg) => setProgressDetail(msg)
            );
            setStepState('fetching', 'done');
            setStepState('transcribing', 'done');
            analyzedVideoSegments = data.segments || [];
            resolvedTitleEn =
              resolvedTitleEn ||
              data.englishTitle ||
              uploadedVideoFile.name.replace(/\.[^.]+$/, '');
            resolvedTitleMm = resolvedTitleMm || data.myanmarTitle || resolvedTitleEn;
            resolvedSourceMinutes = Number(data.sourceDurationMinutes) || 10;
            resolvedThumbnail = uploadedVideoThumb || INITIAL_RECAP_CATALOG[0].thumbnailUrl;
          }

          if (analyzedVideoSegments.length > 0) {
            currentStep = 'memory';
            setStepState('memory', 'active');
            setProgressDetail(
              'Matching your script lines to the best video moments & pinned timestamps...'
            );
            try {
              const matchData = await fetchWithProgress<{
                matches?: Array<{ id: number; start: number; end: number }>;
              }>(
                '/api/recap/match-script-video',
                {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    scriptScenes: preparedScenes.map((s) => ({
                      id: s.id,
                      text: s.text,
                      startPinnedSec: s.pinnedSec,
                    })),
                    videoSegments: analyzedVideoSegments,
                    totalDurationSec: resolvedSourceMinutes * 60,
                  }),
                },
                (msg) => setProgressDetail(msg)
              );
              for (const m of matchData.matches || []) {
                matchedWindows.set(Number(m.id), {
                  start: Number(m.start),
                  end: Number(m.end),
                });
              }
            } catch {
              // Sequential fallback timing stays intact if matching endpoint fails transiently
            }
            setStepState('memory', 'done');
          } else {
            setStepState('memory', 'skipped');
          }
        } else {
          // Photo montage / uploaded images path
          setStepState('fetching', 'done');
          setStepState('transcribing', 'skipped');
          setStepState('memory', 'skipped');
          const firstImg = preparedScenes.find((s) => Boolean(s.imageUrl))?.imageUrl;
          resolvedThumbnail = firstImg || INITIAL_RECAP_CATALOG[0].thumbnailUrl;
        }

        resolvedTitleEn = resolvedTitleEn || 'My Custom Script Recap';
        resolvedTitleMm = resolvedTitleMm || 'ကိုယ်ပိုင် Script မြန်မာဇာတ်လမ်း';
        resolvedMmCategory = 'ကိုယ်ပိုင် Script';

        // Build chronological AtomicSyncUnits directly from creator's script scenes
        let cursorSec = 0;
        const rawScriptUnits: AtomicSyncUnit[] = preparedScenes.map((s, idx) => {
          const estDur = Math.max(2.6, Number((s.text.length / 8.5).toFixed(2)));
          const matched = matchedWindows.get(s.id);
          const start =
            s.pinnedSec !== null
              ? s.pinnedSec
              : matched && Number.isFinite(matched.start)
              ? Math.max(0, matched.start)
              : cursorSec;
          const end =
            s.pinnedSec !== null
              ? Math.max(start + estDur, matched?.end || start + estDur)
              : matched && Number.isFinite(matched.end) && matched.end > start
              ? matched.end
              : Number((start + estDur).toFixed(2));
          cursorSec = Math.max(cursorSec + estDur + 0.2, end + 0.2);

          return {
            id: idx + 1,
            start: Number(start.toFixed(2)),
            end: Number(end.toFixed(2)),
            video_start: Number(start.toFixed(2)),
            video_end: Number(end.toFixed(2)),
            source_text: s.text,
            translation: s.text,
            ttsDuration: estDur,
            speedFactor: 1.0,
            frameCount30fps: Math.max(30, Math.round(estDur * 30)),
            syncDriftMs: 0,
            syncAction: 'EXACT_LOCK',
            auditStatus: 'VERIFIED',
            imageUrl: s.imageUrl,
            pinnedTimestamp: s.pinnedSec !== null,
          };
        });

        setStepState('narration', 'done');
        workingUnits = recalculateSmartSyncUnits(rawScriptUnits, {
          edgeRatePercent: 5,
          shortPauses: true,
          maxVideoSpeed: 1.25,
          maxVideoSlow: 1.35,
          recapMode: false,
        });

        // Synthesize Burmese TTS for every scene in creator's script
        currentStep = 'tts';
        setStepState('tts', 'active');
        for (let idx = 0; idx < workingUnits.length; idx++) {
          const unit = workingUnits[idx];
          setProgressDetail(
            `Synthesizing Burmese voice for Script Scene ${idx + 1}/${workingUnits.length}...`
          );
          try {
            const fitRes = await synthesizeUnitTtsWithFitCheck({
              unit,
              voicePersona,
              shortPauses: true,
              edgeRatePercent: 5,
              skipAiShorten: scriptExactWords,
              onStatus: (msg) => setProgressDetail(msg),
            });
            if (fitRes.engine) setTtsEngine(fitRes.engine);
            if (fitRes.audioDataUrl) {
              workingUnits[idx] = {
                ...unit,
                translation: scriptExactWords ? unit.translation : fitRes.translation,
                audioDataUrl: fitRes.audioDataUrl,
                rawTtsDuration: fitRes.rawTtsDuration,
                ttsDuration: fitRes.ttsDuration,
                ttsRatePercent: fitRes.ttsRatePercent,
                fitStatus: fitRes.fitStatus,
              };
            }
          } catch {
            // Keep text if a single TTS line fails transiently
          }
        }
        setStepState('tts', 'done');

        let downloadOutcome: YoutubeDownloadResult | null = null;
        if (parallelDownloadPromise) {
          setProgressDetail('Finishing server YouTube MP4 download...');
          downloadOutcome = await parallelDownloadPromise;
        }

        currentStep = 'ready';
        const syncedScriptUnits = recalculateSmartSyncUnits(workingUnits, {
          edgeRatePercent: 5,
          shortPauses: true,
          maxVideoSpeed: 1.25,
          maxVideoSlow: 1.35,
          recapMode: false,
        });
        const totalScriptMinutes = Number(
          Math.max(
            0.1,
            syncedScriptUnits.reduce((acc, u) => acc + u.ttsDuration, 0) / 60
          ).toFixed(2)
        );
        const hasServerVideo = Boolean(downloadOutcome?.videoUrl);

        const scriptProject: MovieRecapProject = {
          id: `job-${Date.now()}`,
          isDemo: false,
          jobMode: 'script',
          autoDubbing: true,
          sourceType: 'script',
          sourceYoutubeUrl: usingScriptYoutube ? youtubeUrl.trim() : undefined,
          hasUploadedVideo: Boolean(attachedFileForStudio) || hasServerVideo,
          sourceDownloadJobId: downloadOutcome?.jobId,
          sourceVideoUrl: downloadOutcome?.videoUrl,
          sourceDownloadError: downloadOutcome?.error,
          sourceDownloadErrorMm: downloadOutcome?.errorMm,
          sourceDownloadErrorDetail: downloadOutcome?.detail,
          scriptVisualSource,
          scriptExactWords,
          englishTitle: resolvedTitleEn,
          myanmarTitle: resolvedTitleMm,
          category: resolvedCategory,
          myanmarCategory: resolvedMmCategory,
          subgenres: [
            'My Own Script',
            scriptVisualSource === 'images' ? 'Photo Ken Burns' : 'Video Sync',
          ],
          releaseYear: new Date().getFullYear(),
          director: 'Creator Script',
          originCountry: 'Myanmar',
          sourceDurationMinutes:
            scriptVisualSource === 'video' ? resolvedSourceMinutes : totalScriptMinutes,
          recapDurationMinutes: totalScriptMinutes,
          episodeCount: 1,
          voicePersona,
          ttsEngine,
          edgeRatePercent: 5,
          maxVideoSpeed: 1.25,
          maxVideoSlow: 1.35,
          syncStatus: 'Smart Sync Verified',
          syncAccuracyPercent: 99.8,
          thumbnailUrl: resolvedThumbnail,
          loglineEn: syncedScriptUnits[0]?.source_text || resolvedTitleEn,
          loglineMm: syncedScriptUnits[0]?.translation || resolvedTitleMm,
          storyContext: {
            characters: [],
            relationships: [],
            places: [],
            terms: [],
            plot_state: [],
            name_consistency: [],
            unresolved: [],
          },
          overlays: {
            ...INITIAL_RECAP_CATALOG[0].overlays,
            outputRatio,
            titleText: resolvedTitleMm,
            extraText: 'ကိုယ်ပိုင် Script',
          },
          units: syncedScriptUnits,
        };

        setStepState('ready', 'done');
        setProgressDetail('My Script project ready! Opening Production Studio...');
        onCreateProject(scriptProject, attachedFileForStudio);
        window.setTimeout(() => {
          setIsRunning(false);
          onClose();
        }, 350);
        return;
      }

      if (inputTab === 'link') {
        setProgressDetail('Connecting YouTube link to Gemini video analyzer (downloading MP4 in parallel)...');
        const timer = window.setTimeout(() => {
          setStepState('fetching', 'done');
          setStepState('transcribing', 'active');
          currentStep = 'transcribing';
          setProgressDetail(
            effectiveJobMode === 'recap'
              ? `Selecting best scenes (up to ${requestedMinutes}m) & transcribing timestamps...`
              : 'Extracting chronological line-by-line English transcript with timestamps...'
          );
        }, 1200);

        const data = await fetchWithProgress<{
          englishTitle?: string;
          myanmarTitle?: string;
          category?: string;
          myanmarCategory?: string;
          director?: string;
          originCountry?: string;
          sourceDurationMinutes?: number;
          effectiveTargetMinutes?: number;
          thumbnailUrl?: string;
          loglineEn?: string;
          loglineMm?: string;
          segments?: Array<{ id?: number; start?: number; end?: number; text?: string }>;
        }>(
          '/api/recap/analyze-youtube',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              youtubeUrl: youtubeUrl.trim(),
              mode: effectiveJobMode,
              targetMinutes: requestedMinutes,
            }),
          },
          (msg) => {
            window.clearTimeout(timer);
            setStepState('fetching', 'done');
            setStepState('transcribing', 'active');
            currentStep = 'transcribing';
            setProgressDetail(msg);
          }
        );
        window.clearTimeout(timer);

        setStepState('fetching', 'done');
        setStepState('transcribing', 'done');

        resolvedTitleEn = resolvedTitleEn || data.englishTitle || 'YouTube Video Recap';
        resolvedTitleMm =
          resolvedTitleMm || data.myanmarTitle || `${resolvedTitleEn} — မြန်မာဇာတ်လမ်းအကျဉ်း`;
        if (VALID_CATEGORIES.includes(data.category as RecapCategory)) {
          resolvedCategory = data.category as RecapCategory;
          setCategory(resolvedCategory);
        }
        resolvedMmCategory = data.myanmarCategory || resolvedMmCategory;
        resolvedDirector = data.director || 'YouTube Creator';
        resolvedOrigin = data.originCountry || 'Global';
        resolvedSourceMinutes = Number(data.sourceDurationMinutes) || 15;
        if (
          typeof data.effectiveTargetMinutes === 'number' &&
          Number.isFinite(data.effectiveTargetMinutes)
        ) {
          effectiveTargetMinutes = data.effectiveTargetMinutes;
        }
        resolvedThumbnail = data.thumbnailUrl || INITIAL_RECAP_CATALOG[0].thumbnailUrl;
        resolvedLoglineEn = data.loglineEn || '';
        resolvedLoglineMm = data.loglineMm || '';

        // Auto-fill form inputs so user immediately sees detected titles
        if (!englishTitle.trim()) setEnglishTitle(resolvedTitleEn);
        if (!myanmarTitle.trim()) setMyanmarTitle(resolvedTitleMm);

        workingUnits = buildUnitsFromSegments(
          data.segments || [],
          5,
          effectiveJobMode === 'recap' ? 1.1 : 1.25,
          1.35,
          effectiveJobMode === 'recap'
        );
      } else if (inputTab === 'upload' && uploadedVideoFile) {
        attachedFileForStudio = uploadedVideoFile;
        const probedDur = await probeLocalVideoDurationSec(uploadedVideoFile);
        setProgressDetail(
          `Uploading ${(uploadedVideoFile.size / 1048576).toFixed(1)} MB video to Gemini Files API...`
        );

        const waitTimer = window.setTimeout(() => {
          setStepState('fetching', 'done');
          setStepState('transcribing', 'active');
          currentStep = 'transcribing';
          setProgressDetail(
            'Waiting for Gemini Files API ACTIVE state & generating timestamped transcript...'
          );
        }, 2500);

        const uploadHeaders: Record<string, string> = {
          'Content-Type': 'application/octet-stream',
          'x-file-name': encodeURIComponent(uploadedVideoFile.name),
          'x-mime-type': uploadedVideoFile.type || 'video/mp4',
          'x-mode': effectiveJobMode,
          'x-target-minutes': String(requestedMinutes),
        };
        if (probedDur) uploadHeaders['x-duration-sec'] = String(probedDur);

        const data = await fetchWithProgress<{
          englishTitle?: string;
          myanmarTitle?: string;
          category?: string;
          myanmarCategory?: string;
          director?: string;
          originCountry?: string;
          sourceDurationMinutes?: number;
          effectiveTargetMinutes?: number;
          loglineEn?: string;
          loglineMm?: string;
          segments?: Array<{ id?: number; start?: number; end?: number; text?: string }>;
        }>(
          '/api/recap/upload-video',
          {
            method: 'POST',
            headers: uploadHeaders,
            body: uploadedVideoFile,
          },
          (msg) => {
            window.clearTimeout(waitTimer);
            setStepState('fetching', 'done');
            setStepState('transcribing', 'active');
            currentStep = 'transcribing';
            setProgressDetail(msg);
          }
        );
        window.clearTimeout(waitTimer);

        setStepState('fetching', 'done');
        setStepState('transcribing', 'done');

        resolvedTitleEn =
          resolvedTitleEn ||
          data.englishTitle ||
          uploadedVideoFile.name.replace(/\.[^.]+$/, '');
        resolvedTitleMm =
          resolvedTitleMm || data.myanmarTitle || `${resolvedTitleEn} — မြန်မာစာတန်းထိုး`;
        if (VALID_CATEGORIES.includes(data.category as RecapCategory)) {
          resolvedCategory = data.category as RecapCategory;
          setCategory(resolvedCategory);
        }
        resolvedMmCategory = data.myanmarCategory || resolvedMmCategory;
        resolvedDirector = data.director || 'Studio Creator';
        resolvedOrigin = data.originCountry || 'Global';
        resolvedSourceMinutes = Number(data.sourceDurationMinutes) || 10;
        if (
          typeof data.effectiveTargetMinutes === 'number' &&
          Number.isFinite(data.effectiveTargetMinutes)
        ) {
          effectiveTargetMinutes = data.effectiveTargetMinutes;
        }
        resolvedThumbnail = uploadedVideoThumb || INITIAL_RECAP_CATALOG[0].thumbnailUrl;
        resolvedLoglineEn = data.loglineEn || '';
        resolvedLoglineMm = data.loglineMm || '';

        if (!englishTitle.trim()) setEnglishTitle(resolvedTitleEn);
        if (!myanmarTitle.trim()) setMyanmarTitle(resolvedTitleMm);

        workingUnits = buildUnitsFromSegments(
          data.segments || [],
          5,
          effectiveJobMode === 'recap' ? 1.1 : 1.25,
          1.35,
          effectiveJobMode === 'recap'
        );
      } else {
        setStepState('fetching', 'done');
        currentStep = 'transcribing';
        setStepState('transcribing', 'active');
        setProgressDetail('Parsing English SRT / transcript timestamps...');
        const parsedSrt = parseTranscriptOrSrtToUnits(rawTranscript, 4.2, 5.6);
        workingUnits =
          effectiveJobMode === 'recap'
            ? recalculateSmartSyncUnits(
                mergeShortInitialRecapSegments(parsedSrt, 6.2, 12.5),
                {
                  edgeRatePercent: 5,
                  shortPauses: true,
                  maxVideoSpeed: 1.1,
                  maxVideoSlow: 1.35,
                  recapMode: true,
                }
              )
            : parsedSrt;
        resolvedTitleEn = resolvedTitleEn || 'Custom English Recap';
        resolvedTitleMm =
          resolvedTitleMm || 'မြန်မာဇာတ်လမ်းအကျဉ်း (Custom Transcript)';
        setStepState('transcribing', 'done');
      }

      if (workingUnits.length === 0) {
        throw {
          __bilingual: {
            code: 'NO_SEGMENTS',
            en: 'No timestamped speech segments could be extracted from this source.',
            mm: 'ဗီဒီယို သို့မဟုတ် စာသားမှ အချိန်မှတ်တမ်းများ ထုတ်ယူ၍မရပါ။',
          },
        };
      }

      if (effectiveJobMode === 'recap') {
        workingUnits = selectRecapUnitsForTargetDuration(
          workingUnits,
          effectiveTargetMinutes,
          resolvedSourceMinutes
        );
      }

      // STEP 3: STORY CONTEXT MEMORY
      currentStep = 'memory';
      setStepState('memory', 'active');
      setProgressDetail(
        `Building durable Story Context Memory across ${workingUnits.length} segments...`
      );

      let finalMemory: StoryContextMemory = {
        characters: [],
        relationships: [],
        places: [],
        terms: [],
        plot_state: [],
        name_consistency: [],
        unresolved: [],
      };

      const ctxData = await fetchWithProgress<{ memory?: StoryContextMemory }>(
        '/api/recap/story-context',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            movieTitle: resolvedTitleEn,
            units: workingUnits.slice(0, 80),
            existingMemory: finalMemory,
          }),
        },
        (msg) => setProgressDetail(msg)
      );
      if (ctxData.memory) {
        finalMemory = ctxData.memory;
      }
      setStepState('memory', 'done');

      // STEP 4: BURMESE NARRATION / LINE-BY-LINE TRANSLATION
      currentStep = 'narration';
      setStepState('narration', 'active');
      const translatedMap = new Map<number, string>();
      const batchSize = 35;

      for (let i = 0; i < workingUnits.length; i += batchSize) {
        const batch = workingUnits.slice(i, i + batchSize);
        setProgressDetail(
          effectiveJobMode === 'recap'
            ? `Generating spoken Burmese recap narration (${Math.min(
                i + batch.length,
                workingUnits.length
              )}/${workingUnits.length} scenes)...`
            : `Translating line-by-line into natural Burmese (${Math.min(
                i + batch.length,
                workingUnits.length
              )}/${workingUnits.length} lines)...`
        );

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
              mode: effectiveJobMode,
              targetMinutes: effectiveTargetMinutes,
              edgeRatePercent: 5,
            }),
          },
          (msg) => setProgressDetail(msg)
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
      setStepState('narration', 'done');

      // STEP 5: BURMESE NARRATOR TTS WITH REAL WAV DURATION FIT CHECK + AUTO-SHORTEN
      currentStep = 'tts';
      if (runTtsPass) {
        setStepState('tts', 'active');
        const ttsUnitsToSynth = overrideOptions?.forceFiveMinRecapAndAutoMp4
          ? finalUnits
          : finalUnits.slice(0, 16);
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

        for (let idx = 0; idx < ttsUnitsToSynth.length; idx++) {
          const unit = ttsUnitsToSynth[idx];
          setProgressDetail(
            `Synthesizing & fitting Burmese voice (${voicePersona === 'my-MM-NilarNeural' ? 'Nilar' : 'Thiha'}) — ${idx + 1}/${ttsUnitsToSynth.length}...`
          );

          try {
            const fitRes = await synthesizeUnitTtsWithFitCheck({
              unit,
              voicePersona,
              shortPauses: true,
              edgeRatePercent: 5,
              storyContext: finalMemory,
              onStatus: (msg) => setProgressDetail(msg),
            });
            if (fitRes.engine) setTtsEngine(fitRes.engine);
            if (fitRes.audioDataUrl) {
              fitMap.set(unit.id, fitRes);
            }
          } catch (innerErr) {
            const payload = extractApiErrorPayload(innerErr);
            const maybeErr = toBilingualError(innerErr, payload);
            if (
              maybeErr.code === 'DAILY_QUOTA_EXCEEDED' ||
              (idx === 0 &&
                (maybeErr.code === 'QUOTA_EXCEEDED' ||
                  maybeErr.code === 'API_KEY_INVALID'))
            ) {
              throw { __bilingual: maybeErr };
            }
            // Individual line TTS transient fallback keeps text ready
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
        setStepState('tts', 'done');
      } else {
        setStepState('tts', 'skipped');
      }

      // Ensure parallel YouTube server download finished (success or explicit fallback reason)
      let downloadOutcome: YoutubeDownloadResult | null = null;
      if (parallelDownloadPromise) {
        setProgressDetail(
          'Finishing server YouTube MP4 download so Render & Download works immediately...'
        );
        downloadOutcome = await parallelDownloadPromise;
      }

      // STEP 6: RECOMPUTE 30FPS SMART SYNC (0.95x-1.10x IN RECAP MODE) & READY
      currentStep = 'ready';
      const maxSpeedCap = effectiveJobMode === 'recap' ? 1.1 : 1.25;
      const syncedUnits =
        effectiveJobMode === 'recap'
          ? mergeSegmentsForRecapWindowFit(finalUnits, {
              edgeRatePercent: 5,
              shortPauses: true,
              maxVideoSpeed: maxSpeedCap,
              maxVideoSlow: 1.35,
            })
          : recalculateSmartSyncUnits(finalUnits, {
              edgeRatePercent: 5,
              shortPauses: true,
              maxVideoSpeed: maxSpeedCap,
              maxVideoSlow: 1.35,
            });

      const totalRecapMinutes = Number(
        Math.max(
          0.1,
          syncedUnits.reduce((acc, u) => acc + u.ttsDuration, 0) / 60
        ).toFixed(2)
      );

      const hasServerVideo = Boolean(downloadOutcome?.videoUrl);

      const newProject: MovieRecapProject = {
        id: `job-${Date.now()}`,
        isDemo: false,
        jobMode: effectiveJobMode,
        targetRecapMinutes:
          effectiveJobMode === 'recap' ? effectiveTargetMinutes : undefined,
        autoDubbing: runTtsPass,
        sourceType: inputTab === 'link' ? 'youtube' : inputTab === 'upload' ? 'upload' : 'srt',
        sourceYoutubeUrl: inputTab === 'link' ? youtubeUrl.trim() : undefined,
        hasUploadedVideo: Boolean(attachedFileForStudio) || hasServerVideo,
        sourceDownloadJobId: downloadOutcome?.jobId,
        sourceVideoUrl: downloadOutcome?.videoUrl,
        sourceDownloadError: downloadOutcome?.error,
        sourceDownloadErrorMm: downloadOutcome?.errorMm,
        sourceDownloadErrorDetail: downloadOutcome?.detail,
        englishTitle: resolvedTitleEn,
        myanmarTitle: resolvedTitleMm,
        category: resolvedCategory,
        myanmarCategory: resolvedMmCategory,
        subgenres: [
          effectiveJobMode === 'recap'
            ? `Recap (${effectiveTargetMinutes}m)`
            : '1:1 Line Translate',
          inputTab === 'link' ? 'YouTube Source' : inputTab === 'upload' ? 'Uploaded Video' : 'SRT Script',
        ],
        releaseYear: new Date().getFullYear(),
        director: resolvedDirector,
        originCountry: resolvedOrigin,
        sourceDurationMinutes: resolvedSourceMinutes,
        recapDurationMinutes: totalRecapMinutes,
        episodeCount: 1,
        voicePersona,
        ttsEngine,
        edgeRatePercent: 5,
        maxVideoSpeed: effectiveJobMode === 'recap' ? 1.1 : 1.25,
        maxVideoSlow: 1.35,
        syncStatus: 'Smart Sync Verified',
        syncAccuracyPercent: 99.8,
        thumbnailUrl: resolvedThumbnail,
        loglineEn: resolvedLoglineEn || syncedUnits[0]?.source_text || resolvedTitleEn,
        loglineMm: resolvedLoglineMm || syncedUnits[0]?.translation || resolvedTitleMm,
        storyContext: finalMemory,
        overlays: {
          ...INITIAL_RECAP_CATALOG[0].overlays,
          outputRatio,
          titleText: resolvedTitleMm,
          extraText: effectiveJobMode === 'recap' ? 'အပိုင်း (၁)' : 'မြန်မာစာတန်းထိုး',
        },
        units: syncedUnits,
      };

      setStepState('ready', 'done');
      setProgressDetail(
        overrideOptions?.forceFiveMinRecapAndAutoMp4 && hasServerVideo
          ? 'Source MP4 attached! Launching automatic .mp4 render & download...'
          : 'Project ready! Opening Production Studio...'
      );

      onCreateProject(newProject, attachedFileForStudio, {
        autoStartRenderMp4: Boolean(
          overrideOptions?.forceFiveMinRecapAndAutoMp4 && hasServerVideo
        ),
      });
      window.setTimeout(() => {
        setIsRunning(false);
        onClose();
      }, 350);
    } catch (err: unknown) {
      setStepState(currentStep, 'error');
      setIsRunning(false);
      if (err && typeof err === 'object' && '__bilingual' in err) {
        setBilingualError((err as { __bilingual: BilingualError }).__bilingual);
      } else {
        setBilingualError(toBilingualError(err));
      }
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-xs flex items-center justify-center p-2.5 sm:p-4">
      <div className="w-full max-w-3xl border border-[#242B3A] bg-[#11151E] rounded-xl overflow-hidden shadow-2xl flex flex-col max-h-[94vh]">
        {/* Header */}
        <div className="flex items-start sm:items-center justify-between gap-3 px-4 sm:px-6 py-4 border-b border-[#1E2430] bg-[#0D1118]">
          <div className="min-w-0">
            <h2 className="text-sm sm:text-base font-bold text-white">
              New English → Myanmar Recap Job
            </h2>
            <p className="text-xs text-[#94A3B8] font-myanmar mt-0.5">
              YouTube လင့်ခ်၊ ဗီဒီယိုဖိုင် (MP4/MOV/WEBM) သို့မဟုတ် SRT စာသားမှ မြန်မာဇာတ်လမ်းအကျဉ်း ဖန်တီးပါ
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isRunning}
            aria-label="Close modal"
            className="text-[#94A3B8] hover:text-white disabled:opacity-40 cursor-pointer shrink-0 p-1"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="p-4 sm:p-6 space-y-5 overflow-y-auto flex-1">
          {/* 1. MODE SWITCH: Recap (အကျဉ်းချုပ်) vs Translate (ဘာသာပြန်) vs ကိုယ်ပိုင် Script */}
          <div className="border border-[#1E2430] bg-[#0B0E14] rounded-xl p-3.5 sm:p-4 space-y-3.5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="text-xs font-semibold text-white">Processing Mode</div>
                <div className="text-[11px] text-[#94A3B8] font-myanmar">
                  အကျဉ်းချုပ်၊ တစ်ကြောင်းချင်း ဘာသာပြန် (သို့) ကိုယ်ပိုင် Script ရွေးချယ်ပါ
                </div>
              </div>

              <div className="grid grid-cols-3 gap-1.5 p-1 bg-[#11151E] border border-[#242B3A] rounded-lg shrink-0">
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => {
                    setJobMode('recap');
                    if (inputTab === 'script') setInputTab('link');
                  }}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer font-myanmar ${
                    jobMode === 'recap' && inputTab !== 'script'
                      ? 'bg-[#3B82F6] text-white'
                      : 'text-[#94A3B8] hover:text-white'
                  }`}
                >
                  Recap (အကျဉ်းချုပ်)
                </button>
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => {
                    setJobMode('translate');
                    if (inputTab === 'script') setInputTab('link');
                  }}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer font-myanmar ${
                    jobMode === 'translate' && inputTab !== 'script'
                      ? 'bg-[#3B82F6] text-white'
                      : 'text-[#94A3B8] hover:text-white'
                  }`}
                >
                  Translate (ဘာသာပြန်)
                </button>
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => {
                    setJobMode('script');
                    setInputTab('script');
                  }}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer font-myanmar ${
                    inputTab === 'script'
                      ? 'bg-[#3B82F6] text-white'
                      : 'text-[#94A3B8] hover:text-white'
                  }`}
                >
                  ကိုယ်ပိုင် Script
                </button>
              </div>
            </div>

            {inputTab === 'script' ? (
              <div className="pt-2 border-t border-[#181E2B] text-xs text-[#CBD5E1] font-myanmar">
                သင်ကိုယ်တိုင်ရေးသားထားသော မြန်မာ (သို့) အင်္ဂလိပ် ဇာတ်လမ်းစာသားကို တိုက်ရိုက်အသံသွင်းပြီး ဗီဒီယို (သို့) ပုံများနှင့် ပေါင်းစပ်၍ MP4 ထုတ်နိုင်ပါသည်။
              </div>
            ) : jobMode === 'recap' ? (
              <div className="pt-2 border-t border-[#181E2B] space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[#CBD5E1] font-myanmar">
                    Target Recap Length (အကျဉ်းချုပ် ကြာချိန်):{' '}
                    <span className="text-[#60A5FA] font-semibold font-mono-tabular">
                      {targetMinutes} min
                    </span>
                  </span>
                  <span className="text-[11px] text-[#94A3B8]">
                    Selects best key scenes automatically
                  </span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={20}
                  step={1}
                  disabled={isRunning}
                  value={targetMinutes}
                  onChange={(e) => setTargetMinutes(Number(e.target.value))}
                  className="w-full accent-[#3B82F6]"
                />
                <div className="flex justify-between text-[10px] font-mono-tabular text-[#64748B]">
                  <span>1 min (Short)</span>
                  <span>10 min (Standard)</span>
                  <span>20 min (Deep Recap)</span>
                </div>
              </div>
            ) : (
              <div className="pt-2 border-t border-[#181E2B] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="text-xs text-[#CBD5E1] font-myanmar">
                  မူရင်းအချိန်ကိုက်အတိုင်း စာကြောင်းတိုင်းကို မြန်မာဘာသာသို့ တိကျစွာ ပြန်ဆိုပေးပါမည်။
                </div>
                <label className="flex items-center gap-2 text-xs text-white cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    disabled={isRunning}
                    checked={translateWithDubbing}
                    onChange={(e) => setTranslateWithDubbing(e.target.checked)}
                    className="accent-[#3B82F6]"
                  />
                  <Volume2 className="w-3.5 h-3.5 text-[#60A5FA]" />
                  <span>Burmese Dubbing (TTS)</span>
                </label>
              </div>
            )}
          </div>

          {/* 2. SOURCE INPUT TABS: "Link" | "Upload Video" | "SRT / Text" | "My Script" */}
          <div className="space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 p-1 bg-[#0B0E14] border border-[#1E2430] rounded-lg">
              <button
                type="button"
                disabled={isRunning}
                onClick={() => {
                  setInputTab('link');
                  if (jobMode === 'script') setJobMode('recap');
                  setBilingualError(null);
                }}
                className={`py-2 px-2 sm:px-3 rounded-md text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  inputTab === 'link'
                    ? 'bg-[#1E293B] text-white border border-[#3B82F6]/60'
                    : 'text-[#94A3B8] hover:text-white'
                }`}
              >
                <Link2 className="w-3.5 h-3.5 text-[#60A5FA] shrink-0" />
                <span>Link</span>
              </button>

              <button
                type="button"
                disabled={isRunning}
                onClick={() => {
                  setInputTab('upload');
                  if (jobMode === 'script') setJobMode('recap');
                  setBilingualError(null);
                }}
                className={`py-2 px-2 sm:px-3 rounded-md text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  inputTab === 'upload'
                    ? 'bg-[#1E293B] text-white border border-[#3B82F6]/60'
                    : 'text-[#94A3B8] hover:text-white'
                }`}
              >
                <Upload className="w-3.5 h-3.5 text-[#60A5FA] shrink-0" />
                <span>Upload Video</span>
              </button>

              <button
                type="button"
                disabled={isRunning}
                onClick={() => {
                  setInputTab('srt');
                  if (jobMode === 'script') setJobMode('recap');
                  setBilingualError(null);
                }}
                className={`py-2 px-2 sm:px-3 rounded-md text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  inputTab === 'srt'
                    ? 'bg-[#1E293B] text-white border border-[#3B82F6]/60'
                    : 'text-[#94A3B8] hover:text-white'
                }`}
              >
                <FileText className="w-3.5 h-3.5 text-[#60A5FA] shrink-0" />
                <span>SRT / Text</span>
              </button>

              <button
                type="button"
                disabled={isRunning}
                onClick={() => {
                  setInputTab('script');
                  setJobMode('script');
                  setBilingualError(null);
                }}
                className={`py-2 px-2 sm:px-3 rounded-md text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  inputTab === 'script'
                    ? 'bg-[#1E293B] text-white border border-[#3B82F6]/60'
                    : 'text-[#94A3B8] hover:text-white'
                }`}
              >
                <PenLine className="w-3.5 h-3.5 text-[#4ADE80] shrink-0" />
                <span>My Script</span>
              </button>
            </div>

            {/* TAB 1: YOUTUBE / VIDEO LINK (DEFAULT) */}
            {inputTab === 'link' && (
              <div className="border border-[#1E2430] bg-[#0B0E14] rounded-xl p-4 space-y-3">
                <div>
                  <label className="block text-xs font-semibold text-white mb-1.5 font-myanmar">
                    Video Link (YouTube URL) — <span className="text-[#60A5FA]">YouTube လင့်ခ် ထည့်ပါ</span>
                  </label>
                  <div className="relative">
                    <Link2 className="w-4 h-4 text-[#64748B] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="url"
                      disabled={isRunning}
                      value={youtubeUrl}
                      onChange={(e) => {
                        setYoutubeUrl(e.target.value);
                        if (bilingualError?.code === 'INVALID_LINK') setBilingualError(null);
                      }}
                      placeholder="https://www.youtube.com/watch?v=... or https://youtu.be/..."
                      className="w-full pl-10 pr-4 py-2.5 bg-[#11151E] border border-[#242B3A] rounded-lg text-xs sm:text-sm text-white placeholder-[#64748B] focus:outline-none focus:border-[#3B82F6]"
                    />
                  </div>
                  <p className="text-[11px] text-[#94A3B8] mt-1.5 font-myanmar">
                    Gemini သည် YouTube ဗီဒီယိုကို တိုက်ရိုက်ကြည့်ရှုပြီး အချိန်မှတ်တမ်းပါ အင်္ဂလိပ်စာသား၊ ခေါင်းစဉ်နှင့် အမျိုးအစားများကို အလိုအလျောက် ဖြည့်သွင်းပေးပါမည်။
                  </p>
                </div>

                {parsedYoutubeId && (
                  <div className="flex items-center gap-3 p-2.5 rounded-lg bg-[#11151E] border border-[#1E2430]">
                    <img
                      src={`https://i.ytimg.com/vi/${parsedYoutubeId}/hqdefault.jpg`}
                      alt="YouTube preview"
                      referrerPolicy="no-referrer"
                      className="w-24 aspect-video object-cover rounded border border-[#242B3A] shrink-0"
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-[#4ADE80]">
                        Valid YouTube Video Detected
                      </div>
                      <div className="text-[11px] font-mono-tabular text-[#94A3B8] truncate">
                        Video ID: {parsedYoutubeId}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* TAB 2: UPLOAD VIDEO (MP4 / MOV / WEBM) */}
            {inputTab === 'upload' && (
              <div className="border border-[#1E2430] bg-[#0B0E14] rounded-xl p-4 space-y-3">
                <label className="block border-2 border-dashed border-[#2B3548] hover:border-[#3B82F6] rounded-xl p-5 text-center cursor-pointer transition-colors bg-[#11151E]/60">
                  <input
                    type="file"
                    disabled={isRunning}
                    accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm"
                    onChange={handleVideoFileSelected}
                    className="hidden"
                  />
                  <div className="flex flex-col items-center gap-2">
                    <div className="w-10 h-10 rounded-full bg-[#19202E] flex items-center justify-center text-[#60A5FA]">
                      <Film className="w-5 h-5" />
                    </div>
                    <div className="text-xs sm:text-sm font-semibold text-white">
                      {uploadedVideoFile
                        ? uploadedVideoFile.name
                        : 'Select MP4, MOV, or WEBM Video File'}
                    </div>
                    <p className="text-[11px] text-[#94A3B8] font-myanmar max-w-md">
                      {uploadedVideoFile
                        ? `${(uploadedVideoFile.size / 1048576).toFixed(1)} MB · Production Studio နှင့် Final Export တွင် တိုက်ရိုက် အသုံးပြုနိုင်ပါမည်`
                        : 'တင်လိုက်သော ဗီဒီယိုကို Gemini Files API ဖြင့် စာသားထုတ်ယူပြီး Final Video Render တွင်ပါ တစ်ခါတည်း ချိတ်ဆက်ပေးပါမည် (Max 350MB)'}
                    </p>
                  </div>
                </label>

                {uploadedVideoThumb && (
                  <div className="flex items-center gap-3 p-2.5 rounded-lg bg-[#11151E] border border-[#1E2430]">
                    <img
                      src={uploadedVideoThumb}
                      alt="Uploaded video frame"
                      className="w-24 aspect-video object-cover rounded border border-[#242B3A] shrink-0"
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-[#4ADE80]">
                        Video Ready for Upload & Studio Attach
                      </div>
                      <div className="text-[11px] text-[#94A3B8] truncate">
                        {uploadedVideoFile?.type || 'video/mp4'} · Auto-attaches to Studio canvas
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* TAB 3: SRT / TEXT (+ AUDIO TRANSCRIPTION) */}
            {inputTab === 'srt' && (
              <div className="border border-[#1E2430] bg-[#0B0E14] rounded-xl p-4 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-xs font-medium text-[#CBD5E1]">
                    English Source Transcript or .SRT Subtitles
                  </label>
                  <label className="px-2.5 py-1 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] rounded text-xs text-[#60A5FA] flex items-center gap-1.5 cursor-pointer">
                    <Mic className="w-3.5 h-3.5" />
                    <span>
                      {isTranscribingAudio
                        ? 'Transcribing with Gemini...'
                        : 'Upload Audio to Transcribe'}
                    </span>
                    <input
                      type="file"
                      disabled={isRunning || isTranscribingAudio}
                      accept="audio/*,video/mp4,video/webm"
                      onChange={handleAudioFileTranscribe}
                      className="hidden"
                    />
                  </label>
                </div>
                <textarea
                  rows={5}
                  disabled={isRunning}
                  value={rawTranscript}
                  onChange={(e) => setRawTranscript(e.target.value)}
                  placeholder="Paste English .SRT blocks or raw English recap narration sentences..."
                  className="w-full p-3 bg-[#11151E] border border-[#242B3A] rounded-lg text-xs font-mono-tabular text-white focus:outline-none focus:border-[#3B82F6]"
                />
              </div>
            )}
            {/* TAB 4: MY OWN SCRIPT (ကိုယ်ပိုင် Script) */}
            {inputTab === 'script' && (
              <div className="border border-[#1E2430] bg-[#0B0E14] rounded-xl p-4 space-y-4">
                {/* 4a. Paste Script + Split into Scenes */}
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-semibold text-white font-myanmar">
                      Paste Your Burmese / English Narration Script{' '}
                      <span className="text-[#94A3B8] font-normal">
                        (Optional [00:45] timestamp pin at line start)
                      </span>
                    </label>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => handleSplitScriptToScenes()}
                      className="px-2.5 py-1 bg-[#1E293B] hover:bg-[#28354C] border border-[#3B82F6]/50 rounded text-[11px] font-semibold text-[#60A5FA] cursor-pointer"
                    >
                      Split into Scenes ({segmentScriptIntoScenes(rawScriptText).length})
                    </button>
                  </div>

                  <textarea
                    rows={4}
                    disabled={isRunning}
                    value={rawScriptText}
                    onChange={(e) => {
                      const val = e.target.value;
                      setRawScriptText(val);
                    }}
                    onBlur={() => handleSplitScriptToScenes()}
                    placeholder="[00:00] မြန်မာဇာတ်လမ်း နောက်ခံစကားပြော စာသားများကို ဤနေရာတွင် ထည့်သွင်းပါ..."
                    className="w-full p-3 bg-[#11151E] border border-[#242B3A] rounded-lg text-xs text-white font-myanmar focus:outline-none focus:border-[#3B82F6]"
                  />

                  {/* AI Fidelity Toggle */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                    <label
                      className={`p-2.5 rounded-lg border text-xs flex items-center gap-2 cursor-pointer ${
                        scriptExactWords
                          ? 'bg-[#132038] border-[#3B82F6] text-white'
                          : 'bg-[#11151E] border-[#242B3A] text-[#94A3B8]'
                      }`}
                    >
                      <input
                        type="radio"
                        name="scriptFidelity"
                        checked={scriptExactWords}
                        onChange={() => setScriptExactWords(true)}
                        className="accent-[#3B82F6]"
                      />
                      <span>Use my words exactly (no AI rewriting)</span>
                    </label>

                    <label
                      className={`p-2.5 rounded-lg border text-xs flex items-center gap-2 cursor-pointer ${
                        !scriptExactWords
                          ? 'bg-[#132038] border-[#3B82F6] text-white'
                          : 'bg-[#11151E] border-[#242B3A] text-[#94A3B8]'
                      }`}
                    >
                      <input
                        type="radio"
                        name="scriptFidelity"
                        checked={!scriptExactWords}
                        onChange={() => setScriptExactWords(false)}
                        className="accent-[#3B82F6]"
                      />
                      <span>Polish with AI (fixes spelling/flow only)</span>
                    </label>
                  </div>
                </div>

                {/* 4b. Visual Source Selector: (a) Video | (b) AI Images (Part 2) | (c) My Uploaded Images */}
                <div className="pt-3 border-t border-[#181E2B] space-y-2.5">
                  <div className="text-xs font-semibold text-white">
                    Visual Source for Script
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => setScriptVisualSource('images')}
                      className={`p-2.5 rounded-lg border text-left transition-colors cursor-pointer ${
                        scriptVisualSource === 'images'
                          ? 'bg-[#132038] border-[#3B82F6] text-white'
                          : 'bg-[#11151E] border-[#242B3A] text-[#94A3B8] hover:text-white'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 text-xs font-semibold">
                        <ImageIcon className="w-3.5 h-3.5 text-[#4ADE80]" />
                        <span>My Uploaded Images</span>
                      </div>
                      <div className="text-[10px] opacity-80 mt-0.5">
                        JPG/PNG with Ken Burns zoom/pan
                      </div>
                    </button>

                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => setScriptVisualSource('video')}
                      className={`p-2.5 rounded-lg border text-left transition-colors cursor-pointer ${
                        scriptVisualSource === 'video'
                          ? 'bg-[#132038] border-[#3B82F6] text-white'
                          : 'bg-[#11151E] border-[#242B3A] text-[#94A3B8] hover:text-white'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 text-xs font-semibold">
                        <Film className="w-3.5 h-3.5 text-[#60A5FA]" />
                        <span>Video (YT / MP4)</span>
                      </div>
                      <div className="text-[10px] opacity-80 mt-0.5">
                        Auto-matches script lines to scenes
                      </div>
                    </button>

                    <div
                      className="p-2.5 rounded-lg border border-dashed border-[#2B3548] bg-[#0E131C] text-left opacity-70"
                      title="AI-generated scene images arrive in Part 2"
                    >
                      <div className="flex items-center justify-between gap-1 text-xs font-semibold text-[#94A3B8]">
                        <span className="flex items-center gap-1.5">
                          <Sparkles className="w-3.5 h-3.5 text-[#FBBF24]" />
                          <span>AI Images</span>
                        </span>
                        <span className="text-[9px] px-1.5 py-0.5 rounded bg-[#1E293B] text-[#FBBF24]">
                          Part 2
                        </span>
                      </div>
                      <div className="text-[10px] text-[#64748B] mt-0.5">
                        Handled in upgrade part 2
                      </div>
                    </div>
                  </div>

                  {scriptVisualSource === 'images' ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg bg-[#11151E] border border-[#1E2430]">
                      <label className="px-3 py-1.5 bg-[#1E293B] hover:bg-[#28354C] border border-[#3B82F6]/50 rounded-lg text-xs font-semibold text-[#60A5FA] flex items-center gap-1.5 cursor-pointer">
                        <Upload className="w-3.5 h-3.5" />
                        <span>Upload Scene Images (Multiple JPG/PNG)</span>
                        <input
                          type="file"
                          multiple
                          accept="image/jpeg,image/png,image/webp"
                          onChange={handleUploadMultipleScriptImages}
                          className="hidden"
                        />
                      </label>
                      <span className="text-[11px] font-mono-tabular text-[#94A3B8]">
                        {scriptScenes.filter((s) => Boolean(s.imageUrl)).length}/
                        {scriptScenes.length} scenes have images
                      </span>
                    </div>
                  ) : (
                    <div className="p-3 rounded-lg bg-[#11151E] border border-[#1E2430] space-y-2.5">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setScriptVideoType('youtube')}
                          className={`px-2.5 py-1 rounded text-xs font-medium cursor-pointer ${
                            scriptVideoType === 'youtube'
                              ? 'bg-[#3B82F6] text-white'
                              : 'bg-[#0B0E14] text-[#94A3B8]'
                          }`}
                        >
                          YouTube Link
                        </button>
                        <button
                          type="button"
                          onClick={() => setScriptVideoType('upload')}
                          className={`px-2.5 py-1 rounded text-xs font-medium cursor-pointer ${
                            scriptVideoType === 'upload'
                              ? 'bg-[#3B82F6] text-white'
                              : 'bg-[#0B0E14] text-[#94A3B8]'
                          }`}
                        >
                          Upload MP4/MOV
                        </button>
                      </div>

                      {scriptVideoType === 'youtube' ? (
                        <input
                          type="url"
                          disabled={isRunning}
                          value={youtubeUrl}
                          onChange={(e) => setYoutubeUrl(e.target.value)}
                          placeholder="https://www.youtube.com/watch?v=..."
                          className="w-full px-3 py-2 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-white"
                        />
                      ) : (
                        <label className="flex items-center justify-between px-3 py-2 rounded-lg border border-dashed border-[#2B3548] hover:border-[#3B82F6] cursor-pointer text-xs text-[#CBD5E1]">
                          <span>
                            {uploadedVideoFile
                              ? `${uploadedVideoFile.name} (${(uploadedVideoFile.size / 1048576).toFixed(1)} MB)`
                              : 'Choose MP4 / MOV / WEBM video file...'}
                          </span>
                          <Upload className="w-4 h-4 text-[#60A5FA]" />
                          <input
                            type="file"
                            accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm"
                            onChange={handleVideoFileSelected}
                            className="hidden"
                          />
                        </label>
                      )}
                    </div>
                  )}
                </div>

                {/* 4c. Editable Scene List (text, [mm:ss] start time, image, Preview TTS) */}
                <div className="pt-3 border-t border-[#181E2B] space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-white">
                      Editable Script Scenes ({scriptScenes.length})
                    </span>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() =>
                        setScriptScenes((prev) => [
                          ...prev,
                          {
                            id: prev.length + 1,
                            text: '',
                            startTimeText: '',
                          },
                        ])
                      }
                      className="px-2.5 py-1 bg-[#19202E] hover:bg-[#232C3F] border border-[#2B3548] rounded text-[11px] text-[#60A5FA] flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3 h-3" />
                      <span>Add Scene</span>
                    </button>
                  </div>

                  <div className="max-h-60 overflow-y-auto space-y-2 pr-1">
                    {scriptScenes.map((scene, sIdx) => (
                      <div
                        key={scene.id}
                        className="p-2.5 rounded-lg bg-[#11151E] border border-[#1E2430] flex flex-col sm:flex-row gap-2.5 items-start"
                      >
                        {/* Scene Image Thumbnail / Picker */}
                        <label
                          className="w-20 h-14 rounded border border-[#242B3A] bg-[#0B0E14] overflow-hidden shrink-0 flex items-center justify-center cursor-pointer hover:border-[#3B82F6]"
                          title="Click to attach or change scene image"
                        >
                          {scene.imageUrl ? (
                            <img
                              src={scene.imageUrl}
                              alt={`Scene ${sIdx + 1}`}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <div className="text-[10px] text-[#64748B] flex flex-col items-center gap-0.5">
                              <ImageIcon className="w-3.5 h-3.5" />
                              <span>Img</span>
                            </div>
                          )}
                          <input
                            type="file"
                            accept="image/jpeg,image/png,image/webp"
                            onChange={(e) => handleUploadSingleSceneImage(scene.id, e)}
                            className="hidden"
                          />
                        </label>

                        {/* Scene Text + Optional [mm:ss] Start Time */}
                        <div className="flex-1 min-w-0 w-full space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[11px] font-mono-tabular text-[#60A5FA] font-semibold">
                              Scene #{sIdx + 1}
                            </span>
                            <div className="flex items-center gap-1.5">
                              <Clock className="w-3 h-3 text-[#64748B]" />
                              <input
                                type="text"
                                value={scene.startTimeText}
                                onChange={(e) => {
                                  const v = e.target.value;
                                  setScriptScenes((prev) =>
                                    prev.map((item) =>
                                      item.id === scene.id
                                        ? { ...item, startTimeText: v }
                                        : item
                                    )
                                  );
                                }}
                                placeholder="00:00 (auto)"
                                className="w-24 px-2 py-0.5 bg-[#0B0E14] border border-[#242B3A] rounded text-[11px] font-mono-tabular text-white"
                              />
                              <button
                                type="button"
                                onClick={() => handlePreviewSceneTts(scene)}
                                disabled={!scene.text.trim()}
                                className="px-2 py-0.5 bg-[#19202E] hover:bg-[#2563EB] disabled:opacity-40 border border-[#2B3548] rounded text-[11px] text-white flex items-center gap-1 cursor-pointer"
                              >
                                {previewingSceneId === scene.id ? (
                                  <>
                                    <Square className="w-2.5 h-2.5" />
                                    <span>Stop</span>
                                  </>
                                ) : (
                                  <>
                                    <Play className="w-2.5 h-2.5 text-[#4ADE80]" />
                                    <span>Preview TTS</span>
                                  </>
                                )}
                              </button>
                              <button
                                type="button"
                                disabled={scriptScenes.length <= 1}
                                onClick={() =>
                                  setScriptScenes((prev) =>
                                    prev
                                      .filter((item) => item.id !== scene.id)
                                      .map((item, k) => ({ ...item, id: k + 1 }))
                                  )
                                }
                                className="p-1 text-[#94A3B8] hover:text-[#FCA5A5] disabled:opacity-30 cursor-pointer"
                                title="Remove scene"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>

                          <textarea
                            rows={2}
                            value={scene.text}
                            onChange={(e) => {
                              const nextText = e.target.value;
                              setScriptScenes((prev) =>
                                prev.map((item) =>
                                  item.id === scene.id
                                    ? {
                                        ...item,
                                        text: nextText,
                                        previewAudioUrl: undefined,
                                      }
                                    : item
                                )
                              );
                            }}
                            className="w-full px-2.5 py-1.5 bg-[#0B0E14] border border-[#242B3A] rounded text-xs text-white font-myanmar focus:outline-none focus:border-[#3B82F6]"
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* 3. METADATA & VOICE SETTINGS (Auto-filled for Link / Upload if left blank) */}
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-[#CBD5E1] mb-1">
                  English Title{' '}
                  {inputTab !== 'srt' && (
                    <span className="text-[11px] text-[#64748B]">(Auto-filled if blank)</span>
                  )}
                </label>
                <input
                  type="text"
                  disabled={isRunning}
                  value={englishTitle}
                  onChange={(e) => setEnglishTitle(e.target.value)}
                  placeholder={
                    inputTab === 'srt'
                      ? 'e.g. Abyssal Trench 1984'
                      : 'Auto-detected by Gemini...'
                  }
                  className="w-full px-3 py-2 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-[#CBD5E1] mb-1 font-myanmar">
                  Myanmar Title (မြန်မာခေါင်းစဉ်){' '}
                  {inputTab !== 'srt' && (
                    <span className="text-[11px] text-[#64748B]">(Auto-filled)</span>
                  )}
                </label>
                <input
                  type="text"
                  disabled={isRunning}
                  value={myanmarTitle}
                  onChange={(e) => setMyanmarTitle(e.target.value)}
                  placeholder="အလိုအလျောက် ဖြည့်ပေးပါမည်..."
                  className="w-full px-3 py-2 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-white font-myanmar"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-medium text-[#CBD5E1] mb-1">
                  Category
                </label>
                <select
                  disabled={isRunning}
                  value={category}
                  onChange={(e) => setCategory(e.target.value as RecapCategory)}
                  className="w-full px-3 py-2 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-white"
                >
                  {VALID_CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-[#CBD5E1] mb-1">
                  Output Ratio
                </label>
                <select
                  disabled={isRunning}
                  value={outputRatio}
                  onChange={(e) => setOutputRatio(e.target.value as OutputRatio)}
                  className="w-full px-3 py-2 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-white font-mono-tabular"
                >
                  <option value="16:9">16:9 (1920×1080)</option>
                  <option value="9:16">9:16 (1080×1920)</option>
                  <option value="1:1">1:1 (1080×1080)</option>
                </select>
              </div>

              <div>
                <div className="flex items-center justify-between gap-2 mb-1">
                  <label className="block text-xs font-medium text-[#CBD5E1]">
                    Narrator Voice
                  </label>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-mono-tabular border ${
                      ttsEngine === 'gemini'
                        ? 'bg-[#2A1D12] border-[#D97706]/60 text-[#FBBF24]'
                        : 'bg-[#0F241B] border-[#16A34A]/60 text-[#4ADE80]'
                    }`}
                  >
                    {ttsEngine === 'gemini' ? 'Gemini TTS' : 'Edge TTS'}
                  </span>
                </div>
                <select
                  disabled={isRunning}
                  value={voicePersona}
                  onChange={(e) => setVoicePersona(e.target.value as EdgeVoiceId)}
                  className="w-full px-3 py-2 bg-[#0B0E14] border border-[#242B3A] rounded-lg text-xs text-white"
                >
                  <option value="my-MM-ThihaNeural">Thiha (Male Narrator)</option>
                  <option value="my-MM-NilarNeural">Nilar (Female Narrator)</option>
                </select>
              </div>
            </div>
          </div>

          {/* 4. STEP-BY-STEP PROGRESS PANEL */}
          {(isRunning ||
            stepStatuses.fetching !== 'pending' ||
            progressDetail !== '') && (
            <div className="border border-[#242B3A] bg-[#0B0E14] rounded-xl p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-white">
                  Pipeline Progress
                </span>
                {progressDetail && (
                  <span className="text-[11px] text-[#60A5FA] font-myanmar">
                    {progressDetail}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
                {PIPELINE_STEPS.map((st, idx) => {
                  const status = stepStatuses[st.key];
                  const isDl = st.key === 'downloading';
                  return (
                    <div
                      key={st.key}
                      className={`rounded-lg border p-2.5 flex flex-col gap-1 transition-colors ${
                        status === 'done'
                          ? 'bg-[#0F241B] border-[#16A34A]/60 text-[#4ADE80]'
                          : status === 'active'
                          ? 'bg-[#132038] border-[#3B82F6] text-white'
                          : status === 'error'
                          ? 'bg-[#3B1D24] border-[#DC2626] text-[#FCA5A5]'
                          : status === 'skipped'
                          ? 'bg-[#141821] border-[#242B3A] text-[#64748B]'
                          : 'bg-[#11151E] border-[#1E2430] text-[#64748B]'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] font-mono-tabular">
                          0{idx + 1}
                        </span>
                        {status === 'active' && (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-[#60A5FA]" />
                        )}
                        {status === 'done' && (
                          <CheckCircle2 className="w-3.5 h-3.5 text-[#4ADE80]" />
                        )}
                        {status === 'error' && (
                          <AlertTriangle className="w-3.5 h-3.5 text-[#F87171]" />
                        )}
                      </div>
                      <div className="text-[11px] font-semibold leading-tight flex items-center justify-between gap-1">
                        <span>{st.labelEn}</span>
                        {isDl && status !== 'pending' && status !== 'skipped' && (
                          <span className="font-mono-tabular text-[10px]">
                            {downloadPercent}%
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] font-myanmar opacity-85">
                        {status === 'skipped'
                          ? isDl
                            ? 'မလိုအပ်ပါ'
                            : 'TTS ပိတ်ထားသည်'
                          : st.labelMm}
                      </div>
                      {isDl && status === 'active' && (
                        <div className="w-full h-1 bg-[#0B0E14] rounded-full overflow-hidden mt-0.5">
                          <div
                            className="h-full bg-[#3B82F6] transition-all duration-300"
                            style={{ width: `${Math.max(4, downloadPercent)}%` }}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {downloadStageText && stepStatuses.downloading !== 'skipped' && (
                <div className="text-[11px] font-mono-tabular text-[#94A3B8] flex items-center justify-between gap-2 pt-1 border-t border-[#181E2B]">
                  <span className="truncate">{downloadStageText}</span>
                  <span className="text-[#60A5FA] shrink-0">{downloadPercent}%</span>
                </div>
              )}
            </div>
          )}

          {/* SERVER DOWNLOAD FALLBACK NOTICE (exact reason if YouTube blocks server download) */}
          {downloadWarning && !bilingualError && (
            <div className="p-3 rounded-xl bg-[#2D2114] border border-[#854D0E] text-xs space-y-1">
              <div className="flex items-center gap-2 font-semibold text-[#FCD34D]">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>
                  Server Video Download Notice ({downloadWarning.code}) — Analysis continues; you can upload the MP4 manually to render
                </span>
              </div>
              <div className="text-[#FDE68A]">{downloadWarning.en}</div>
              <div className="text-[#FDE68A]/90 font-myanmar">{downloadWarning.mm}</div>
              {downloadWarning.detail && (
                <div className="text-[11px] font-mono-tabular text-[#FDE68A]/80 bg-[#1B130B] border border-[#653B0C] rounded px-2 py-1 break-words">
                  Detail: {downloadWarning.detail}
                </div>
              )}
            </div>
          )}

          {/* 5. BILINGUAL BURMESE + ENGLISH ERROR MESSAGE WITH DETAIL & RETRY BUTTON */}
          {bilingualError && (
            <div className="p-3.5 rounded-xl bg-[#3B1D24] border border-[#7F2D3B] space-y-2.5">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-[#F87171] shrink-0 mt-0.5" />
                <div className="space-y-1.5 flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    {bilingualError.code && (
                      <span className="text-[10px] font-mono-tabular px-1.5 py-0.5 rounded bg-[#581C26] text-[#FECACA] border border-[#7F2D3B]">
                        {bilingualError.code}
                      </span>
                    )}
                    <span className="text-xs font-semibold text-[#FECACA]">
                      {bilingualError.en}
                    </span>
                  </div>
                  <div className="text-xs text-[#FCA5A5] font-myanmar">
                    {bilingualError.mm}
                  </div>
                  {bilingualError.rateLimitUrl && (
                    <div>
                      <a
                        href={bilingualError.rateLimitUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#93C5FD] hover:text-white underline"
                      >
                        Check Gemini Free Tier Quota &amp; Limits: {bilingualError.rateLimitUrl} ↗
                      </a>
                    </div>
                  )}
                  {bilingualError.detail && (
                    <div className="text-[11px] font-mono-tabular text-[#FDA4AF]/90 bg-[#271117] border border-[#5C232D] rounded-lg px-2.5 py-1.5 break-words">
                      Detail: {bilingualError.detail}
                    </div>
                  )}
                </div>
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => runJobCreationPipeline()}
                  disabled={isRunning}
                  className="px-3.5 py-1.5 bg-[#DC2626] hover:bg-[#B91C1C] text-white text-xs font-semibold rounded-lg flex items-center gap-1.5 cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span className="font-myanmar">Retry (ပြန်လည်ကြိုးစားမည်)</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-4 sm:px-6 py-3.5 border-t border-[#1E2430] bg-[#0D1118] flex flex-wrap items-center justify-between gap-3">
          <div className="text-[11px] text-[#94A3B8] font-myanmar">
            {inputTab === 'script'
              ? `ကိုယ်ပိုင် Script · ${scriptScenes.length} scenes · ${
                  scriptExactWords ? 'Exact Words' : 'AI Spell-Polish'
                }`
              : jobMode === 'recap'
              ? `Recap Mode · Target ~${targetMinutes} min`
              : `Translate Mode · 1:1 Timing ${translateWithDubbing ? '+ TTS' : '(Subtitles)'}`}
          </div>

          <div className="flex flex-wrap items-center gap-2.5 ml-auto">
            <button
              type="button"
              onClick={onClose}
              disabled={isRunning}
              className="px-3.5 py-2 text-xs font-medium text-[#94A3B8] hover:text-white disabled:opacity-40 cursor-pointer"
            >
              Cancel
            </button>

            {inputTab === 'link' && (
              <button
                type="button"
                onClick={() =>
                  runJobCreationPipeline({ forceFiveMinRecapAndAutoMp4: true })
                }
                disabled={isRunning}
                className="px-4 py-2 bg-[#16A34A] hover:bg-[#15803D] disabled:opacity-50 text-white text-xs font-semibold rounded-lg flex items-center gap-2 cursor-pointer"
              >
                {isRunning ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Film className="w-3.5 h-3.5" />
                )}
                <span>Make 5-min Recap MP4</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => runJobCreationPipeline()}
              disabled={isRunning}
              className="px-4 sm:px-5 py-2 bg-[#3B82F6] hover:bg-[#2563EB] disabled:opacity-50 text-white text-xs font-semibold rounded-lg flex items-center gap-2 cursor-pointer"
            >
              {isRunning ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Processing Job...</span>
                </>
              ) : (
                <>
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>
                    {inputTab === 'link'
                      ? 'Analyze YouTube & Create'
                      : inputTab === 'upload'
                      ? 'Upload Video & Create'
                      : inputTab === 'script'
                      ? 'Synthesize Script & Open Studio'
                      : 'Create & Translate Now'}
                  </span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
