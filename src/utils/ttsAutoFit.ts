import {
  AtomicSyncUnit,
  EdgeVoiceId,
  StoryContextMemory,
  computeBurmeseCharBudget,
} from './smartSyncEngine';

export interface TtsFitResult {
  translation: string;
  audioDataUrl: string;
  rawTtsDuration: number;
  ttsDuration: number;
  ttsRatePercent: number;
  fitStatus: 'OK' | 'LONG';
  shortenAttempts: number;
}

/**
 * Reads exact WAV audio duration in seconds directly from a data:audio/wav;base64,... URL.
 */
export function measureWavDataUrlDuration(audioDataUrl: string): number | null {
  try {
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

export async function synthesizeUnitTtsWithFitCheck(params: {
  unit: AtomicSyncUnit;
  voicePersona: EdgeVoiceId;
  shortPauses: boolean;
  edgeRatePercent: number;
  storyContext?: StoryContextMemory;
  skipAiShorten?: boolean;
  onStatus?: (message: string) => void;
}): Promise<TtsFitResult> {
  const {
    unit,
    voicePersona,
    shortPauses,
    edgeRatePercent,
    storyContext,
    skipAiShorten = false,
    onStatus,
  } = params;

  const clipDurationSec = Math.max(
    0.8,
    (unit.video_end || unit.end) - (unit.video_start || unit.start)
  );
  let currentText = (unit.translation || unit.source_text || '').trim();
  let shortenAttempts = 0;

  const callTts = async (textToSpeak: string, extraRatePercent = 0) => {
    const res = await fetch('/api/recap/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: textToSpeak,
        voicePersona,
        shortPauses,
        ratePercent: edgeRatePercent + extraRatePercent,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      const errObj = new Error(data.error || 'TTS synthesis failed') as Error & {
        payload?: Record<string, unknown>;
      };
      errObj.payload = data;
      throw errObj;
    }
    const audioDataUrl = String(data.audioDataUrl || '');
    const measuredWav = audioDataUrl
      ? measureWavDataUrlDuration(audioDataUrl)
      : null;
    const rawDuration =
      measuredWav && measuredWav > 0
        ? measuredWav
        : Number(data.durationSeconds) || clipDurationSec;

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
      const shortenRes = await fetch('/api/recap/shorten-line', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceText: unit.source_text,
          currentBurmese: currentText,
          clipDurationSec,
          maxBurmeseChars,
          actualAudioDurationSec: rawDuration,
          storyContext,
        }),
      });
      if (!shortenRes.ok) break;
      const shortenData = await shortenRes.json();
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
  };
}
