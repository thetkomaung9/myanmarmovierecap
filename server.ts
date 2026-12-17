import express from "express";
import path from "path";
import fs from "fs";
import { createServer as createHttpServer } from "http";
import { fileURLToPath } from "url";
import { execFile } from "child_process";
import { promisify } from "util";
import { createServer as createViteServer } from "vite";
import { WebSocketServer } from "ws";
import {
  GenerateVideosOperation,
  GoogleGenAI,
  LiveServerMessage,
  Modality,
  Type,
} from "@google/genai";
import dotenv from "dotenv";
import {
  SOURCE_CACHE_DIR,
  getYoutubeSourceJob,
  isValidJobId,
  resolveSafeSourceFilePath,
  startSourceCleanupScheduler,
  startYoutubeSourceDownload,
} from "./server/youtubeSourceDownloader.ts";
import { registerStoryStudioRoutes } from "./server/storyStudioRoutes.ts";
import { GEMINI_MODELS } from "./server/geminiModels.ts";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import {
  DailyQuotaExhaustedError,
  callGeminiJsonWithRetry,
  callGeminiWithQuota,
  createProgressResponder,
  estimateInputTokens,
  formatFriendlyGeminiError,
  getGenAIClient,
  getTtsGenAIClient,
  isDailyQuotaExhausted,
} from "./server/geminiCall.ts";
import {
  analyzeVideoWithLowResAndChunking,
  parseIsoOrSecondsDuration,
  probeYoutubeDurationSec,
} from "./server/videoAnalysisHelper.ts";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const execFileAsync = promisify(execFile);

const DATA_DIR = path.join(__dirname, ".data");
const PROJECTS_STORE_FILE = path.join(DATA_DIR, "projects.json");

const ttsAi = getTtsGenAIClient();

const liveAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

