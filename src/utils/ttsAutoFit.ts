import {
  AtomicSyncUnit,
  EdgeVoiceId,
  StoryContextMemory,
  computeBurmeseCharBudget,
} from './smartSyncEngine';
import { fetchWithProgress } from './streamApiCall';

export interface TtsFitResult {
  translation: string;
  audioDataUrl: string;
  rawTtsDuration: number;
  ttsDuration: number;
  ttsRatePercent: number;
  fitStatus: 'OK' | 'LONG';
  shortenAttempts: number;
  engine?: 'edge' | 'gemini';
}

/**
 * Reads exact WAV audio duration in seconds directly from a data:audio/wav;base64,... URL.
 */
export function measureWavDataUrlDuration(audioDataUrl: string): number | null {
  try {
    if (!audioDataUrl.startsWith('data:audio/wav')) return null;
    const commaIdx = audioDataUrl.indexOf(',');
    if (commaIdx === -1) return null;
    const b64 = audioDataUrl.slice(commaIdx + 1);
    const binary = atob(b64);
    const len = binary.length;
    if (len < 44) return null;

    const bytes = new Uint8Array(len);
    for (let i = 0; i < Math.min(len, 256); i++) {
      bytes[i] = binary.charCodeAt(i);
    }

    // Verify RIFF header before reading WAV byteRate
    if (
      bytes[0] !== 0x52 ||
      bytes[1] !== 0x49 ||
      bytes[2] !== 0x46 ||
      bytes[3] !== 0x46
    ) {
      return null;
    }

    const view = new DataView(bytes.buffer);
    const byteRate = view.getUint32(28, true);
    if (byteRate > 0) {
      const dataBytes = Math.max(0, len - 44);
      return Number((dataBytes / byteRate).toFixed(2));
    }
    // Fallback for standard 24kHz 16-bit mono WAV
    return Number((Math.max(0, len - 44) / (24000 * 2)).toFixed(2));
  } catch {
    return null;
  }
}

/**
 * Measures duration in seconds for either data:audio/mpeg (48kbps CBR MP3) or data:audio/wav URLs.
 */
export function measureAudioDataUrlDuration(audioDataUrl: string): number | null {
  if (audioDataUrl.startsWith('data:audio/wav')) {
    return measureWavDataUrlDuration(audioDataUrl);
  }
  if (audioDataUrl.startsWith('data:audio/mpeg') || audioDataUrl.startsWith('data:audio/mp3')) {
    try {
      const commaIdx = audioDataUrl.indexOf(',');
      if (commaIdx === -1) return null;
      const b64 = audioDataUrl.slice(commaIdx + 1).trim();
      const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
      const byteLength = Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
      return byteLength > 0 ? Number((byteLength / 6000).toFixed(2)) : null;
    } catch {
      return null;
    }
  }
  return null;
}

export async function synthesizeUnitTtsWithFitCheck(params: {
  unit: AtomicSyncUnit;
  voicePersona: EdgeVoiceId;
  shortPauses: boolean;
  edgeRatePercent: number;
  storyContext?: StoryContextMemory;
  skipAiShorten?: boolean;
  onStatus?: (message: string) => void;
  signal?: AbortSignal;
}): Promise<TtsFitResult> {
  const {
    unit,
    voicePersona,
    shortPauses,
    edgeRatePercent,
    storyContext,
    skipAiShorten = false,
    onStatus,
    signal,
  } = params;

  const winEnd = Number.isFinite(unit.video_end) && unit.video_end > 0 ? unit.video_end : unit.end;
  const winStart = Number.isFinite(unit.video_start) ? unit.video_start : unit.start;
  const clipDurationSec = Math.max(0.8, winEnd - winStart);
  let currentText = (unit.translation || unit.source_text || '').trim();
  let shortenAttempts = 0;

  let engineUsed: 'edge' | 'gemini' = 'edge';

  const callTts = async (textToSpeak: string, extraRatePercent = 0) => {
    const data = await fetchWithProgress<{
      audioDataUrl?: string;
      durationSeconds?: number;
      rawDurationSeconds?: number;
      engine?: 'edge' | 'gemini';
    }>(
      '/api/recap/tts',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
          text: textToSpeak,
          voicePersona,
          shortPauses,
          ratePercent: edgeRatePercent + extraRatePercent,
        }),
      },
      (msg) => onStatus?.(msg)
    );
    const audioDataUrl = String(data.audioDataUrl || '');
    if (data.engine === 'gemini' || data.engine === 'edge') {
      engineUsed = data.engine;
    }
    const serverDuration =
      Number(data.rawDurationSeconds) > 0
        ? Number(data.rawDurationSeconds)
        : Number(data.durationSeconds) > 0
        ? Number(data.durationSeconds)
        : null;
    const measuredFallback = audioDataUrl
      ? measureAudioDataUrlDuration(audioDataUrl)
      : null;
    const rawDuration =
      serverDuration && serverDuration > 0
        ? serverDuration
        : measuredFallback && measuredFallback > 0
        ? measuredFallback
        : clipDurationSec;

    return { audioDataUrl, rawDuration };
  };

  let { audioDataUrl, rawDuration } = await callTts(currentText, 0);

  // If audio > clip duration * 1.10, automatically ask Gemini to shorten line & re-synthesize up to 2 times
  while (!skipAiShorten && rawDuration > clipDurationSec * 1.1 && shortenAttempts < 2) {
    shortenAttempts++;
    const baseBudget = computeBurmeseCharBudget(clipDurationSec, edgeRatePercent);
    const tightenFactor = shortenAttempts === 1 ? 0.85 : 0.72;
    const maxBurmeseChars = Math.max(8, Math.floor(baseBudget * tightenFactor));

    onStatus?.(
      `ID ${String(unit.id).padStart(5, '0')}: TTS ${rawDuration.toFixed(1)}s > ${clipDurationSec.toFixed(1)}s clip — auto-shortening (${shortenAttempts}/2)...`
    );

    try {
      const shortenData = await fetchWithProgress<{ translation?: string }>(
        '/api/recap/shorten-line',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal,
          body: JSON.stringify({
            sourceText: unit.source_text,
            currentBurmese: currentText,
            clipDurationSec,
            maxBurmeseChars,
            actualAudioDurationSec: rawDuration,
            storyContext,
          }),
        },
        (msg) => onStatus?.(msg)
      );
      const candidate = String(shortenData.translation || '').trim();
      if (!candidate || candidate === currentText) break;

      currentText = candidate;
      const nextTts = await callTts(currentText, 0);
      audioDataUrl = nextTts.audioDataUrl;
      rawDuration = nextTts.rawDuration;
    } catch {
      break;
    }
  }

  // If still slightly long after 2 shorten attempts, raise the TTS playback rate for this line (max +25%)
  let ttsRatePercent = 0;
  if (rawDuration > clipDurationSec * 1.1) {
    const neededRatio = rawDuration / clipDurationSec;
    ttsRatePercent = Math.min(25, Math.max(1, Math.ceil((neededRatio - 1) * 100)));
  }

  const effectiveTtsDuration = Number(
    (rawDuration / (1 + ttsRatePercent / 100)).toFixed(2)
  );
  const fitStatus: 'OK' | 'LONG' =
    effectiveTtsDuration <= clipDurationSec * 1.1 ? 'OK' : 'LONG';

  return {
    translation: currentText,
    audioDataUrl,
    rawTtsDuration: rawDuration,
    ttsDuration: effectiveTtsDuration,
    ttsRatePercent,
    fitStatus,
    shortenAttempts,
    engine: engineUsed,
  };
}
