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

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const execFileAsync = promisify(execFile);

const DATA_DIR = path.join(__dirname, ".data");
const PROJECTS_STORE_FILE = path.join(DATA_DIR, "projects.json");

function getGenAIClient(): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

// speechMetadata, speechConfig, and Live API require v1beta in @google/genai >= 3.0.0
const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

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

class AIParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AIParseError";
  }
}

function stripJsonCodeFences(text: string): string {
  const trimmed = String(text || "").trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function parseJsonSafely<T>(rawText: string | undefined, contextLabel: string): T {
  const cleaned = stripJsonCodeFences(rawText || "");
  if (!cleaned) {
    throw new AIParseError(`Empty JSON response from Gemini (${contextLabel}).`);
  }
  try {
    return JSON.parse(cleaned) as T;
  } catch (err: unknown) {
    const parseMsg = err instanceof Error ? err.message : String(err);
    throw new AIParseError(`Invalid JSON from Gemini (${contextLabel}): ${parseMsg}`);
  }
}

function isRetryableGeminiError(error: unknown): boolean {
  if (error instanceof AIParseError) return true;
  const status = (error as { status?: number; code?: number })?.status;
  if (status === 429 || status === 500 || status === 503 || status === 504) {
    return true;
  }
  const raw = error instanceof Error ? error.message : String(error || "");
  const lower = raw.toLowerCase();
  if (/\b(429|500|503|504)\b/.test(lower)) return true;
  return (
    lower.includes("resource_exhausted") ||
    lower.includes("quota") ||
    lower.includes("rate limit") ||
    lower.includes("overloaded") ||
    lower.includes("service unavailable") ||
    lower.includes("temporarily unavailable") ||
    lower.includes("internal error") ||
    lower.includes("internal server error") ||
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("deadline_exceeded") ||
    lower.includes("etimedout") ||
    lower.includes("econnreset") ||
    lower.includes("socket hang up") ||
    lower.includes("fetch failed") ||
    lower.includes("invalid json") ||
    lower.includes("unexpected token")
  );
}

const GEMINI_RETRY_BACKOFF_MS = [2000, 5000, 10000];

async function callGeminiJsonWithRetry<T>(
  contextLabel: string,
  invokeGemini: () => Promise<string | undefined>,
  validateParsed?: (parsed: T) => boolean
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= GEMINI_RETRY_BACKOFF_MS.length; attempt++) {
    try {
      const rawText = await invokeGemini();
      const parsed = parseJsonSafely<T>(rawText, contextLabel);
      if (validateParsed && !validateParsed(parsed)) {
        throw new AIParseError(
          `Incomplete JSON payload returned by Gemini (${contextLabel}).`
        );
      }
      return parsed;
    } catch (err: unknown) {
      lastError = err;
      const canRetry =
        attempt < GEMINI_RETRY_BACKOFF_MS.length && isRetryableGeminiError(err);
      console.error(
        `[${contextLabel}] Attempt ${attempt + 1}/${GEMINI_RETRY_BACKOFF_MS.length + 1} failed:`,
        err instanceof Error ? err.message : err
      );
      if (!canRetry) {
        throw err;
      }
      const delayMs = GEMINI_RETRY_BACKOFF_MS[attempt];
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

function isRealVideoUnavailableError(raw: string): boolean {
  const lower = raw.toLowerCase();
  // Never treat transient upstream 503 / service unavailable as VIDEO_UNAVAILABLE
  if (
    /\b503\b/.test(lower) ||
    lower.includes("service unavailable") ||
    lower.includes("temporarily unavailable") ||
    lower.includes("model is overloaded")
  ) {
    return false;
  }

  return (
    /\b(video is private|private video|is private)\b/i.test(raw) ||
    /\bage[- ]restricted\b/i.test(raw) ||
    /\b(video|youtube|media|content|access)\b.{0,30}\b(restricted|unavailable|deleted|removed|blocked|not found)\b/i.test(
      raw
    ) ||
    /\b(video unavailable|requested entity was not found|copyright claim|copyright strike)\b/i.test(
      raw
    ) ||
    /\bcannot access\b|\bunable to (fetch|access) (the )?(youtube|video|url)\b/i.test(
      raw
    )
  );
}

function formatFriendlyGeminiError(
  error: unknown,
  contextLabel = "GeminiAPI"
): {
  status: number;
  code: string;
  error: string;
  errorMm: string;
  detail: string;
} {
  console.error(`[${contextLabel}]`, error);
  const raw =
    error instanceof Error ? error.message : String(error || "Unknown error");
  const lower = raw.toLowerCase();

  if (
    error instanceof AIParseError ||
    error instanceof SyntaxError ||
    lower.includes("invalid json") ||
    lower.includes("unexpected token")
  ) {
    return {
      status: 502,
      code: "AI_PARSE_ERROR",
      error:
        "Gemini returned an incomplete or malformed JSON response after retries. Please click Retry.",
      errorMm:
        "Gemini ထံမှ ပြန်လာသော ဒေတာပုံစံ မှားယွင်းနေပါသည်။ Retry နှိပ်၍ ထပ်မံကြိုးစားကြည့်ပါ။",
      detail: raw,
    };
  }

  if (
    /\b429\b/.test(lower) ||
    lower.includes("resource_exhausted") ||
    lower.includes("quota") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests")
  ) {
    return {
      status: 429,
      code: "QUOTA_EXCEEDED",
      error:
        "API quota exceeded or rate limit reached. Please wait a moment and retry, or check your Gemini API quota in Settings > Secrets.",
      errorMm:
        "API အသုံးပြုမှု ပမာဏ (Quota) ပြည့်သွားပါပြီ။ ခဏစောင့်ပြီး ပြန်လည်ကြိုးစားပါ (သို့) Settings > Secrets တွင် API Key ကို စစ်ဆေးပါ။",
      detail: raw,
    };
  }

  if (
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("deadline_exceeded") ||
    lower.includes("etimedout") ||
    /\b504\b/.test(lower)
  ) {
    return {
      status: 504,
      code: "TIMEOUT",
      error:
        "Gemini request timed out after retries. Please retry or try a shorter video.",
      errorMm:
        "Gemini ချိတ်ဆက်မှု အချိန်ကုန်သွားပါသည်။ Retry နှိပ်၍ ထပ်မံကြိုးစားပါ။",
      detail: raw,
    };
  }

  if (
    lower.includes("permission_denied") ||
    lower.includes("api_key_invalid") ||
    lower.includes("api key not valid") ||
    lower.includes("invalid api key") ||
    lower.includes("unauthenticated") ||
    /\b401\b/.test(lower)
  ) {
    return {
      status: 403,
      code: "API_KEY_INVALID",
      error:
        "Gemini API key is missing or invalid. Please check your GEMINI_API_KEY in Settings > Secrets.",
      errorMm:
        "Gemini API Key မရှိသေးပါ သို့မဟုတ် မှားယွင်းနေပါသည်။ Settings > Secrets တွင် GEMINI_API_KEY ကို စစ်ဆေးပေးပါ။",
      detail: raw,
    };
  }

  if (isRealVideoUnavailableError(raw)) {
    return {
      status: 422,
      code: "VIDEO_UNAVAILABLE",
      error:
        "This YouTube video appears private, age-restricted, deleted, or blocked from automated access. Try another public video or upload the MP4 file directly.",
      errorMm:
        "ဤ YouTube ဗီဒီယိုသည် Private ဖြစ်နေခြင်း၊ အသက်ကန့်သတ်ချက် (Age-restricted) ရှိခြင်း သို့မဟုတ် ဝင်ရောက်ကြည့်ရှုခွင့် ပိတ်ထားခြင်း ဖြစ်နိုင်ပါသည်။ အခြား Public ဗီဒီယိုလင့်ခ်ကို စမ်းကြည့်ပါ (သို့) MP4 ဖိုင်ကို တိုက်ရိုက် Upload လုပ်ပါ။",
      detail: raw,
    };
  }

  if (
    lower.includes("too long") ||
    lower.includes("exceeds") ||
    lower.includes("payload too large") ||
    lower.includes("file size") ||
    lower.includes("350mb")
  ) {
    return {
      status: 413,
      code: "VIDEO_TOO_LONG",
      error:
        "Video is too long or file exceeds the processing limit. Try a shorter video clip or Recap mode with a smaller target duration.",
      errorMm:
        "ဗီဒီယိုသည် အချိန်အလွန်ရှည်နေပါသည် (သို့) ဖိုင်ဆိုဒ် ကန့်သတ်ချက်ထက် ကျော်လွန်နေပါသည်။ ပိုမိုတိုတောင်းသော ဗီဒီယိုအပိုင်းကို အသုံးပြုကြည့်ပါ။",
      detail: raw,
    };
  }

  return {
    status: 500,
    code: "PROCESSING_ERROR",
    error: "Processing failed due to a temporary server or AI error. Please retry.",
    errorMm:
      "လုပ်ဆောင်မှု မအောင်မြင်ပါ — ယာယီ AI ချိတ်ဆက်မှု အမှားဖြစ်နိုင်သဖြင့် Retry နှိပ်၍ ထပ်မံကြိုးစားပါ။",
    detail: raw,
  };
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
    try {
      const { units, existingMemory, movieTitle } = req.body;
      if (!Array.isArray(units) || units.length === 0) {
        return res.status(400).json({ error: "Transcript units are required." });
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

      const parsed = await callGeminiJsonWithRetry<Record<string, unknown>>(
        "story-context",
        async () => {
          const response = await ai.models.generateContent({
            model: "gemini-4-hydrogen",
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
          });
          return response.text;
        },
        (obj) => Boolean(obj && Array.isArray(obj.characters) && Array.isArray(obj.plot_state))
      );

      return res.json({ memory: parsed });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "story-context");
      return res.status(friendly.status).json(friendly);
    }
  });

  // 2. Context-Aware Burmese Narration Translator (supports Recap condensed vs Translate 1:1 mode + clip char budget)
  app.post("/api/recap/translate-batch", async (req, res) => {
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
        return res.status(400).json({ error: "Current batch items are required." });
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
      }>(
        "translate-batch",
        async () => {
          const response = await ai.models.generateContent({
            model: "gemini-4-hydrogen",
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
          });
          return response.text;
        },
        (obj) => Boolean(obj && Array.isArray(obj.items) && obj.items.length > 0)
      );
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

      return res.json({ items: cleanedItems, warnings });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "translate-batch");
      return res.status(friendly.status).json(friendly);
    }
  });

  // 2b. Auto-Shorten Oversized Burmese Narration Line to Fit Clip Duration
  app.post("/api/recap/shorten-line", async (req, res) => {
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
        return res.status(400).json({ error: "Burmese or English text is required." });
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

      const parsed = await callGeminiJsonWithRetry<{ translation?: string }>(
        "shorten-line",
        async () => {
          const response = await ai.models.generateContent({
            model: "gemini-4-hydrogen",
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
          });
          return response.text;
        },
        (obj) => Boolean(obj && typeof obj.translation === "string" && obj.translation.trim().length > 0)
      );

      let tr = sanitizeTranslationText(parsed.translation || cleanCurrent);
      const foreign = detectForeignLetters(tr);
      for (const fch of foreign) {
        tr = tr.split(fch).join("");
      }

      return res.json({ translation: tr.trim() || cleanCurrent });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "shorten-line");
      return res.status(friendly.status).json(friendly);
    }
  });

  // 2c. Lightly polish user's own script (spelling & natural spoken flow only, same IDs preserved)
  app.post("/api/recap/polish-script", async (req, res) => {
    try {
      const { scenes } = req.body;
      if (!Array.isArray(scenes) || scenes.length === 0) {
        return res.status(400).json({ error: "Script scenes array is required." });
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

      const parsed = await callGeminiJsonWithRetry<PolishResult>(
        "polish-script",
        async () => {
          const response = await ai.models.generateContent({
            model: "gemini-4-hydrogen",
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
          });
          return response.text;
        },
        (obj) => Boolean(obj && Array.isArray(obj.items) && obj.items.length > 0)
      );

      return res.json({ items: parsed.items || [] });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "polish-script");
      return res.status(friendly.status).json(friendly);
    }
  });

  // 2d. Map user's own script scenes to the best-matching timestamps of an analyzed video
  app.post("/api/recap/match-script-video", async (req, res) => {
    try {
      const { scriptScenes, videoSegments, totalDurationSec } = req.body;
      if (!Array.isArray(scriptScenes) || scriptScenes.length === 0) {
        return res.status(400).json({ error: "scriptScenes array is required." });
      }
      if (!Array.isArray(videoSegments) || videoSegments.length === 0) {
        return res.status(400).json({ error: "videoSegments array is required." });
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

      const parsed = await callGeminiJsonWithRetry<MatchResult>(
        "match-script-video",
        async () => {
          const response = await ai.models.generateContent({
            model: "gemini-4-hydrogen",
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
          });
          return response.text;
        },
        (obj) => Boolean(obj && Array.isArray(obj.matches) && obj.matches.length > 0)
      );

      return res.json({ matches: parsed.matches || [] });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "match-script-video");
      return res.status(friendly.status).json(friendly);
    }
  });

  // 3. Per-ID Alignment Audit Pass (ported from recap_planner.py audit_batch)
  app.post("/api/recap/audit-batch", async (req, res) => {
    try {
      const { items, storyContext } = req.body;
      if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ error: "Items to audit are required." });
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

      const response = await ai.models.generateContent({
        model: "gemini-4-hydrogen",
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
      });

      const parsed = JSON.parse((response.text || '{"auditedItems":[]}').trim());
      return res.json(parsed);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "Failed to audit translations";
      return res.status(500).json({ error: msg });
    }
  });

  // 4. Audio / Video Speech Transcription (using gemini-3.5-transcribe)
  app.post("/api/recap/transcribe", async (req, res) => {
    try {
      const { base64Audio, mimeType } = req.body;
      if (!base64Audio || !mimeType) {
        return res.status(400).json({ error: "base64Audio and mimeType are required." });
      }

      const ai = getGenAIClient();
      const response = await ai.models.generateContent({
        model: "gemini-3.5-transcribe",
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
      });

      return res.json({ transcriptText: (response.text || "").trim() });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error);
      return res.status(friendly.status).json(friendly);
    }
  });

  // 5. Burmese Narrator TTS Voice Synthesis (using gemini-3.8-flash-lite-tts)
  app.post("/api/recap/tts", async (req, res) => {
    try {
      const { text, voicePersona, shortPauses, ratePercent } = req.body;
      const cleanText = String(text || "").replace(/\s+/g, " ").trim();
      if (!cleanText) {
        return res.status(400).json({ error: "Text is required for TTS synthesis." });
      }

      const rateVal = Number(ratePercent) || 0;
      const paceCue =
        rateVal >= 15
          ? " with brisk, energetic, faster-paced storytelling delivery"
          : rateVal >= 5
          ? " with crisp, concise pacing"
          : "";

      // Map my-MM-ThihaNeural (Male Narrator) -> Charon, my-MM-NilarNeural (Female Narrator) -> Kore
      const isFemale = String(voicePersona || "").toLowerCase().includes("nilar");
      const prebuiltVoice = isFemale ? "Kore" : "Charon";
      const narratorStyle = isFemale
        ? `Fluent, expressive Burmese female movie recap narrator with crisp articulation and engaging storytelling rhythm${paceCue}`
        : `Deep, engaging Burmese male movie recap narrator with steady cinematic pacing and clear articulation${paceCue}`;

      const response = await ttsAi.models.generateContent({
        model: "gemini-3.8-flash-lite-tts",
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
      });

      const base64Audio =
        response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (!base64Audio) {
        return res.status(500).json({ error: "TTS returned no audio data." });
      }

      // Unary response from gemini-3.8-flash-lite-tts is a 24kHz mono 16-bit WAV file (44-byte RIFF header)
      const wavBuffer = Buffer.from(base64Audio, "base64");
      const pcmBytes = Math.max(0, wavBuffer.length - 44);
      const rawDurationSec = Number((pcmBytes / (24000 * 2)).toFixed(2));
      const effectiveDurationSec = shortPauses
        ? Number(Math.max(0.4, rawDurationSec).toFixed(2))
        : rawDurationSec;

      return res.json({
        audioDataUrl: `data:audio/wav;base64,${base64Audio}`,
        durationSeconds: effectiveDurationSec,
        rawDurationSeconds: rawDurationSec,
        voiceUsed: voicePersona || "my-MM-ThihaNeural",
      });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "tts");
      return res.status(friendly.status).json(friendly);
    }
  });

  // 6. Veo 3 Video Generation from Text — Step 1: Start Operation (veo-3.1-fast-generate-preview)
  app.post("/api/recap/veo-start", async (req, res) => {
    try {
      const { prompt, aspectRatio, resolution } = req.body;
      const cleanPrompt = String(prompt || "").trim();
      if (!cleanPrompt) {
        return res.status(400).json({ error: "A text prompt is required to generate video." });
      }

      // Enforce aspect ratio of '16:9' (landscape) or '9:16' (portrait)
      const validAspectRatio: "16:9" | "9:16" =
        aspectRatio === "9:16" ? "9:16" : "16:9";
      const validResolution: "720p" | "1080p" =
        resolution === "1080p" ? "1080p" : "720p";

      const ai = getGenAIClient();
      const operation = await ai.models.generateVideos({
        model: "veo-3.1-fast-generate-preview",
        prompt: cleanPrompt,
        config: {
          numberOfVideos: 1,
          resolution: validResolution,
          aspectRatio: validAspectRatio,
        },
      });

      return res.json({
        operationName: operation.name,
        model: "veo-3.1-fast-generate-preview",
        aspectRatio: validAspectRatio,
      });
    } catch (error: unknown) {
      const msg =
        error instanceof Error ? error.message : "Failed to start Veo 3 video generation";
      return res.status(500).json({ error: msg });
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
      const updated = await ai.operations.getVideosOperation({ operation: op });

      return res.json({
        done: Boolean(updated.done),
        error: updated.error ? String(updated.error.message || updated.error) : null,
      });
    } catch (error: unknown) {
      const msg =
        error instanceof Error ? error.message : "Failed to poll Veo video operation status";
      return res.status(500).json({ error: msg });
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
        return res.status(404).json({ error: "Generated video URI not found in completed operation." });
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

  // 9. Free-Tier Text-to-Scene Storyboard & Burmese Narration Generator (gemini-3.8-flash)
  app.post("/api/recap/free-scene-script", async (req, res) => {
    try {
      const { prompt, movieTitle } = req.body;
      const cleanPrompt = String(prompt || "").trim();
      if (!cleanPrompt) {
        return res.status(400).json({ error: "Prompt is required." });
      }

      const ai = getGenAIClient();
      const response = await ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: `Create a 3-shot cinematic movie recap scene sequence from this prompt for "${movieTitle || "Movie Recap"}":
Prompt: "${cleanPrompt}"

For each shot, provide:
- shotTitle: Short English camera direction (e.g. "WIDE ANAMORPHIC PUSH-IN")
- englishNarration: 1 vivid sentence of English movie recap narration
- burmeseNarration: Natural spoken Burmese movie narrator translation (မြန်မာနောက်ခံစကားပြော)
- accentHex: Hex color matching the shot mood (e.g. "#3B82F6", "#F59E0B", "#10B981")`,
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
      });

      const parsed = JSON.parse((response.text || '{"shots":[]}').trim());
      return res.json(parsed);
    } catch (error: unknown) {
      const msg =
        error instanceof Error ? error.message : "Failed to generate scene script";
      return res.status(500).json({ error: msg });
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

  // 10b. YouTube URL Video Understanding & Timestamped Transcription (fileData.fileUri)
  app.post("/api/recap/analyze-youtube", async (req, res) => {
    try {
      const { youtubeUrl, mode, targetMinutes } = req.body;
      const videoId = extractYoutubeVideoId(String(youtubeUrl || ""));
      if (!videoId) {
        return res.status(400).json({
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

      const ai = getGenAIClient();
      const analysisPrompt = isRecapMode
        ? `Analyze this YouTube video carefully and produce a structured movie/video RECAP breakdown.
Requested target recap length is ~${desiredMinutes} minutes (±10%), HOWEVER if the actual source video is shorter than ${desiredMinutes} minutes (for example a 19-second or 1-minute clip), AUTOMATICALLY CLAMP the recap length to fit the actual video runtime and keep all start/end timestamps strictly within the real video length.
When the source video is longer than ${desiredMinutes} minutes, select key scenes evenly across the ENTIRE source video (beginning, middle, climax, ending) in chronological story order so the total segment windows add up to ~${desiredMinutes} minutes (~${desiredMinutes * 60} seconds).
IMPORTANT WINDOWING RULE: Make each scene segment window 6 to 12 seconds long (merging neighbouring visual beats rather than emitting tiny 3s fragments) and keep each English narration line concise (~14–24 words max) so its Burmese translation fits inside the clip window at 0.95x–1.10x video speed.
Auto-detect metadata:
- englishTitle: Clean English title of the movie or video
- myanmarTitle: Catchy natural spoken Burmese movie recap title (မြန်မာခေါင်းစဉ်)
- category: Must be EXACTLY one of: "Sci-Fi & Thriller", "Horror & Mystery", "Crime & Heist", "K-Drama Suspense", "Survival & Disaster"
- myanmarCategory: Short Burmese genre label
- director: Creator, channel, or director name if known
- originCountry: e.g. "Hollywood", "Korea", "Japan", "Global"
- sourceDurationMinutes: Actual source runtime in minutes as a decimal number (e.g. 0.32 for 19s)
- loglineEn: 1-2 sentence English overview
- loglineMm: 1-2 sentence natural spoken Burmese overview
- segments: Chronological array of scene narration units with integer id (1, 2, ...), numeric start (seconds), numeric end (seconds, > start), and concise English scene narration text.`
        : `Watch/listen to this YouTube video carefully and produce a faithful, chronological, line-by-line timestamped English transcript (SRT-style segments) preserving original timing across the video.
Also auto-detect metadata:
- englishTitle: Clean English title of the movie or video
- myanmarTitle: Natural Burmese title (မြန်မာခေါင်းစဉ်)
- category: Must be EXACTLY one of: "Sci-Fi & Thriller", "Horror & Mystery", "Crime & Heist", "K-Drama Suspense", "Survival & Disaster"
- myanmarCategory: Short Burmese genre label
- director: Creator, channel, or director name if known
- originCountry: e.g. "Hollywood", "Korea", "Japan", "Global"
- sourceDurationMinutes: Actual source runtime in minutes as a decimal number (e.g. 0.32 for 19s)
- loglineEn: 1-2 sentence English overview
- loglineMm: 1-2 sentence natural spoken Burmese overview
- segments: Chronological array of spoken lines/captions with integer id (1, 2, ...), numeric start (seconds), numeric end (seconds, > start), and exact English transcript text.`;

      interface VideoAnalysisPayload {
        englishTitle?: string;
        myanmarTitle?: string;
        category?: string;
        myanmarCategory?: string;
        director?: string;
        originCountry?: string;
        sourceDurationMinutes?: number;
        loglineEn?: string;
        loglineMm?: string;
        segments?: Array<{ id: number; start: number; end: number; text: string }>;
      }

      const parsed = await callGeminiJsonWithRetry<VideoAnalysisPayload>(
        "analyze-youtube",
        async () => {
          const response = await ai.models.generateContent({
            model: "gemini-4-hydrogen",
            contents: [
              {
                fileData: {
                  fileUri: normalizedUrl,
                },
              },
              { text: analysisPrompt },
            ],
            config: {
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  englishTitle: { type: Type.STRING },
                  myanmarTitle: { type: Type.STRING },
                  category: { type: Type.STRING },
                  myanmarCategory: { type: Type.STRING },
                  director: { type: Type.STRING },
                  originCountry: { type: Type.STRING },
                  sourceDurationMinutes: { type: Type.NUMBER },
                  loglineEn: { type: Type.STRING },
                  loglineMm: { type: Type.STRING },
                  segments: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        id: { type: Type.INTEGER },
                        start: { type: Type.NUMBER },
                        end: { type: Type.NUMBER },
                        text: { type: Type.STRING },
                      },
                      required: ["id", "start", "end", "text"],
                    },
                  },
                },
                required: [
                  "englishTitle",
                  "myanmarTitle",
                  "category",
                  "myanmarCategory",
                  "director",
                  "originCountry",
                  "sourceDurationMinutes",
                  "loglineEn",
                  "loglineMm",
                  "segments",
                ],
              },
            },
          });
          return response.text;
        },
        (obj) => Boolean(obj && Array.isArray(obj.segments) && obj.segments.length > 0)
      );

      const segments = parsed.segments || [];
      const maxSegEndSec = segments.reduce(
        (max, s) => Math.max(max, Number(s.end) || 0),
        0
      );
      const rawSourceMin = Number(parsed.sourceDurationMinutes);
      const actualVideoMinutes =
        Number.isFinite(rawSourceMin) && rawSourceMin > 0
          ? rawSourceMin
          : Math.max(0.1, maxSegEndSec / 60);
      const effectiveTargetMinutes = Number(
        Math.min(desiredMinutes, Math.max(0.1, actualVideoMinutes)).toFixed(2)
      );

      return res.json({
        ...parsed,
        sourceDurationMinutes: Number(actualVideoMinutes.toFixed(2)),
        effectiveTargetMinutes,
        videoId,
        normalizedUrl,
        thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "analyze-youtube");
      return res.status(friendly.status).json(friendly);
    }
  });

  // 10c. Video File Upload (MP4 / MOV / WEBM) -> Gemini Files API -> Poll until ACTIVE -> Timestamped Transcription
  app.post("/api/recap/upload-video", async (req, res) => {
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
        return res.status(400).json({
          code: "EMPTY_FILE",
          error: "Uploaded video file is empty.",
          errorMm: "တင်ထားသော ဗီဒီယိုဖိုင်သည် အလွတ်ဖြစ်နေပါသည်။",
        });
      }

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

      const isRecapMode = mode !== "translate";
      const promptText = isRecapMode
        ? `Watch this uploaded video (${rawName}) and produce a condensed English movie/video RECAP script targeting ~${targetMinutes} minutes (±10%) across key chronological scenes spanning the entire video (beginning to ending). Make each scene window 6 to 12 seconds long (merge adjacent beats) with concise English narration so Burmese TTS fits without slowing down video (0.95x–1.10x). If the uploaded video itself is shorter than ${targetMinutes} minutes, AUTOMATICALLY CLAMP the recap length to fit the actual video runtime and keep all timestamps within the real video length. Auto-fill englishTitle, myanmarTitle (မြန်မာခေါင်းစဉ်), category (one of: "Sci-Fi & Thriller", "Horror & Mystery", "Crime & Heist", "K-Drama Suspense", "Survival & Disaster"), myanmarCategory, director, originCountry, sourceDurationMinutes (decimal minutes), loglineEn, loglineMm, and segments [{id, start, end, text}].`
        : `Watch and transcribe this uploaded video (${rawName}) faithfully line-by-line with exact start/end timestamps (in seconds) preserving original timing. Auto-fill englishTitle, myanmarTitle (မြန်မာခေါင်းစဉ်), category (one of: "Sci-Fi & Thriller", "Horror & Mystery", "Crime & Heist", "K-Drama Suspense", "Survival & Disaster"), myanmarCategory, director, originCountry, sourceDurationMinutes (decimal minutes), loglineEn, loglineMm, and segments [{id, start, end, text}].`;

      interface UploadedVideoAnalysisPayload {
        englishTitle?: string;
        myanmarTitle?: string;
        category?: string;
        myanmarCategory?: string;
        director?: string;
        originCountry?: string;
        sourceDurationMinutes?: number;
        loglineEn?: string;
        loglineMm?: string;
        segments?: Array<{ id: number; start: number; end: number; text: string }>;
      }

      const parsed = await callGeminiJsonWithRetry<UploadedVideoAnalysisPayload>(
        "upload-video",
        async () => {
          const response = await ai.models.generateContent({
            model: "gemini-4-hydrogen",
            contents: [
              {
                fileData: {
                  fileUri: fileInfo.uri,
                  mimeType: fileInfo.mimeType || mimeType,
                },
              },
              { text: promptText },
            ],
            config: {
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  englishTitle: { type: Type.STRING },
                  myanmarTitle: { type: Type.STRING },
                  category: { type: Type.STRING },
                  myanmarCategory: { type: Type.STRING },
                  director: { type: Type.STRING },
                  originCountry: { type: Type.STRING },
                  sourceDurationMinutes: { type: Type.NUMBER },
                  loglineEn: { type: Type.STRING },
                  loglineMm: { type: Type.STRING },
                  segments: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        id: { type: Type.INTEGER },
                        start: { type: Type.NUMBER },
                        end: { type: Type.NUMBER },
                        text: { type: Type.STRING },
                      },
                      required: ["id", "start", "end", "text"],
                    },
                  },
                },
                required: [
                  "englishTitle",
                  "myanmarTitle",
                  "category",
                  "myanmarCategory",
                  "director",
                  "originCountry",
                  "sourceDurationMinutes",
                  "loglineEn",
                  "loglineMm",
                  "segments",
                ],
              },
            },
          });
          return response.text;
        },
        (obj) => Boolean(obj && Array.isArray(obj.segments) && obj.segments.length > 0)
      );

      const segments = parsed.segments || [];
      const maxSegEndSec = segments.reduce(
        (max, s) => Math.max(max, Number(s.end) || 0),
        0
      );
      const rawSourceMin = Number(parsed.sourceDurationMinutes);
      const actualVideoMinutes =
        Number.isFinite(rawSourceMin) && rawSourceMin > 0
          ? rawSourceMin
          : Math.max(0.1, maxSegEndSec / 60);
      const effectiveTargetMinutes = Number(
        Math.min(targetMinutes, Math.max(0.1, actualVideoMinutes)).toFixed(2)
      );

      return res.json({
        ...parsed,
        sourceDurationMinutes: Number(actualVideoMinutes.toFixed(2)),
        effectiveTargetMinutes,
      });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "upload-video");
      return res.status(friendly.status).json(friendly);
    } finally {
      fs.promises.unlink(tmpFilePath).catch(() => {});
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
      const { project } = req.body;
      if (!project || typeof project.id !== "string") {
        return res.status(400).json({ error: "Valid project object with id is required." });
      }
      const current = (await readStoredProjects()) as Array<{ id: string }>;
      const idx = current.findIndex((p) => p.id === project.id);
      if (idx >= 0) {
        current[idx] = project;
      } else {
        current.unshift(project);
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
  registerStoryStudioRoutes(app, {
    getGenAIClient,
    callGeminiJsonWithRetry,
    formatFriendlyGeminiError,
  });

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
      model: "gemini-4-live",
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
                model: "gemini-4-live",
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

startServer();