function extractYoutubeVideoId(rawUrl: string): string | null {
  const input = String(rawUrl || "").trim();
  if (!input) return null;
  try {
    const withProto = /^https?:\/\//i.test(input) ? input : `https://${input}`;
    const u = new URL(withProto);
    const host = u.hostname.replace(/^www\./i, "").toLowerCase();
    if (host === "youtu.be") {
      const id = u.pathname.split("/").filter(Boolean)[0];
      return id && /^[A-Za-z0-9_-]{6,15}$/.test(id) ? id : null;
    }
    if (
      host === "youtube.com" ||
      host === "m.youtube.com" ||
      host === "music.youtube.com"
    ) {
      if (u.pathname === "/watch") {
        const v = u.searchParams.get("v");
        return v && /^[A-Za-z0-9_-]{6,15}$/.test(v) ? v : null;
      }
      const parts = u.pathname.split("/").filter(Boolean);
      if (
        parts.length >= 2 &&
        (parts[0] === "shorts" || parts[0] === "embed" || parts[0] === "live")
      ) {
        return /^[A-Za-z0-9_-]{6,15}$/.test(parts[1]) ? parts[1] : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function readStoredProjects(): Promise<unknown[]> {
  try {
    const raw = await fs.promises.readFile(PROJECTS_STORE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeStoredProjects(projects: unknown[]): Promise<void> {
  await fs.promises.mkdir(DATA_DIR, { recursive: true });
  await fs.promises.writeFile(
    PROJECTS_STORE_FILE,
    JSON.stringify(projects, null, 2),
    "utf8"
  );
}

/**
 * Foreign-script detector ported from tharlaimar/recap-en-to-mm/app/recap_planner.py
 * Detects characters that are neither Myanmar (0x1000..0x109F, 0xA9E0..0xA9FF, 0xAA60..0xAA7F)
 * nor Latin (0x0000..0x024F, 0x1E00..0x1EFF) outside parentheses.
 */
function detectForeignLetters(text: string): string[] {
  const bare = String(text || "").replace(/\([^()]*\)/g, "");
  const seen = new Set<string>();
  for (const ch of bare) {
    const code = ch.codePointAt(0) || 0;
    const isLetter = /\p{L}/u.test(ch);
    if (!isLetter) continue;
    const isMyanmar =
      (code >= 0x1000 && code <= 0x109f) ||
      (code >= 0xa9e0 && code <= 0xa9ff) ||
      (code >= 0xaa60 && code <= 0xaa7f);
    const isLatin =
      code <= 0x024f || (code >= 0x1e00 && code <= 0x1eff);
    if (!isMyanmar && !isLatin) {
      seen.add(ch);
    }
  }
  return Array.from(seen);
}

function sanitizeTranslationText(value: string): string {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  const match = text.match(
    /^\[\s*Unused filler adjustment skipped\s*[-–—:]\s*translated faithfully\s*:\s*(.*?)\s*\]$/i
  );
  if (match && match[1]) {
    return match[1].trim();
  }
  return text;
}

// 5. Burmese Narrator TTS Voice Synthesis (Primary: Microsoft Edge Neural TTS, Fallback: Gemini TTS)
const EDGE_TTS_MAX_CONCURRENT = 3;
const EDGE_TTS_TIMEOUT_MS = 30_000;
const EDGE_TTS_RETRIES = 2;
let edgeActiveCount = 0;
const edgeWaitQueue: Array<() => void> = [];

async function withEdgeTtsSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (edgeActiveCount >= EDGE_TTS_MAX_CONCURRENT) {
    await new Promise<void>((resolve) => edgeWaitQueue.push(resolve));
  }
  edgeActiveCount++;
  try {
    return await fn();
  } finally {
    edgeActiveCount--;
    const next = edgeWaitQueue.shift();
    if (next) next();
  }
}

interface EdgeVoiceEntry {
  tts: MsEdgeTTS;
  initPromise: Promise<void> | null;
  activeStreams: number;
}
const edgeVoicePool = new Map<string, EdgeVoiceEntry>();

function evictEdgeVoiceEntry(voice: string, entry: EdgeVoiceEntry) {
  if (edgeVoicePool.get(voice) === entry) {
    edgeVoicePool.delete(voice);
  }
  try {
    entry.tts.close();
  } catch {
    // Ignore socket close error
  }
}

export function xmlEscape(input: string): string {
  return input
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function synthesizeWithEdgeTtsOnce(
  voice: "my-MM-ThihaNeural" | "my-MM-NilarNeural",
  cleanText: string,
  rateVal: number
): Promise<Buffer> {
  return withEdgeTtsSlot(async () => {
    let entry = edgeVoicePool.get(voice);
    if (!entry) {
      entry = {
        tts: new MsEdgeTTS({
          connectionTimeoutMs: 10_000,
          synthesisTimeoutMs: EDGE_TTS_TIMEOUT_MS,
        }),
        initPromise: null,
        activeStreams: 0,
      };
      edgeVoicePool.set(voice, entry);
    }

    if (!entry.initPromise) {
      entry.initPromise = entry.tts
        .setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3)
        .finally(() => {
          if (entry) entry.initPromise = null;
        });
    }

    try {
      await entry.initPromise;
    } catch (initErr) {
      evictEdgeVoiceEntry(voice, entry);
      throw initErr;
    }

    entry.activeStreams++;
    const rateStr = `${rateVal >= 0 ? "+" : ""}${rateVal}%`;
    const chunks: Buffer[] = [];
    try {
      const { audioStream } = entry.tts.toStream(xmlEscape(cleanText), {
        rate: rateStr,
      });
      const audioBuffer = await new Promise<Buffer>((resolve, reject) => {
        let settled = false;
        const finishErr = (err: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            audioStream.destroy();
          } catch {
            // ignore
          }
          reject(err instanceof Error ? err : new Error(String(err)));
        };

        const timer = setTimeout(() => {
          finishErr(new Error("Edge TTS timed out after 30s"));
        }, EDGE_TTS_TIMEOUT_MS);

        audioStream.on("data", (chunk: Buffer | Uint8Array) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        audioStream.once("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const buf = Buffer.concat(chunks);
          if (buf.length === 0) {
            reject(new Error("Edge TTS returned empty audio stream"));
          } else {
            resolve(buf);
          }
        });
        audioStream.once("error", finishErr);
      });
      return audioBuffer;
    } catch (streamErr) {
      evictEdgeVoiceEntry(voice, entry);
      throw streamErr;
    } finally {
      entry.activeStreams = Math.max(0, entry.activeStreams - 1);
    }
  });
}

async function synthesizeWithEdgeTtsWithRetry(
  voice: "my-MM-ThihaNeural" | "my-MM-NilarNeural",
  cleanText: string,
  rateVal: number
): Promise<Buffer> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= EDGE_TTS_RETRIES; attempt++) {
    try {
      return await synthesizeWithEdgeTtsOnce(voice, cleanText, rateVal);
    } catch (err) {
      lastErr = err;
      console.warn(
        `[edge-tts] Attempt ${attempt + 1}/${EDGE_TTS_RETRIES + 1} failed for ${voice}:`,
        err instanceof Error ? err.message : err
      );
      if (attempt < EDGE_TTS_RETRIES) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export const handleRecapTtsRequest: express.RequestHandler = async (req, res) => {
  const responder = createProgressResponder(req, res);
  const { text, voicePersona, shortPauses, ratePercent } = req.body || {};
  const cleanText = String(text || "").replace(/\s+/g, " ").trim().slice(0, 5000);
  if (!cleanText) {
    return responder.sendError(400, {
      error: "Text is required for TTS synthesis.",
    });
  }

  const rateVal = Math.max(-50, Math.min(100, Math.round(Number(ratePercent) || 0)));
  const isFemale = String(voicePersona || "").toLowerCase().includes("nilar");
  const voice: "my-MM-NilarNeural" | "my-MM-ThihaNeural" = isFemale
    ? "my-MM-NilarNeural"
    : "my-MM-ThihaNeural";

  // 1. Primary: Microsoft Edge Neural TTS (48 kbps CBR MP3 -> duration = bytes / 6000)
  let edgeFailureReason = "";
  try {
    const mp3Buffer = await synthesizeWithEdgeTtsWithRetry(voice, cleanText, rateVal);
    const rawDurationSec = Number((mp3Buffer.length / 6000).toFixed(2));
    const effectiveDurationSec = shortPauses
      ? Number(Math.max(0.4, rawDurationSec).toFixed(2))
      : rawDurationSec;

    return responder.sendResult({
      audioDataUrl: `data:audio/mpeg;base64,${mp3Buffer.toString("base64")}`,
      durationSeconds: effectiveDurationSec,
      rawDurationSeconds: rawDurationSec,
      voiceUsed: voice,
      engine: "edge",
    });
  } catch (edgeErr: unknown) {
    edgeFailureReason =
      edgeErr instanceof Error ? edgeErr.message : String(edgeErr || "Edge TTS failed");
    console.warn("[tts] Edge TTS failed after retries, falling back to Gemini TTS:", edgeFailureReason);
    responder.onProgress({
      stage: "tts_fallback",
      message: "Edge TTS temporarily unavailable — falling back to Gemini TTS...",
    });
  }

  // 2. Fallback: Gemini TTS (through quota-safe wrapper)
  try {
    const paceCue =
      rateVal >= 15
        ? " with brisk, energetic, faster-paced storytelling delivery"
        : rateVal >= 5
        ? " with crisp, concise pacing"
        : "";

    // Map my-MM-ThihaNeural (Male Narrator) -> Charon, my-MM-NilarNeural (Female Narrator) -> Kore
    const prebuiltVoice = isFemale ? "Kore" : "Charon";
    const narratorStyle = isFemale
      ? `Fluent, expressive Burmese female movie recap narrator with crisp articulation and engaging storytelling rhythm${paceCue}`
      : `Deep, engaging Burmese male movie recap narrator with steady cinematic pacing and clear articulation${paceCue}`;

    const response = await callGeminiWithQuota({
      model: GEMINI_MODELS.TTS,
      contextLabel: "tts",
      estimatedInputTokens: estimateInputTokens({
        text: `${cleanText} ${narratorStyle}`,
      }),
      onProgress: responder.onProgress,
      invoke: async () =>
        ttsAi.models.generateContent({
          model: GEMINI_MODELS.TTS,
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: cleanText,
                  speechMetadata: {
                    style: narratorStyle,
                  },
                } as Record<string, unknown>,
              ],
            },
          ],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: prebuiltVoice },
              },
            },
          },
        }),
    });

    const base64Audio =
      response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (!base64Audio) {
      return responder.sendError(500, {
        error: `Edge TTS failed (${edgeFailureReason}) and Gemini TTS returned no audio data.`,
        errorMm: `Edge TTS မအောင်မြင်ပါ (${edgeFailureReason}) နှင့် Gemini TTS မှ အသံဒေတာ မရရှိပါ။`,
      });
    }

    // Unary response from gemini-3.8-flash-lite-tts is a 24kHz mono 16-bit WAV file (44-byte RIFF header)
    const wavBuffer = Buffer.from(base64Audio, "base64");
    const pcmBytes = Math.max(0, wavBuffer.length - 44);
    const rawDurationSec = Number((pcmBytes / (24000 * 2)).toFixed(2));
    const effectiveDurationSec = shortPauses
      ? Number(Math.max(0.4, rawDurationSec).toFixed(2))
      : rawDurationSec;

    return responder.sendResult({
      audioDataUrl: `data:audio/wav;base64,${base64Audio}`,
      durationSeconds: effectiveDurationSec,
      rawDurationSeconds: rawDurationSec,
      voiceUsed: voice,
      engine: "gemini",
    });
  } catch (error: unknown) {
    if (
      error instanceof DailyQuotaExhaustedError ||
      isDailyQuotaExhausted(error)
    ) {
      const geminiDetail = error instanceof Error ? error.message : String(error);
      return responder.sendError(429, {
        status: 429,
        code: "DAILY_QUOTA_EXCEEDED",
        error: `Edge TTS failed (${edgeFailureReason}) and Gemini TTS daily quota (10 requests/day) is used up. Check limits at https://ai.dev/rate-limit or try again later.`,
        errorMm: `Edge TTS အသံထုတ်လုပ်မှု မအောင်မြင်ပါ (${edgeFailureReason}) နှင့် Gemini TTS နေ့စဉ် Quota (တစ်ရက် ၁၀ ကြိမ်) ကုန်သွားပါပြီ။ https://ai.dev/rate-limit တွင် စစ်ဆေးပါ (သို့) ခဏအကြာ ထပ်မံကြိုးစားပါ။`,
        detail: `Edge TTS: ${edgeFailureReason} | Gemini TTS: ${geminiDetail}`,
        rateLimitUrl: "https://ai.dev/rate-limit",
      });
    }

    const friendly = formatFriendlyGeminiError(error, "tts");
    return responder.sendError(friendly.status, {
      ...friendly,
      error: `Edge TTS failed (${edgeFailureReason}) and Gemini fallback failed: ${friendly.error}`,
      errorMm: `Edge TTS မအောင်မြင်ပါ (${edgeFailureReason}) နှင့် Gemini အရန်စနစ်ပါ မအောင်မြင်ပါ: ${friendly.errorMm}`,
    });
  }
};

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: "64mb" }));
  app.use(
    "/ffmpeg",
    express.static(path.join(__dirname, "node_modules/@ffmpeg/core/dist/esm"))
  );

  // 1. Build Story Context Memory (ported & upgraded from recap_planner.py build_story_context)
  app.post("/api/recap/story-context", async (req, res) => {
    const responder = createProgressResponder(req, res);
    try {
      const { units, existingMemory, movieTitle } = req.body;
      if (!Array.isArray(units) || units.length === 0) {
        return responder.sendError(400, { error: "Transcript units are required." });
      }

      const ai = getGenAIClient();
      const sourceLines = units
        .map(
          (u: { id: number; timestamp?: string; source_text: string }) =>
            `[${String(u.id).padStart(5, "0")}] (${u.timestamp || "00:00"}) ${u.source_text}`
        )
        .join("\n");

      const prompt = `You are building CONTEXT MEMORY for an English-to-Myanmar Movie Recap narrator translation pipeline.
Do not translate the transcript now. Do not write narration. Do not summarize away named facts.
Read this chronological source transcript for "${movieTitle || "Movie Recap"}" and UPDATE the compact context memory.
The memory exists to keep character names, Burmese kinship/pronoun relationships, terminology, locations, identities, and the current story state consistent when translation requests are sent.

RULES:
- Preserve exact character/place/object names as they appear in the source when known, and suggest appropriate Burmese transliteration or kinship role in name_consistency.
- Keep important relationships, aliases, roles, reveals, and terminology.
- Keep plot_state chronological and compact. Do not invent anything.
- Return JSON only with keys: characters, relationships, places, terms, plot_state, name_consistency, unresolved.

EXISTING MEMORY:
${JSON.stringify(
  existingMemory || {
    characters: [],
    relationships: [],
    places: [],
    terms: [],
    plot_state: [],
    name_consistency: [],
    unresolved: [],
  }
)}

SOURCE CHUNK:
${sourceLines}`;

      const parsed = await callGeminiJsonWithRetry<Record<string, unknown>>({
        model: GEMINI_MODELS.BULK_FLASH_LITE,
        contextLabel: "story-context",
        estimatedInputTokens: estimateInputTokens({ text: prompt }),
        onProgress: responder.onProgress,
        invokeGemini: async (activeModel) =>
          ai.models.generateContent({
            model: activeModel,
            contents: prompt,
            config: {
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  characters: { type: Type.ARRAY, items: { type: Type.STRING } },
                  relationships: { type: Type.ARRAY, items: { type: Type.STRING } },
                  places: { type: Type.ARRAY, items: { type: Type.STRING } },
                  terms: { type: Type.ARRAY, items: { type: Type.STRING } },
                  plot_state: { type: Type.ARRAY, items: { type: Type.STRING } },
                  name_consistency: { type: Type.ARRAY, items: { type: Type.STRING } },
                  unresolved: { type: Type.ARRAY, items: { type: Type.STRING } },
                },
                required: [
                  "characters",
                  "relationships",
                  "places",
                  "terms",
                  "plot_state",
                  "name_consistency",
                  "unresolved",
                ],
              },
            },
          }),
        validateParsed: (obj) =>
          Boolean(obj && Array.isArray(obj.characters) && Array.isArray(obj.plot_state)),
      });

      return responder.sendResult({ memory: parsed });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "story-context");
      return responder.sendError(friendly.status, friendly);
    }
  });

  // 2. Context-Aware Burmese Narration Translator (supports Recap condensed vs Translate 1:1 mode + clip char budget)
  app.post("/api/recap/translate-batch", async (req, res) => {
    const responder = createProgressResponder(req, res);
    try {
      const {
        current,
        storyContext,
        previousContext,
        nextContext,
        mode,
        targetMinutes,
        edgeRatePercent,
      } = req.body;
      if (!Array.isArray(current) || current.length === 0) {
        return responder.sendError(400, { error: "Current batch items are required." });
      }

      const isRecapMode = mode === "recap";
      const targetMinText = targetMinutes ? `${targetMinutes}-minute` : "concise";
      const rateMultiplier =
        1 + Math.max(-0.5, Math.min(1.0, (Number(edgeRatePercent) || 0) / 100));

      const ai = getGenAIClient();
      const modeDirective = isRecapMode
        ? `MODE: MOVIE RECAP NARRATION (အကျဉ်းချုပ် — Target ~${targetMinText} recap)
- Transform each scene's English transcript into crisp, dramatic spoken Burmese movie recap storytelling (မြန်မာနောက်ခံစကားပြော).
- Keep narration tight and punchy so it fits comfortably inside each segment's clip_duration_sec (speed 0.95x–1.10x).`
        : `MODE: LINE-BY-LINE FAITHFUL TRANSLATION (ဘာသာပြန် — Keep original timing 1:1)
- Preserve core dialogue meaning for every single segment ID while staying concise enough to match clip_duration_sec timing.`;

      const systemInstruction = `You are a CONTEXT-AWARE BURMESE NARRATION TRANSLATOR.
Translate ONLY the CURRENT English items into smooth, natural spoken Burmese that sounds as if it was originally spoken by a fluent Burmese movie narrator.

${modeDirective}

STRICT TIMING & CHARACTER BUDGET RULE (CRITICAL):
- Every item provides "clip_duration_sec" and "max_burmese_chars" (~9 Burmese characters per second at the chosen narrator speed).
- You MUST write a concise spoken Burmese line whose total character count stays AT OR BELOW "max_burmese_chars" so the Burmese voiceover fits inside "clip_duration_sec" without slowing down the video.
- Drop filler words and long redundant clauses; keep names, actions, and dramatic meaning clear and natural.

NATIVE BURMESE NARRATOR STYLE:
- Use natural spoken Burmese narrator phrasing (ဖြစ်ပါတယ်၊ လုပ်ခဲ့တယ်၊ ဆိုပြီး) instead of stiff literary Burmese (၎င်း၊ ဖြစ်လေသည်).
- Keep Burmese pronouns, kinship terms, honorifics, names, and relationships contextually consistent.

HARD RULES:
1. Keep every CURRENT ID exactly once, in order. Do not merge or split IDs.
2. Context is READ-ONLY. Never copy events from previous/next context into a current ID.
3. Return JSON only with top-level key "items". Each item must contain integer "id" and non-empty string "translation".
4. NEVER include Georgian, Cyrillic, Devanagari, or stray foreign script characters inside Burmese words.`;

      const itemsWithBudget = current.map(
        (item: {
          id: number;
          start?: number;
          end?: number;
          video_start?: number;
          video_end?: number;
          source_text: string;
        }) => {
          const s = Number(item.video_start ?? item.start ?? 0);
          const e = Number(item.video_end ?? item.end ?? s + 4.2);
          const clipDur = Number(Math.max(1.2, e - s).toFixed(2));
          const maxBurmeseChars = Math.max(
            10,
            Math.floor(clipDur * 9 * rateMultiplier)
          );
          return {
            id: item.id,
            clip_duration_sec: clipDur,
            max_burmese_chars: maxBurmeseChars,
            source_text: item.source_text,
          };
        }
      );

      const prompt = `STORY CONTEXT MEMORY (READ-ONLY):
${JSON.stringify(storyContext || {}, null, 2)}

PREVIOUS CONTEXT (READ-ONLY):
${JSON.stringify(previousContext || [])}

CURRENT ITEMS TO TRANSLATE (Strictly obey max_burmese_chars for each ID):
${JSON.stringify(itemsWithBudget, null, 2)}

NEXT CONTEXT (READ-ONLY):
${JSON.stringify(nextContext || [])}`;

      const payload = await callGeminiJsonWithRetry<{
        items?: Array<{ id: number; translation: string }>;
      }>({
        model: GEMINI_MODELS.BULK_FLASH_LITE,
        contextLabel: "translate-batch",
        estimatedInputTokens: estimateInputTokens({
          text: `${systemInstruction}\n${prompt}`,
        }),
        onProgress: responder.onProgress,
        invokeGemini: async (activeModel) =>
          ai.models.generateContent({
            model: activeModel,
            contents: prompt,
            config: {
              systemInstruction,
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  items: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        id: { type: Type.INTEGER },
                        translation: { type: Type.STRING },
                      },
                      required: ["id", "translation"],
                    },
                  },
                },
                required: ["items"],
              },
            },
          }),
        validateParsed: (obj) =>
          Boolean(obj && Array.isArray(obj.items) && obj.items.length > 0),
      });

      const warnings: string[] = [];
      const cleanedItems = (payload.items || []).map(
        (item: { id: number; translation: string }) => {
          let tr = sanitizeTranslationText(item.translation);
          const foreign = detectForeignLetters(tr);
          if (foreign.length > 0) {
            for (const fch of foreign) {
              tr = tr.split(fch).join("");
            }
            warnings.push(
              `ID ${String(item.id).padStart(5, "0")}: removed letters of another script (${foreign.join(" ")})`
            );
          }
          return {
            id: item.id,
            translation: tr,
            foreignScriptCleaned: foreign.length > 0,
          };
        }
      );

      return responder.sendResult({ items: cleanedItems, warnings });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "translate-batch");
      return responder.sendError(friendly.status, friendly);
    }
  });

  // 2b. Auto-Shorten Oversized Burmese Narration Line to Fit Clip Duration
  app.post("/api/recap/shorten-line", async (req, res) => {
    const responder = createProgressResponder(req, res);
    try {
      const {
        sourceText,
        currentBurmese,
        clipDurationSec,
        maxBurmeseChars,
        actualAudioDurationSec,
        storyContext,
      } = req.body;

      const cleanCurrent = String(currentBurmese || "").trim();
      const cleanSource = String(sourceText || "").trim();
      if (!cleanCurrent && !cleanSource) {
        return responder.sendError(400, {
          error: "Burmese or English text is required.",
        });
      }

      const clipDur = Math.max(0.8, Number(clipDurationSec) || 4.0);
      const budget = Math.max(8, Math.round(Number(maxBurmeseChars) || clipDur * 8));
      const measuredDur = Number(actualAudioDurationSec) || clipDur * 1.3;

      const ai = getGenAIClient();
      const prompt = `Shorten this spoken Burmese movie narrator line so its TTS audio fits inside ${clipDur.toFixed(2)} seconds.
Currently the spoken TTS took ${measuredDur.toFixed(2)} seconds, which is too long for the ${clipDur.toFixed(2)}s video clip.

STRICT REQUIREMENTS:
1. Keep the core meaning, character names, and key action intact.
2. Rewrite in crisp, natural spoken Burmese (မြန်မာနောက်ခံစကားပြော).
3. Target length MUST be AT OR BELOW ${budget} Burmese characters (tight, concise phrasing; remove filler words).
4. Return JSON with key "translation" only (no foreign scripts).

CHARACTER/STORY CONTEXT:
${JSON.stringify(storyContext?.name_consistency || [])}

ENGLISH SOURCE:
${cleanSource}

CURRENT LONG BURMESE LINE:
${cleanCurrent}`;

      const parsed = await callGeminiJsonWithRetry<{ translation?: string }>({
        model: GEMINI_MODELS.BULK_FLASH_LITE,
        contextLabel: "shorten-line",
        estimatedInputTokens: estimateInputTokens({ text: prompt }),
        onProgress: responder.onProgress,
        invokeGemini: async (activeModel) =>
          ai.models.generateContent({
            model: activeModel,
            contents: prompt,
            config: {
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  translation: { type: Type.STRING },
                },
                required: ["translation"],
              },
            },
          }),
        validateParsed: (obj) =>
          Boolean(
            obj && typeof obj.translation === "string" && obj.translation.trim().length > 0
          ),
      });

      let tr = sanitizeTranslationText(parsed.translation || cleanCurrent);
      const foreign = detectForeignLetters(tr);
      for (const fch of foreign) {
        tr = tr.split(fch).join("");
      }

      return responder.sendResult({ translation: tr.trim() || cleanCurrent });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "shorten-line");
      return responder.sendError(friendly.status, friendly);
    }
  });

  // 2c. Lightly polish user's own script (spelling & natural spoken flow only, same IDs preserved)
  app.post("/api/recap/polish-script", async (req, res) => {
    const responder = createProgressResponder(req, res);
    try {
      const { scenes } = req.body;
      if (!Array.isArray(scenes) || scenes.length === 0) {
        return responder.sendError(400, {
          error: "Script scenes array is required.",
        });
      }

      const cleanScenes = scenes
        .slice(0, 120)
        .map((s: { id: number; text: string }) => ({
          id: Number(s.id),
          text: String(s.text || "").trim(),
        }))
        .filter((s) => Number.isFinite(s.id) && s.text.length > 0);

      const ai = getGenAIClient();
      const prompt = `You are a careful Burmese and English copy-editor for movie narration scripts.
Lightly polish the spelling, punctuation, and spoken narration flow of each scene line below.
STRICT RULES:
1. Keep the EXACT SAME language as each input line (do NOT translate English to Burmese or Burmese to English).
2. Fix typos, broken Myanmar Unicode stacking/spaces, and awkward phrasing ONLY — do NOT rewrite story events, do NOT add new facts, and do NOT summarize away the creator's words.
3. Preserve every integer id 1:1.

INPUT SCENES:
${JSON.stringify(cleanScenes, null, 2)}`;

      interface PolishResult {
        items?: Array<{ id: number; text: string }>;
      }

      const parsed = await callGeminiJsonWithRetry<PolishResult>({
        model: GEMINI_MODELS.BULK_FLASH_LITE,
        contextLabel: "polish-script",
        estimatedInputTokens: estimateInputTokens({ text: prompt }),
        onProgress: responder.onProgress,
        invokeGemini: async (activeModel) =>
          ai.models.generateContent({
            model: activeModel,
            contents: prompt,
            config: {
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  items: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        id: { type: Type.INTEGER },
                        text: { type: Type.STRING },
                      },
                      required: ["id", "text"],
                    },
                  },
                },
                required: ["items"],
              },
            },
          }),
        validateParsed: (obj) =>
          Boolean(obj && Array.isArray(obj.items) && obj.items.length > 0),
      });

      return responder.sendResult({ items: parsed.items || [] });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "polish-script");
      return responder.sendError(friendly.status, friendly);
    }
  });

  // 2d. Map user's own script scenes to the best-matching timestamps of an analyzed video
  app.post("/api/recap/match-script-video", async (req, res) => {
    const responder = createProgressResponder(req, res);
    try {
      const { scriptScenes, videoSegments, totalDurationSec } = req.body;
      if (!Array.isArray(scriptScenes) || scriptScenes.length === 0) {
        return responder.sendError(400, { error: "scriptScenes array is required." });
      }
      if (!Array.isArray(videoSegments) || videoSegments.length === 0) {
        return responder.sendError(400, { error: "videoSegments array is required." });
      }

      const cleanedScript = scriptScenes.slice(0, 120).map(
        (s: { id: number; text: string; startPinnedSec?: number | null }) => ({
          id: Number(s.id),
          text: String(s.text || "").trim(),
          startPinnedSec:
            s.startPinnedSec !== undefined &&
            s.startPinnedSec !== null &&
            Number.isFinite(Number(s.startPinnedSec))
              ? Number(s.startPinnedSec)
              : null,
        })
      );

      const cleanedVideo = videoSegments.slice(0, 200).map(
        (v: { id: number; start: number; end: number; text: string }) => ({
          id: Number(v.id),
          start: Number(v.start) || 0,
          end: Number(v.end) || 0,
          text: String(v.text || "").trim(),
        })
      );

      const maxVideoEnd = Math.max(
        Number(totalDurationSec) || 0,
        cleanedVideo.reduce((m, v) => Math.max(m, v.end), 0),
        cleanedScript.length * 4
      );

      const ai = getGenAIClient();
      const prompt = `Match each user narration script scene (Burmese or English) chronologically to the best-matching timestamp window [start, end] inside the analyzed video.
RULES:
1. If a script scene has startPinnedSec != null, you MUST start its window at startPinnedSec (or within 0.2s of it) and pick an end timestamp >= start + 3.5s.
2. For unpinned scenes, map them in strict chronological order across 0 .. ${maxVideoEnd.toFixed(1)}s based on semantic overlap with the video segments.
3. Return one entry per script scene id, with numeric start < end within [0, ${maxVideoEnd.toFixed(1)}].

VIDEO SEGMENTS:
${JSON.stringify(cleanedVideo, null, 2)}

USER SCRIPT SCENES:
${JSON.stringify(cleanedScript, null, 2)}`;

      interface MatchResult {
        matches?: Array<{ id: number; start: number; end: number }>;
      }

      const parsed = await callGeminiJsonWithRetry<MatchResult>({
        model: GEMINI_MODELS.BULK_FLASH_LITE,
        contextLabel: "match-script-video",
        estimatedInputTokens: estimateInputTokens({ text: prompt }),
        onProgress: responder.onProgress,
        invokeGemini: async (activeModel) =>
          ai.models.generateContent({
            model: activeModel,
            contents: prompt,
            config: {
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  matches: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        id: { type: Type.INTEGER },
                        start: { type: Type.NUMBER },
                        end: { type: Type.NUMBER },
                      },
                      required: ["id", "start", "end"],
                    },
                  },
                },
                required: ["matches"],
              },
            },
          }),
        validateParsed: (obj) =>
          Boolean(obj && Array.isArray(obj.matches) && obj.matches.length > 0),
      });

      return responder.sendResult({ matches: parsed.matches || [] });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "match-script-video");
      return responder.sendError(friendly.status, friendly);
    }
  });

  // 3. Per-ID Alignment Audit Pass (ported from recap_planner.py audit_batch)
  app.post("/api/recap/audit-batch", async (req, res) => {
    const responder = createProgressResponder(req, res);
    try {
      const { items, storyContext } = req.body;
      if (!Array.isArray(items) || items.length === 0) {
        return responder.sendError(400, { error: "Items to audit are required." });
      }

      const ai = getGenAIClient();
      const prompt = `You are a BURMESE MOVIE RECAP ALIGNMENT AUDITOR.
Inspect each ID's English source_text and current Burmese translation against the Story Context Memory.
Check for:
1. Omitted visual events, names, or numbers.
2. Content shifted into a neighboring ID.
3. Stiff literary Burmese phrasing that should be natural spoken Burmese narrator phrasing.
4. Any stray non-Myanmar characters.

If an item is already accurate and natural, keep the translation and mark status="VERIFIED".
If you improve or repair it, return the repaired Burmese translation and mark status="REPAIRED" with a short note.

STORY CONTEXT MEMORY:
${JSON.stringify(storyContext || {})}

ITEMS TO AUDIT:
${JSON.stringify(
  items.map((x: { id: number; source_text: string; translation: string }) => ({
    id: x.id,
    source_text: x.source_text,
    translation: x.translation,
  })),
  null,
  2
)}`;

      const parsed = await callGeminiJsonWithRetry<{
        auditedItems?: Array<{
          id: number;
          translation: string;
          status: string;
          auditNote: string;
        }>;
      }>({
        model: GEMINI_MODELS.BULK_FLASH_LITE,
        contextLabel: "audit-batch",
        estimatedInputTokens: estimateInputTokens({ text: prompt }),
        onProgress: responder.onProgress,
        invokeGemini: async (activeModel) =>
          ai.models.generateContent({
            model: activeModel,
            contents: prompt,
            config: {
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  auditedItems: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        id: { type: Type.INTEGER },
                        translation: { type: Type.STRING },
                        status: { type: Type.STRING },
                        auditNote: { type: Type.STRING },
                      },
                      required: ["id", "translation", "status", "auditNote"],
                    },
                  },
                },
                required: ["auditedItems"],
              },
            },
          }),
        validateParsed: (obj) => Boolean(obj && Array.isArray(obj.auditedItems)),
      });

      return responder.sendResult(parsed);
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "audit-batch");
      return responder.sendError(friendly.status, friendly);
    }
  });

  // 4. Audio / Video Speech Transcription (using configurable GEMINI_MODELS.TRANSCRIBE)
  app.post("/api/recap/transcribe", async (req, res) => {
    const responder = createProgressResponder(req, res);
    try {
      const { base64Audio, mimeType } = req.body;
      if (!base64Audio || !mimeType) {
        return responder.sendError(400, {
          error: "base64Audio and mimeType are required.",
        });
      }

      const ai = getGenAIClient();
      const estAudioTokens = Math.max(
        500,
        Math.round(String(base64Audio).length / 400)
      );

      const response = await callGeminiWithQuota({
        model: GEMINI_MODELS.TRANSCRIBE,
        contextLabel: "transcribe",
        estimatedInputTokens: estAudioTokens,
        onProgress: responder.onProgress,
        invoke: async (activeModel) =>
          ai.models.generateContent({
            model: activeModel,
            contents: {
              parts: [
                {
                  inlineData: {
                    mimeType,
                    data: base64Audio,
                  },
                },
                {
                  text: "Transcribe this English movie recap narration clearly and accurately into sentences.",
                },
              ],
            },
          }),
      });

      return responder.sendResult({
        transcriptText: (response.text || "").trim(),
      });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "transcribe");
      return responder.sendError(friendly.status, friendly);
    }
  });

  // 5. Burmese Narrator TTS Voice Synthesis (Primary: Microsoft Edge Neural TTS, Fallback: Gemini TTS)
  app.post("/api/recap/tts", handleRecapTtsRequest);

  // 6. Veo 3 Video Generation from Text — Step 1: Start Operation
  app.post("/api/recap/veo-start", async (req, res) => {
    try {
      const { prompt, aspectRatio, resolution } = req.body;
      const cleanPrompt = String(prompt || "").trim();
      if (!cleanPrompt) {
        return res
          .status(400)
          .json({ error: "A text prompt is required to generate video." });
      }

      const validAspectRatio: "16:9" | "9:16" =
        aspectRatio === "9:16" ? "9:16" : "16:9";
      const validResolution: "720p" | "1080p" =
        resolution === "1080p" ? "1080p" : "720p";

      const ai = getGenAIClient();
      const operation = await callGeminiWithQuota({
        model: GEMINI_MODELS.VEO,
        contextLabel: "veo-start",
        estimatedInputTokens: estimateInputTokens({ text: cleanPrompt }),
        invoke: async () =>
          ai.models.generateVideos({
            model: GEMINI_MODELS.VEO,
            prompt: cleanPrompt,
            config: {
              numberOfVideos: 1,
              resolution: validResolution,
              aspectRatio: validAspectRatio,
            },
          }),
      });

      return res.json({
        operationName: operation.name,
        model: GEMINI_MODELS.VEO,
        aspectRatio: validAspectRatio,
      });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "veo-start");
      return res.status(friendly.status).json(friendly);
    }
  });

  // 7. Veo 3 Video Generation — Step 2: Poll Operation Status
  app.post("/api/recap/veo-status", async (req, res) => {
    try {
      const { operationName } = req.body;
      if (!operationName) {
        return res.status(400).json({ error: "operationName is required." });
      }

      const ai = getGenAIClient();
      const op = new GenerateVideosOperation();
      op.name = String(operationName);
      const updated = await callGeminiWithQuota({
        model: GEMINI_MODELS.VEO,
        contextLabel: "veo-status",
        estimatedInputTokens: 64,
        invoke: async () => ai.operations.getVideosOperation({ operation: op }),
      });

      return res.json({
        done: Boolean(updated.done),
        error: updated.error ? String(updated.error.message || updated.error) : null,
      });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "veo-status");
      return res.status(friendly.status).json(friendly);
    }
  });

  // 8. Veo 3 Video Generation — Step 3: Download Completed Video Stream
  app.post("/api/recap/veo-download", async (req, res) => {
    try {
      const { operationName } = req.body;
      if (!operationName) {
        return res.status(400).json({ error: "operationName is required." });
      }

      const apiKey = process.env.GEMINI_API_KEY || "";
      const ai = getGenAIClient();
      const op = new GenerateVideosOperation();
      op.name = String(operationName);
      const updated = await ai.operations.getVideosOperation({ operation: op });

      const uri = updated.response?.generatedVideos?.[0]?.video?.uri;
      if (!uri) {
        return res.status(404).json({
          error: "Generated video URI not found in completed operation.",
        });
      }

      const videoRes = await fetch(uri, {
        headers: {
          "x-goog-api-key": apiKey,
        },
      });

      if (!videoRes.ok || !videoRes.body) {
        return res
          .status(videoRes.status || 502)
          .json({ error: `Failed to download generated video (${videoRes.statusText})` });
      }

      res.setHeader("Content-Type", "video/mp4");
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="veo_recap_scene.mp4"'
      );

      await videoRes.body.pipeTo(
        new WritableStream({
          write(chunk) {
            res.write(chunk);
          },
          close() {
            res.end();
          },
        })
      );
    } catch (error: unknown) {
      const msg =
        error instanceof Error ? error.message : "Failed to download generated Veo video";
      if (!res.headersSent) {
        return res.status(500).json({ error: msg });
      }
      res.end();
    }
  });

  // 9. Text-to-Scene Storyboard & Burmese Narration Generator (Bulk Flash-Lite)
  app.post("/api/recap/free-scene-script", async (req, res) => {
    const responder = createProgressResponder(req, res);
    try {
      const { prompt, movieTitle } = req.body;
      const cleanPrompt = String(prompt || "").trim();
      if (!cleanPrompt) {
        return responder.sendError(400, { error: "Prompt is required." });
      }

      const ai = getGenAIClient();
      const fullPrompt = `Create a 3-shot cinematic movie recap scene sequence from this prompt for "${movieTitle || "Movie Recap"}":
Prompt: "${cleanPrompt}"

For each shot, provide:
- shotTitle: Short English camera direction (e.g. "WIDE ANAMORPHIC PUSH-IN")
- englishNarration: 1 vivid sentence of English movie recap narration
- burmeseNarration: Natural spoken Burmese movie narrator translation (မြန်မာနောက်ခံစကားပြော)
- accentHex: Hex color matching the shot mood (e.g. "#3B82F6", "#F59E0B", "#10B981")`;

      const parsed = await callGeminiJsonWithRetry<{ shots?: unknown[] }>({
        model: GEMINI_MODELS.BULK_FLASH_LITE,
        contextLabel: "free-scene-script",
        estimatedInputTokens: estimateInputTokens({ text: fullPrompt }),
        onProgress: responder.onProgress,
        invokeGemini: async (activeModel) =>
          ai.models.generateContent({
            model: activeModel,
            contents: fullPrompt,
            config: {
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  shots: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        shotTitle: { type: Type.STRING },
                        englishNarration: { type: Type.STRING },
                        burmeseNarration: { type: Type.STRING },
                        accentHex: { type: Type.STRING },
                      },
                      required: [
                        "shotTitle",
                        "englishNarration",
                        "burmeseNarration",
                        "accentHex",
                      ],
                    },
                  },
                },
                required: ["shots"],
              },
            },
          }),
        validateParsed: (obj) => Boolean(obj && Array.isArray(obj.shots)),
      });

      return responder.sendResult(parsed);
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "free-scene-script");
      return responder.sendError(friendly.status, friendly);
    }
  });

  // 10. GitHub Repository Status & Direct Push (https://github.com/thetkomaung9/myanmarmovierecap.git)
  app.get("/api/github/status", async (_req, res) => {
    try {
      const { stdout: branchOut } = await execFileAsync("git", [
        "rev-parse",
        "--abbrev-ref",
        "HEAD",
      ]);
      const { stdout: commitOut } = await execFileAsync("git", [
        "log",
        "-1",
        "--oneline",
      ]);
      const { stdout: remoteOut } = await execFileAsync("git", [
        "remote",
        "get-url",
        "origin",
      ]);
      const { stdout: filesOut } = await execFileAsync("git", ["ls-files"]);
      const trackedFiles = filesOut
        .trim()
        .split("\n")
        .filter(Boolean);

      return res.json({
        branch: branchOut.trim(),
        latestCommit: commitOut.trim(),
        remoteUrl: remoteOut.trim(),
        trackedFileCount: trackedFiles.length,
        trackedFiles,
      });
    } catch (error: unknown) {
      const msg =
        error instanceof Error ? error.message : "Failed to inspect git status";
      return res.status(500).json({ error: msg });
    }
  });

  app.post("/api/github/push", async (req, res) => {
    try {
      const { githubToken, repoUrl, branch, commitMessage } = req.body;
      const targetRepo = String(
        repoUrl || "https://github.com/thetkomaung9/myanmarmovierecap.git"
      ).trim();
      const targetBranch = String(branch || "main").trim();
      const token = String(githubToken || "").trim();

      if (!token) {
        return res.status(400).json({
          error:
            "Please provide a GitHub Personal Access Token (PAT) with repo/contents write permission to push directly.",
        });
      }

      // Stage and commit any latest changes before pushing
      await execFileAsync("git", ["add", "."]);
      try {
        await execFileAsync("git", [
          "commit",
          "-m",
          String(
            commitMessage ||
              "feat: update RecapMM Studio (English to Myanmar Movie Recap & Smart Sync)"
          ),
        ]);
      } catch {
        // Working tree already clean
      }

      await execFileAsync("git", ["remote", "set-url", "origin", targetRepo]);

      // Use ephemeral HTTP extraheader so the token is never saved in .git/config
      const basicAuth = Buffer.from(`x-access-token:${token}`).toString("base64");
      const { stdout, stderr } = await execFileAsync("git", [
        "-c",
        `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basicAuth}`,
        "push",
        "-u",
        "origin",
        `HEAD:refs/heads/${targetBranch}`,
        "--force",
      ]);

      return res.json({
        success: true,
        repoUrl: targetRepo,
        branch: targetBranch,
        output: `${stdout}\n${stderr}`.trim() || "Pushed successfully to origin/main.",
      });
    } catch (error: unknown) {
      const rawMsg =
        error instanceof Error ? error.message : "Git push failed";
      // Redact any base64 header from error output
      const safeMsg = rawMsg.replace(/basic\s+[A-Za-z0-9+/=]+/gi, "basic [REDACTED]");
      return res.status(500).json({ error: safeMsg });
    }
  });

  app.get("/api/github/archive", async (_req, res) => {
    try {
      const archivePath = "/tmp/myanmarmovierecap-source.tar.gz";
      await execFileAsync("git", [
        "archive",
        "--format=tar.gz",
        "-o",
        archivePath,
        "HEAD",
      ]);
      return res.download(archivePath, "myanmarmovierecap-source.tar.gz");
    } catch (error: unknown) {
      const msg =
        error instanceof Error ? error.message : "Failed to create git archive";
      return res.status(500).json({ error: msg });
    }
  });

  // 10a-meta. Lightweight YouTube duration probe for multi-part range preview
  app.get("/api/recap/youtube-meta", async (req, res) => {
    try {
      const youtubeUrl = String(req.query.youtubeUrl || req.query.url || "");
      const videoId = extractYoutubeVideoId(youtubeUrl);
      if (!videoId) {
        return res.status(400).json({ error: "Invalid YouTube URL." });
      }
      const durationSec = await probeYoutubeDurationSec(videoId);
      return res.json({
        videoId,
        durationSec: durationSec && durationSec > 0 ? Math.round(durationSec) : null,
      });
    } catch (error: unknown) {
      return res.status(500).json({
        error: error instanceof Error ? error.message : "Failed to probe YouTube metadata",
      });
    }
  });

  // 10b. YouTube URL Video Understanding & Timestamped Transcription (LOW resolution + sequential chunks > 10m + optional partRange)
  app.post("/api/recap/analyze-youtube", async (req, res) => {
    const responder = createProgressResponder(req, res);
    try {
      const {
        youtubeUrl,
        mode,
        targetMinutes,
        partRange,
        partIndex,
        partCount,
        previousPartsSummary,
      } = req.body;
      const videoId = extractYoutubeVideoId(String(youtubeUrl || ""));
      if (!videoId) {
        return responder.sendError(400, {
          code: "INVALID_LINK",
          error:
            "Invalid YouTube URL. Please enter a valid youtube.com/watch?v=..., youtu.be/..., or youtube.com/shorts/... link.",
          errorMm:
            "YouTube လင့်ခ် မှားယွင်းနေပါသည်။ မှန်ကန်သော youtube.com/watch?v=... သို့မဟုတ် youtu.be/... လင့်ခ်ကို ထည့်သွင်းပေးပါ။",
        });
      }

      const normalizedUrl = `https://www.youtube.com/watch?v=${videoId}`;
      const isRecapMode = mode !== "translate";
      const desiredMinutes = Math.max(1, Math.min(20, Number(targetMinutes) || 5));

      const parsedPartRange =
        partRange &&
        Number.isFinite(Number(partRange.startSec)) &&
        Number.isFinite(Number(partRange.endSec)) &&
        Number(partRange.endSec) > Number(partRange.startSec)
          ? {
              startSec: Math.max(0, Math.round(Number(partRange.startSec))),
              endSec: Math.round(Number(partRange.endSec)),
            }
          : null;

      responder.onProgress({
        stage: "probing_video",
        message: "Checking YouTube video runtime to optimize token usage...",
      });
      const knownDurationSec = await probeYoutubeDurationSec(videoId);

      const parsed = await analyzeVideoWithLowResAndChunking({
        contextLabel: parsedPartRange
          ? `analyze-youtube-part-${partIndex || 1}`
          : "analyze-youtube",
        fileUri: normalizedUrl,
        sourceLabel: "this YouTube video",
        knownDurationSec,
        isRecapMode,
        desiredMinutes,
        partRange: parsedPartRange,
        partIndex: partIndex ? Number(partIndex) : undefined,
        partCount: partCount ? Number(partCount) : undefined,
        previousPartsSummary:
          typeof previousPartsSummary === "string"
            ? previousPartsSummary
            : undefined,
        onProgress: responder.onProgress,
        signal: responder.signal,
      });

      const segments = parsed.segments || [];
      const maxSegEndSec = segments.reduce(
        (max, s) => Math.max(max, Number(s.end) || 0),
        0
      );
      const rawSourceMin = Number(parsed.sourceDurationMinutes);
      const actualVideoMinutes =
        knownDurationSec && knownDurationSec > 0
          ? knownDurationSec / 60
          : Number.isFinite(rawSourceMin) && rawSourceMin > 0
          ? rawSourceMin
          : Math.max(0.1, maxSegEndSec / 60);
      const activeSpanMinutes = parsedPartRange
        ? Math.max(0.1, (parsedPartRange.endSec - parsedPartRange.startSec) / 60)
        : actualVideoMinutes;
      const effectiveTargetMinutes = Number(
        Math.min(desiredMinutes, Math.max(0.1, activeSpanMinutes)).toFixed(2)
      );

      return responder.sendResult({
        ...parsed,
        sourceDurationMinutes: Number(actualVideoMinutes.toFixed(2)),
        effectiveTargetMinutes,
        videoId,
        normalizedUrl,
        thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "analyze-youtube");
      return responder.sendError(friendly.status, friendly);
    }
  });

  // 10c. Video File Upload (MP4 / MOV / WEBM) -> Gemini Files API -> LOW resolution + sequential chunks > 10m
  app.post("/api/recap/upload-video", async (req, res) => {
    const responder = createProgressResponder(req, res);
    const rawHeaderName = String(req.headers["x-file-name"] || "uploaded_video.mp4");
    let rawName = rawHeaderName;
    try {
      rawName = decodeURIComponent(rawHeaderName);
    } catch {
      rawName = rawHeaderName;
    }
    const mimeType = String(req.headers["x-mime-type"] || "video/mp4");
    const mode = String(req.headers["x-mode"] || "recap");
    const targetMinutes = Math.max(
      1,
      Math.min(20, Number(req.headers["x-target-minutes"]) || 5)
    );
    const headerDurationSec = Number(req.headers["x-duration-sec"]);

    let parsedPartRange: { startSec: number; endSec: number } | null = null;
    if (req.headers["x-part-range"]) {
      try {
        const pr = JSON.parse(String(req.headers["x-part-range"]));
        if (
          pr &&
          Number.isFinite(Number(pr.startSec)) &&
          Number.isFinite(Number(pr.endSec)) &&
          Number(pr.endSec) > Number(pr.startSec)
        ) {
          parsedPartRange = {
            startSec: Math.max(0, Math.round(Number(pr.startSec))),
            endSec: Math.round(Number(pr.endSec)),
          };
        }
      } catch {
        // Ignore malformed optional part range header
      }
    }
    const partIndex = req.headers["x-part-index"]
      ? Number(req.headers["x-part-index"])
      : undefined;
    const partCount = req.headers["x-part-count"]
      ? Number(req.headers["x-part-count"])
      : undefined;
    let previousPartsSummary: string | undefined;
    if (req.headers["x-previous-parts-summary"]) {
      try {
        previousPartsSummary = decodeURIComponent(
          String(req.headers["x-previous-parts-summary"])
        );
      } catch {
        previousPartsSummary = String(req.headers["x-previous-parts-summary"]);
      }
    }

    const extMatch = path.extname(rawName).toLowerCase();
    const safeExt = [".mp4", ".mov", ".webm"].includes(extMatch)
      ? extMatch
      : ".mp4";
    const tmpFilePath = `/tmp/recap_upload_${Date.now()}_${Math.random()
      .toString(36)
      .slice(2, 7)}${safeExt}`;

    try {
      const maxBytes = 350 * 1024 * 1024;
      let totalBytes = 0;

      await new Promise<void>((resolve, reject) => {
        const writeStream = fs.createWriteStream(tmpFilePath);
        req.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            writeStream.destroy();
            reject(new Error("File size exceeds 350MB upload limit."));
          }
        });
        req.on("error", (err) => {
          writeStream.destroy();
          reject(err);
        });
        writeStream.on("error", reject);
        writeStream.on("finish", resolve);
        req.pipe(writeStream);
      });

      if (totalBytes === 0) {
        return responder.sendError(400, {
          code: "EMPTY_FILE",
          error: "Uploaded video file is empty.",
          errorMm: "တင်ထားသော ဗီဒီယိုဖိုင်သည် အလွတ်ဖြစ်နေပါသည်။",
        });
      }

      responder.onProgress({
        stage: "uploading_files_api",
        message: `Uploading ${(totalBytes / 1048576).toFixed(1)} MB video to Gemini Files API...`,
      });

      const ai = getGenAIClient();
      const uploaded = await ai.files.upload({
        file: tmpFilePath,
        config: {
          mimeType,
          displayName: rawName.slice(0, 80),
        },
      });

      if (!uploaded.name) {
        throw new Error("Gemini Files API did not return a file resource name.");
      }

      // Poll until ACTIVE
      let fileInfo = await ai.files.get({ name: uploaded.name });
      let pollCount = 0;
      while (fileInfo.state === "PROCESSING" && pollCount < 72) {
        responder.onProgress({
          stage: "processing_file",
          message: "Waiting for Gemini Files API to finish preparing video...",
        });
        await new Promise((r) => setTimeout(r, 2500));
        fileInfo = await ai.files.get({ name: uploaded.name });
        pollCount++;
      }

      if (fileInfo.state === "FAILED") {
        throw new Error("Gemini failed to process this video file format.");
      }
      if (fileInfo.state !== "ACTIVE" || !fileInfo.uri) {
        throw new Error("Video processing timed out. Try a shorter MP4/MOV/WEBM clip.");
      }

      const geminiDurationSec = parseIsoOrSecondsDuration(
        fileInfo.videoMetadata?.videoDuration
      );
      const knownDurationSec =
        geminiDurationSec ||
        (Number.isFinite(headerDurationSec) && headerDurationSec > 0
          ? headerDurationSec
          : null);

      const isRecapMode = mode !== "translate";
      const parsed = await analyzeVideoWithLowResAndChunking({
        contextLabel: parsedPartRange
          ? `upload-video-part-${partIndex || 1}`
          : "upload-video",
        fileUri: fileInfo.uri,
        mimeType: fileInfo.mimeType || mimeType,
        sourceLabel: `this uploaded video (${rawName})`,
        knownDurationSec,
        isRecapMode,
        desiredMinutes: targetMinutes,
        partRange: parsedPartRange,
        partIndex,
        partCount,
        previousPartsSummary,
        onProgress: responder.onProgress,
        signal: responder.signal,
      });

      const segments = parsed.segments || [];
      const maxSegEndSec = segments.reduce(
        (max, s) => Math.max(max, Number(s.end) || 0),
        0
      );
      const rawSourceMin = Number(parsed.sourceDurationMinutes);
      const actualVideoMinutes =
        knownDurationSec && knownDurationSec > 0
          ? knownDurationSec / 60
          : Number.isFinite(rawSourceMin) && rawSourceMin > 0
          ? rawSourceMin
          : Math.max(0.1, maxSegEndSec / 60);
      const activeSpanMinutes = parsedPartRange
        ? Math.max(0.1, (parsedPartRange.endSec - parsedPartRange.startSec) / 60)
        : actualVideoMinutes;
      const effectiveTargetMinutes = Number(
        Math.min(targetMinutes, Math.max(0.1, activeSpanMinutes)).toFixed(2)
      );

      return responder.sendResult({
        ...parsed,
        sourceDurationMinutes: Number(actualVideoMinutes.toFixed(2)),
        effectiveTargetMinutes,
        geminiFileUri: fileInfo.uri,
        geminiFileMimeType: fileInfo.mimeType || mimeType,
      });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "upload-video");
      return responder.sendError(friendly.status, friendly);
    } finally {
      fs.promises.unlink(tmpFilePath).catch(() => {});
    }
  });

  // 10c-1b. Analyze an already-uploaded Gemini Files API video URI for a specific part window
  app.post("/api/recap/analyze-uploaded-file", async (req, res) => {
    const responder = createProgressResponder(req, res);
    try {
      const {
        fileUri,
        mimeType,
        fileName,
        mode,
        targetMinutes,
        durationSec,
        partRange,
        partIndex,
        partCount,
        previousPartsSummary,
      } = req.body || {};

      const cleanUri = String(fileUri || "").trim();
      if (
        !cleanUri.startsWith("https://generativelanguage.googleapis.com/")
      ) {
        return responder.sendError(400, {
          code: "INVALID_FILE_URI",
          error: "Valid Gemini Files API URI is required.",
          errorMm: "Gemini ဗီဒီယိုဖိုင် URI မမှန်ကန်ပါ။",
        });
      }

      const isRecapMode = mode !== "translate";
      const desiredMinutes = Math.max(1, Math.min(20, Number(targetMinutes) || 5));
      const knownDurationSec =
        Number.isFinite(Number(durationSec)) && Number(durationSec) > 0
          ? Number(durationSec)
          : null;
      const parsedPartRange =
        partRange &&
        Number.isFinite(Number(partRange.startSec)) &&
        Number.isFinite(Number(partRange.endSec)) &&
        Number(partRange.endSec) > Number(partRange.startSec)
          ? {
              startSec: Math.max(0, Math.round(Number(partRange.startSec))),
              endSec: Math.round(Number(partRange.endSec)),
            }
          : null;

      const parsed = await analyzeVideoWithLowResAndChunking({
        contextLabel: `analyze-uploaded-part-${partIndex || 1}`,
        fileUri: cleanUri,
        mimeType: String(mimeType || "video/mp4"),
        sourceLabel: `this uploaded video (${String(fileName || "video.mp4")})`,
        knownDurationSec,
        isRecapMode,
        desiredMinutes,
        partRange: parsedPartRange,
        partIndex: partIndex ? Number(partIndex) : undefined,
        partCount: partCount ? Number(partCount) : undefined,
        previousPartsSummary:
          typeof previousPartsSummary === "string"
            ? previousPartsSummary
            : undefined,
        onProgress: responder.onProgress,
        signal: responder.signal,
      });

      const segments = parsed.segments || [];
      const maxSegEndSec = segments.reduce(
        (max, s) => Math.max(max, Number(s.end) || 0),
        0
      );
      const rawSourceMin = Number(parsed.sourceDurationMinutes);
      const actualVideoMinutes =
        knownDurationSec && knownDurationSec > 0
          ? knownDurationSec / 60
          : Number.isFinite(rawSourceMin) && rawSourceMin > 0
          ? rawSourceMin
          : Math.max(0.1, maxSegEndSec / 60);
      const activeSpanMinutes = parsedPartRange
        ? Math.max(0.1, (parsedPartRange.endSec - parsedPartRange.startSec) / 60)
        : actualVideoMinutes;
      const effectiveTargetMinutes = Number(
        Math.min(desiredMinutes, Math.max(0.1, activeSpanMinutes)).toFixed(2)
      );

      return responder.sendResult({
        ...parsed,
        sourceDurationMinutes: Number(actualVideoMinutes.toFixed(2)),
        effectiveTargetMinutes,
        geminiFileUri: cleanUri,
        geminiFileMimeType: String(mimeType || "video/mp4"),
      });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "analyze-uploaded-file");
      return responder.sendError(friendly.status, friendly);
    }
  });

  // 10c-2. Server-Side YouTube Video Download (max 720p MP4, 3h / 1.5GB, 24h temp TTL, Range streaming)
  startSourceCleanupScheduler();

  app.post("/api/source/youtube", (req, res) => {
    try {
      const { youtubeUrl } = req.body || {};
      const videoId = extractYoutubeVideoId(String(youtubeUrl || ""));
      if (!videoId) {
        return res.status(400).json({
          code: "INVALID_LINK",
          error:
            "Invalid YouTube URL. Please enter a valid youtube.com/watch?v=..., youtu.be/..., or youtube.com/shorts/... link.",
          errorMm:
            "YouTube လင့်ခ် မှားယွင်းနေပါသည်။ မှန်ကန်သော YouTube လင့်ခ်ကို ထည့်သွင်းပေးပါ။",
        });
      }

      const job = startYoutubeSourceDownload(videoId);
      return res.json({
        jobId: job.jobId,
        videoId: job.videoId,
        status: job.status,
        progressPercent: job.progressPercent,
        stageText: job.stageText,
        engine: job.engine,
        videoUrl: job.videoUrl,
        fileSizeBytes: job.fileSizeBytes,
        errorCode: job.errorCode,
        error: job.error,
        errorMm: job.errorMm,
        detail: job.detail,
      });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return res.status(500).json({
        code: "DOWNLOAD_INIT_ERROR",
        error: msg,
        errorMm: "YouTube ဗီဒီယို ဒေါင်းလုဒ် စတင်၍မရပါ။",
        detail: msg,
      });
    }
  });

  app.get("/api/source/youtube/:jobId/status", (req, res) => {
    const jobId = String(req.params.jobId || "");
    if (!isValidJobId(jobId)) {
      return res.status(400).json({
        code: "INVALID_JOB_ID",
        error: "Invalid download job ID.",
      });
    }
    const job = getYoutubeSourceJob(jobId);
    if (!job) {
      return res.status(404).json({
        code: "JOB_NOT_FOUND",
        error: "Download job not found or expired.",
      });
    }
    return res.json({
      jobId: job.jobId,
      videoId: job.videoId,
      status: job.status,
      progressPercent: job.progressPercent,
      stageText: job.stageText,
      engine: job.engine,
      videoUrl: job.videoUrl,
      fileSizeBytes: job.fileSizeBytes,
      durationSec: job.durationSec,
      errorCode: job.errorCode,
      error: job.error,
      errorMm: job.errorMm,
      detail: job.detail,
    });
  });

  app.get("/api/source/:jobId/video", async (req, res) => {
    const jobId = String(req.params.jobId || "");
    if (!isValidJobId(jobId)) {
      return res.status(400).json({ error: "Invalid source job ID." });
    }

    const job = getYoutubeSourceJob(jobId);
    const candidatePath =
      job?.filePath || resolveSafeSourceFilePath(`${jobId}.mp4`);

    if (
      !candidatePath ||
      !candidatePath.startsWith(SOURCE_CACHE_DIR + path.sep) ||
      !fs.existsSync(candidatePath)
    ) {
      return res.status(404).json({
        error: "Downloaded source video not found or expired (24h limit).",
      });
    }

    try {
      const stat = await fs.promises.stat(candidatePath);
      const fileSize = stat.size;
      const rangeHeader = req.headers.range;

      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Type", "video/mp4");
      res.setHeader("Cache-Control", "private, max-age=3600");

      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
        if (!match) {
          res.setHeader("Content-Range", `bytes */${fileSize}`);
          return res.status(416).end();
        }
        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end = match[2]
          ? Math.min(parseInt(match[2], 10), fileSize - 1)
          : fileSize - 1;

        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          start >= fileSize ||
          end < start
        ) {
          res.setHeader("Content-Range", `bytes */${fileSize}`);
          return res.status(416).end();
        }

        const chunkSize = end - start + 1;
        res.status(206);
        res.setHeader("Content-Range", `bytes ${start}-${end}/${fileSize}`);
        res.setHeader("Content-Length", String(chunkSize));

        if (req.method === "HEAD") {
          return res.end();
        }
        return fs.createReadStream(candidatePath, { start, end }).pipe(res);
      }

      res.status(200);
      res.setHeader("Content-Length", String(fileSize));
      if (req.method === "HEAD") {
        return res.end();
      }
      return fs.createReadStream(candidatePath).pipe(res);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to stream video";
      return res.status(500).json({ error: msg });
    }
  });

  // 10d. Server-Side User Projects Persistence (survives refresh & server restarts)
  app.get("/api/projects", async (_req, res) => {
    const projects = await readStoredProjects();
    return res.json({ projects });
  });

  app.post("/api/projects", async (req, res) => {
    try {
      const { project, projects } = req.body || {};
      const incomingList: Array<{ id: string }> = Array.isArray(projects)
        ? projects.filter((p) => p && typeof p.id === "string")
        : project && typeof project.id === "string"
        ? [project]
        : [];
      if (incomingList.length === 0) {
        return res.status(400).json({ error: "Valid project object with id is required." });
      }
      const current = (await readStoredProjects()) as Array<{ id: string }>;
      for (let i = incomingList.length - 1; i >= 0; i--) {
        const item = incomingList[i];
        const idx = current.findIndex((p) => p.id === item.id);
        if (idx >= 0) {
          current[idx] = item;
        } else {
          current.unshift(item);
        }
      }
      await writeStoredProjects(current.slice(0, 60));
      return res.json({ ok: true });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Failed to save project";
      return res.status(500).json({ error: msg });
    }
  });

  app.delete("/api/projects/:id", async (req, res) => {
    try {
      const targetId = String(req.params.id || "");
      const current = (await readStoredProjects()) as Array<{ id: string }>;
      const filtered = current.filter((p) => p.id !== targetId);
      await writeStoredProjects(filtered);
      return res.json({ ok: true });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Failed to delete project";
      return res.status(500).json({ error: msg });
    }
  });

  // 10e. Story Studio Document Extraction, Storyboard & Image Generation APIs
  registerStoryStudioRoutes(app);

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const httpServer = createHttpServer(app);
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (req, socket, head) => {
    const reqUrl = req.url || "";
    if (reqUrl.startsWith("/live")) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    }
  });

  // 11. Gemini 3.8 Live API Real-Time Voice Conversation Bridge (/live)
  wss.on("connection", (clientWs, req) => {
    const parsedUrl = new URL(req.url || "/live", "http://localhost:3000");
    const requestedVoice = parsedUrl.searchParams.get("voice") || "Zephyr";
    const allowedVoices = new Set(["Puck", "Charon", "Kore", "Fenrir", "Zephyr"]);
    const voiceName = allowedVoices.has(requestedVoice)
      ? requestedVoice
      : "Zephyr";
    const mode = parsedUrl.searchParams.get("mode") || "narrator_coach";
    const projectTitle =
      parsedUrl.searchParams.get("projectTitle") || "Movie Recap Project";
    const myanmarTitle =
      parsedUrl.searchParams.get("myanmarTitle") || "";

    const modeInstructions: Record<string, string> = {
      narrator_coach:
        "Focus on helping the creator craft natural, dramatic spoken Burmese movie recap narration (မြန်မာနောက်ခံစကားပြော), improving pacing for 30fps Smart Sync windows, and refining cliffhangers.",
      story_analyst:
        "Focus on character consistency, plot state continuity, and resolving timeline questions for the movie recap.",
      live_interpreter:
        "Act as a real-time bilingual English-to-Myanmar movie recap interpreter. When the user speaks an English movie recap line, respond with the natural spoken Burmese narrator translation and brief delivery tips.",
    };

    const systemInstruction = `You are the RecapMM Studio Live Voice Director powered by Gemini Live.
Active Movie Recap Project: "${projectTitle}" (${myanmarTitle}).
Director Mode: ${modeInstructions[mode] || modeInstructions.narrator_coach}
Speak naturally, concisely, and warmly in English and Burmese (မြန်မာဘာသာ) as requested by the user.`;

    let isClosed = false;

    const sessionPromise = liveAi.live.connect({
      model: GEMINI_MODELS.LIVE,
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName },
          },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        systemInstruction,
      },
      callbacks: {
        onopen: () => {
          if (clientWs.readyState === clientWs.OPEN) {
            clientWs.send(
              JSON.stringify({
                status: "connected",
                model: GEMINI_MODELS.LIVE,
                voiceName,
              })
            );
          }
        },
        onmessage: (message: LiveServerMessage) => {
          if (clientWs.readyState !== clientWs.OPEN) return;

          const parts = message.serverContent?.modelTurn?.parts || [];
          for (const part of parts) {
            const audioBase64 = part.inlineData?.data;
            if (audioBase64) {
              clientWs.send(JSON.stringify({ audio: audioBase64 }));
            }
            if (part.text) {
              clientWs.send(JSON.stringify({ modelText: part.text }));
            }
          }

          const outTranscript =
            message.serverContent?.outputTranscription?.text;
          if (outTranscript) {
            clientWs.send(
              JSON.stringify({ outputTranscript: outTranscript })
            );
          }

          const inTranscript =
            message.serverContent?.inputTranscription?.text;
          if (inTranscript) {
            clientWs.send(
              JSON.stringify({ inputTranscript: inTranscript })
            );
          }

          if (message.serverContent?.turnComplete) {
            clientWs.send(JSON.stringify({ turnComplete: true }));
          }

          if (message.serverContent?.interrupted) {
            clientWs.send(JSON.stringify({ interrupted: true }));
          }
        },
        onerror: (err: unknown) => {
          if (clientWs.readyState === clientWs.OPEN) {
            const msg =
              err instanceof Error
                ? err.message
                : "Gemini Live session error occurred.";
            clientWs.send(JSON.stringify({ error: msg }));
          }
        },
        onclose: () => {
          if (!isClosed && clientWs.readyState === clientWs.OPEN) {
            clientWs.send(JSON.stringify({ status: "disconnected" }));
          }
        },
      },
    });

    sessionPromise.catch((err: unknown) => {
      if (clientWs.readyState === clientWs.OPEN) {
        const msg =
          err instanceof Error
            ? err.message
            : "Failed to initialize gemini-3.8-live session.";
        clientWs.send(JSON.stringify({ error: msg }));
      }
    });

    clientWs.on("message", (raw) => {
      try {
        const payload = JSON.parse(raw.toString());
        sessionPromise
          .then((session) => {
            if (isClosed) return;
            if (payload.audio) {
              session.sendRealtimeInput({
                audio: {
                  data: String(payload.audio),
                  mimeType: "audio/pcm;rate=16000",
                },
              });
            } else if (payload.text) {
              session.sendRealtimeInput({
                text: String(payload.text),
              });
            }
          })
          .catch(() => {});
      } catch {
        // Ignore malformed JSON frames
      }
    });

    clientWs.on("close", () => {
      isClosed = true;
      sessionPromise
        .then((session) => {
          session.close();
        })
        .catch(() => {});
    });
  });

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`RecapMM Studio server running on http://0.0.0.0:${PORT}`);
  });
}

if (!process.env.DISABLE_AUTO_LISTEN) {
  startServer();
}
