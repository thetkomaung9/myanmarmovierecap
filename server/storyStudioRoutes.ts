import type { Express, Request, Response } from "express";
import path from "path";
import mammoth from "mammoth";
import JSZip from "jszip";
import { extractText } from "unpdf";
import { Type } from "@google/genai";
import { GEMINI_MODELS } from "./geminiModels.ts";
import {
  callGeminiJsonWithRetry,
  callGeminiWithQuota,
  createProgressResponder,
  DailyQuotaExhaustedError,
  estimateInputTokens,
  formatFriendlyGeminiError,
  getGenAIClient,
} from "./geminiCall.ts";

export function detectStoryLanguage(
  text: string
): "Burmese" | "English" | "Other" {
  const sample = String(text || "").slice(0, 6000);
  let myanmarCount = 0;
  let latinCount = 0;
  let otherLetterCount = 0;

  for (const ch of sample) {
    const code = ch.codePointAt(0) || 0;
    if (!/\p{L}/u.test(ch)) continue;
    if (
      (code >= 0x1000 && code <= 0x109f) ||
      (code >= 0xa9e0 && code <= 0xa9ff) ||
      (code >= 0xaa60 && code <= 0xaa7f)
    ) {
      myanmarCount++;
    } else if (code <= 0x024f || (code >= 0x1e00 && code <= 0x1eff)) {
      latinCount++;
    } else {
      otherLetterCount++;
    }
  }

  const total = myanmarCount + latinCount + otherLetterCount;
  if (total === 0) return "English";
  if (myanmarCount / total >= 0.25) return "Burmese";
  if (latinCount / total >= 0.55) return "English";
  return "Other";
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

function htmlToPlainText(html: string): string {
  const withoutHead = html
    .replace(/<head\b[\s\S]*?<\/head>/gi, " ")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ");
  const withBreaks = withoutHead
    .replace(/<\/(p|div|h[1-6]|li|br|blockquote|section|article|tr)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeXmlEntities(withBreaks)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

async function extractEpubText(buffer: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buffer);

  // Locate OPF path from META-INF/container.xml
  let opfPath = "";
  const containerFile = zip.file("META-INF/container.xml");
  if (containerFile) {
    const containerXml = await containerFile.async("string");
    const rootMatch = containerXml.match(/full-path=["']([^"']+)["']/i);
    if (rootMatch && rootMatch[1]) {
      opfPath = rootMatch[1].trim();
    }
  }

  const orderedHtmlPaths: string[] = [];
  if (opfPath && zip.file(opfPath)) {
    const opfXml = await zip.file(opfPath)!.async("string");
    const opfDir = path.posix.dirname(opfPath);
    const idToHref = new Map<string, string>();

    const itemRegex = /<item\b[^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = itemRegex.exec(opfXml)) !== null) {
      const tag = m[0];
      const idMatch = tag.match(/\bid=["']([^"']+)["']/i);
      const hrefMatch = tag.match(/\bhref=["']([^"']+)["']/i);
      const mediaMatch = tag.match(/\bmedia-type=["']([^"']+)["']/i);
      if (idMatch && hrefMatch) {
        const media = (mediaMatch?.[1] || "").toLowerCase();
        const href = hrefMatch[1];
        if (
          media.includes("html") ||
          media.includes("xhtml") ||
          /\.(xhtml|html|htm)$/i.test(href)
        ) {
          const resolved =
            opfDir && opfDir !== "."
              ? path.posix.normalize(path.posix.join(opfDir, href))
              : path.posix.normalize(href);
          idToHref.set(idMatch[1], resolved);
        }
      }
    }

    const itemrefRegex = /<itemref\b[^>]*idref=["']([^"']+)["'][^>]*>/gi;
    while ((m = itemrefRegex.exec(opfXml)) !== null) {
      const target = idToHref.get(m[1]);
      if (target && zip.file(target)) {
        orderedHtmlPaths.push(target);
      }
    }
  }

  // Fallback to all HTML/XHTML files sorted alphabetically if OPF spine was empty
  if (orderedHtmlPaths.length === 0) {
    const candidates: string[] = [];
    zip.forEach((relPath, file) => {
      if (
        !file.dir &&
        /\.(xhtml|html|htm)$/i.test(relPath) &&
        !/nav\.xhtml$/i.test(relPath)
      ) {
        candidates.push(relPath);
      }
    });
    candidates.sort();
    orderedHtmlPaths.push(...candidates);
  }

  const chapterTexts: string[] = [];
  for (const p of orderedHtmlPaths) {
    const entry = zip.file(p);
    if (!entry) continue;
    const html = await entry.async("string");
    const plain = htmlToPlainText(html);
    if (plain.length > 10) {
      chapterTexts.push(plain);
    }
  }

  return chapterTexts.join("\n\n").trim();
}

const STYLE_PRESET_PROMPTS: Record<string, string> = {
  realistic_cinematic:
    "Photorealistic 35mm cinematic film still, dramatic atmospheric lighting, natural skin textures, shallow depth of field, movie color grading",
  anime:
    "High-budget Japanese anime feature film style, expressive crisp linework, luminous cel-shaded lighting, rich painted backgrounds, Studio Makoto Shinkai atmosphere",
  pixar_3d:
    "Charming Pixar-inspired 3D animated feature film still, soft subsurface scattering, warm expressive eyes, richly detailed stylized textures, cinematic lighting",
  watercolor_storybook:
    "Hand-painted classic watercolor storybook illustration, soft ink outlines, warm textured watercolor paper grain, gentle poetic color washes",
  myanmar_traditional:
    "Traditional Myanmar fine-art painting style (Pagan and Mandalay classical brushstroke heritage), warm gold leaf accents, rich earthen pigments, intricate Burmese motifs",
  comic_book:
    "Vibrant graphic novel comic book panel art, bold dynamic ink contours, rich halftone shading, dramatic cinematic framing",
};

function resolveGlobalStyleLine(preset: string, customStyle: string): string {
  const base =
    STYLE_PRESET_PROMPTS[preset] ||
    STYLE_PRESET_PROMPTS.realistic_cinematic;
  const custom = String(customStyle || "").trim();
  return custom ? `${base}, ${custom}` : base;
}

interface StoryOffsetChunk {
  index: number;
  startOffset: number;
  endOffset: number;
  text: string;
}

function splitTextIntoTrackedStoryChunks(
  text: string,
  baseChunkSize = 9500,
  maxChunks = 16
): StoryOffsetChunk[] {
  const clean = text.trim();
  if (!clean) return [];
  const effectiveChunkSize =
    clean.length > baseChunkSize * maxChunks
      ? Math.ceil(clean.length / maxChunks)
      : baseChunkSize;

  if (clean.length <= effectiveChunkSize) {
    return [{ index: 0, startOffset: 0, endOffset: clean.length, text: clean }];
  }

  const chunks: StoryOffsetChunk[] = [];
  let cursor = 0;
  while (cursor < clean.length) {
    let end =
      chunks.length >= maxChunks - 1
        ? clean.length
        : Math.min(clean.length, cursor + effectiveChunkSize);
    if (end < clean.length) {
      const nl = clean.lastIndexOf("\n", end);
      const sp = clean.lastIndexOf(" ", end);
      const breakAt =
        nl > cursor + effectiveChunkSize * 0.6
          ? nl
          : sp > cursor + effectiveChunkSize * 0.6
          ? sp
          : end;
      end = breakAt;
    }
    const slice = clean.slice(cursor, end).trim();
    if (slice) {
      chunks.push({
        index: chunks.length,
        startOffset: cursor,
        endOffset: end,
        text: slice,
      });
    }
    if (end <= cursor) break;
    cursor = end;
  }
  return chunks;
}

function splitTextIntoStoryChunks(
  text: string,
  chunkSize = 9500,
  maxChunks = 12
): string[] {
  return splitTextIntoTrackedStoryChunks(text, chunkSize, maxChunks).map(
    (c) => c.text
  );
}

function formatImageApiError(
  error: unknown,
  contextLabel = "story-generate-image"
): {
  status: number;
  code: string;
  error: string;
  errorMm: string;
  detail: string;
  rateLimitUrl?: string;
} {
  if (error instanceof DailyQuotaExhaustedError) {
    return formatFriendlyGeminiError(error, contextLabel);
  }

  console.error(`[${contextLabel}]`, error);
  const raw =
    error instanceof Error ? error.message : String(error || "Unknown error");
  const lower = raw.toLowerCase();

  if (
    lower.includes("safety") ||
    lower.includes("prohibited_content") ||
    lower.includes("blocked") ||
    lower.includes("rai")
  ) {
    return {
      status: 422,
      code: "SAFETY_BLOCKED",
      error: "Image generation blocked by AI safety filters. Edit the scene prompt slightly and regenerate.",
      errorMm:
        "AI ဘေးကင်းလုံခြုံရေး စစ်ဆေးမှုကြောင့် ပုံဖန်တီးမှု တားမြစ်ခံရပါသည်။ Scene Prompt ကို အနည်းငယ်ပြင်ဆင်၍ Regenerate နှိပ်ပါ။",
      detail: raw,
    };
  }

  if (
    lower.includes("billing") ||
    lower.includes("paid") ||
    lower.includes("permission_denied") ||
    /\b403\b/.test(lower)
  ) {
    return {
      status: 403,
      code: "BILLING_OR_PERMISSION_ERROR",
      error:
        "Image model requires a billing-enabled Gemini API key or lacks permission in Settings > Secrets.",
      errorMm:
        "ဤ AI Image Model ကို အသုံးပြုရန် Billing ဖွင့်ထားသော Gemini API Key (Settings > Secrets) လိုအပ်ပါသည်။",
      detail: raw,
    };
  }

  if (
    /\b429\b/.test(lower) ||
    lower.includes("resource_exhausted") ||
    lower.includes("quota") ||
    lower.includes("rate limit")
  ) {
    const friendly = formatFriendlyGeminiError(error, contextLabel);
    if (friendly.code === "DAILY_QUOTA_EXCEEDED") {
      return friendly;
    }
    return {
      status: 429,
      code: "QUOTA_EXCEEDED",
      error:
        "Gemini image generation quota exceeded (429). Check usage at https://ai.dev/rate-limit or wait a minute.",
      errorMm:
        "Gemini ပုံဖန်တီးမှု Quota ပြည့်သွားပါပြီ။ https://ai.dev/rate-limit တွင် စစ်ဆေးပါ (သို့) ၁ မိနစ်ခန့်စောင့်ပြီး ထပ်စမ်းပါ။",
      detail: raw,
      rateLimitUrl: "https://ai.dev/rate-limit",
    };
  }

  return {
    status: 500,
    code: "IMAGE_GEN_ERROR",
    error: raw || "Image generation failed.",
    errorMm: "AI ပုံဖန်တီးမှု မအောင်မြင်ပါ — Placeholder ကတ်ဖြင့် ဆက်လက်လုပ်ဆောင်နိုင်ပါသည်။",
    detail: raw,
  };
}

export function registerStoryStudioRoutes(app: Express) {
  // 0. Check Story Studio AI Capabilities (no secret exposed)
  app.get("/api/story/capabilities", (_req: Request, res: Response) => {
    const hasKey = Boolean(String(process.env.GEMINI_API_KEY || "").trim());
    return res.json({
      hasGeminiKey: hasKey,
      textModel: GEMINI_MODELS.STORYBOARD_WRITER,
      bulkModel: GEMINI_MODELS.BULK_FLASH_LITE,
      imageModel: GEMINI_MODELS.IMAGE_PRIMARY,
      veoModel: GEMINI_MODELS.VEO,
    });
  });

  // 1. Extract Story Text from Uploaded .txt / .docx / .pdf / .epub (server-side)
  app.post("/api/story/extract-document", async (req: Request, res: Response) => {
    const rawHeaderName = String(req.headers["x-file-name"] || "story.txt");
    let fileName = rawHeaderName;
    try {
      fileName = decodeURIComponent(rawHeaderName);
    } catch {
      fileName = rawHeaderName;
    }

    const ext = path.extname(fileName).toLowerCase();
    const allowedExts = new Set([".txt", ".docx", ".pdf", ".epub"]);
    if (!allowedExts.has(ext)) {
      return res.status(400).json({
        code: "INVALID_FORMAT",
        error: "Unsupported file type. Please upload a .txt, .docx, .pdf, or .epub file.",
        errorMm:
          "ဖိုင်အမျိုးအစား မမှန်ကန်ပါ။ .txt, .docx, .pdf သို့မဟုတ် .epub ဖိုင်သာ တင်ပေးပါ။",
      });
    }

    try {
      const maxBytes = 25 * 1024 * 1024; // 25 MB limit
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      await new Promise<void>((resolve, reject) => {
        req.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            reject(new Error("FILE_TOO_LARGE"));
            return;
          }
          chunks.push(chunk);
        });
        req.on("error", reject);
        req.on("end", resolve);
      });

      if (totalBytes === 0) {
        return res.status(400).json({
          code: "EMPTY_FILE",
          error: "Uploaded document is empty.",
          errorMm: "တင်ထားသော ဖိုင်ထဲတွင် စာသားမရှိပါ။",
        });
      }

      const fileBuffer = Buffer.concat(chunks);
      let extracted = "";
      let exactPageCount = 0;

      if (ext === ".txt") {
        extracted = fileBuffer.toString("utf8");
      } else if (ext === ".docx") {
        const result = await mammoth.extractRawText({ buffer: fileBuffer });
        extracted = result.value || "";
      } else if (ext === ".pdf") {
        const pdfRes = await extractText(new Uint8Array(fileBuffer), {
          mergePages: true,
        });
        extracted = Array.isArray(pdfRes.text)
          ? pdfRes.text.join("\n\n")
          : String(pdfRes.text || "");
        exactPageCount = Number(
          (pdfRes as { totalPages?: number }).totalPages || 0
        );
      } else if (ext === ".epub") {
        extracted = await extractEpubText(fileBuffer);
      }

      const cleanedText = extracted
        .replace(/\r\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

      if (!cleanedText) {
        return res.status(422).json({
          code: "NO_TEXT_FOUND",
          error:
            "Could not extract readable text from this file (scanned image PDFs may require OCR).",
          errorMm:
            "ဤဖိုင်ထဲမှ စာသားများ ထုတ်ယူ၍မရပါ (စကန်ဖတ်ထားသော ပုံ PDF ဖြစ်ပါက စာသားတိုက်ရိုက် ကူးထည့်ပေးပါ)။",
        });
      }

      const detectedLanguage = detectStoryLanguage(cleanedText);
      const pageCount =
        exactPageCount > 0
          ? exactPageCount
          : Math.max(1, Math.ceil(cleanedText.length / 1800));
      return res.json({
        fileName: path.basename(fileName),
        text: cleanedText,
        charCount: cleanedText.length,
        pageCount,
        isEstimatedPageCount: exactPageCount <= 0,
        detectedLanguage,
      });
    } catch (error: unknown) {
      const raw = error instanceof Error ? error.message : String(error);
      if (raw === "FILE_TOO_LARGE") {
        return res.status(413).json({
          code: "FILE_TOO_LARGE",
          error: "Document exceeds the 25 MB upload limit.",
          errorMm: "စာအုပ်ဖိုင်သည် 25 MB ကန့်သတ်ချက်ထက် ကျော်လွန်နေပါသည်။",
        });
      }
      return res.status(500).json({
        code: "DOC_PARSE_ERROR",
        error: `Failed to extract text from ${ext} file: ${raw}`,
        errorMm: `${ext} ဖိုင်မှ စာသားထုတ်ယူရာတွင် အမှားဖြစ်ပေါ်ခဲ့ပါသည်။`,
        detail: raw,
      });
    }
  });

  // 2. Build Story Bible + Chronological Storyboard Scenes (Gemini JSON with quota-safe retries + Flash-Lite chapter digest)
  app.post("/api/story/storyboard", async (req: Request, res: Response) => {
    const responder = createProgressResponder(req, res);
    try {
      const {
        storyText,
        titleHint,
        targetMinutes = 5,
        adaptMode = "adapt",
        stylePreset = "realistic_cinematic",
        customStyleText = "",
        aspectRatio = "16:9",
        sharedStoryBible,
        episodeInfo,
      } = req.body || {};

      const cleanStory = String(storyText || "").trim();
      if (!cleanStory || cleanStory.length < 10) {
        return responder.sendError(400, {
          code: "STORY_TEXT_REQUIRED",
          error: "Please paste a story or upload a book document (at least 10 characters).",
          errorMm: "ပုံပြင် သို့မဟုတ် ဝတ္ထုစာသား (အနည်းဆုံး စာလုံး ၁၀ လုံး) ထည့်သွင်းပေးပါ။",
        });
      }

      const detectedLanguage = detectStoryLanguage(cleanStory);
      const clampedTargetMin = Math.max(1, Math.min(20, Number(targetMinutes) || 5));
      const isExact = adaptMode === "exact";
      const hasSharedBible = Boolean(
        sharedStoryBible &&
          typeof sharedStoryBible === "object" &&
          ((Array.isArray(sharedStoryBible.characters) &&
            sharedStoryBible.characters.length > 0) ||
            String(sharedStoryBible.globalStyleLine || "").trim().length > 0)
      );
      const globalStyleLine =
        (hasSharedBible && String(sharedStoryBible.globalStyleLine || "").trim()) ||
        resolveGlobalStyleLine(String(stylePreset), String(customStyleText));
      const ratio = aspectRatio === "9:16" ? "9:16" : "16:9";
      const ai = getGenAIClient();

      // Long novel support: summarize chapters/sections sequentially via Flash-Lite (high free-tier quota)
      let storyInputForPlanner = cleanStory;
      let wasChapterSummarized = false;

      if (cleanStory.length > 14000) {
        wasChapterSummarized = true;
        const chunks = splitTextIntoStoryChunks(cleanStory, 9500, 12);
        const chapterDigests: string[] = [];

        for (let i = 0; i < chunks.length; i++) {
          responder.onProgress({
            stage: "story_digest",
            model: GEMINI_MODELS.BULK_FLASH_LITE,
            message: `Summarizing chapter section ${i + 1}/${chunks.length} chronologically (${GEMINI_MODELS.BULK_FLASH_LITE})...`,
          });

          const digestPrompt = `You are summarizing Section ${i + 1} of ${chunks.length} of a longer story/novel for visual storyboard adaptation.
Extract in crisp bullet prose:
1. Key plot events in exact chronological order (never omit major twists or the ending if in the final section).
2. Every character who appears (with age, facial features, hair, clothing, and signature colors).
3. Distinct locations, lighting, and historical era/setting.

SECTION ${i + 1}/${chunks.length}:
${chunks[i]}`;

          const chunkResult = await callGeminiJsonWithRetry<{ digest?: string }>({
            model: GEMINI_MODELS.BULK_FLASH_LITE,
            contextLabel: `story-chapter-digest-${i + 1}`,
            estimatedInputTokens: estimateInputTokens({ text: digestPrompt }),
            onProgress: responder.onProgress,
            invokeGemini: () =>
              ai.models.generateContent({
                model: GEMINI_MODELS.BULK_FLASH_LITE,
                contents: digestPrompt,
                config: {
                  responseMimeType: "application/json",
                  responseSchema: {
                    type: Type.OBJECT,
                    properties: {
                      digest: { type: Type.STRING },
                    },
                    required: ["digest"],
                  },
                },
              }),
            validateParsed: (obj) =>
              Boolean(
                obj && typeof obj.digest === "string" && obj.digest.trim().length > 0
              ),
          });

          chapterDigests.push(`=== SECTION ${i + 1} ===\n${chunkResult.digest}`);
        }

        storyInputForPlanner = chapterDigests.join("\n\n");
      }

      const isVeryShortInput = cleanStory.length < 480;
      const targetSeconds = clampedTargetMin * 60;
      const estimatedSceneCount = isVeryShortInput
        ? isExact
          ? Math.max(3, Math.min(8, Math.ceil(cleanStory.length / 65)))
          : Math.max(4, Math.min(8, Math.round(clampedTargetMin <= 2 ? 4 : 5)))
        : Math.max(6, Math.min(28, Math.round(targetSeconds / 15)));

      const charBudgetPerScene = isVeryShortInput && !isExact
        ? 95
        : Math.round((targetSeconds / Math.max(1, estimatedSceneCount)) * 9);

      const narrationDirective = isExact
        ? detectedLanguage === "Burmese"
          ? `EXACT TEXT MODE (Burmese): Keep the user's Burmese wording faithfully sentence-by-sentence / beat-by-beat without rewriting or adding invented events. Split cleanly into scenes.`
          : `EXACT TEXT MODE (Translation): Translate the user's exact sentences into natural spoken Burmese faithfully 1:1 without inventing extra plot beats.`
        : isVeryShortInput
        ? `ADAPTATION MODE (Short Story): Adapt this short story into engaging, natural spoken Burmese storytelling narration (မြန်မာပုံပြင် နောက်ခံစကားပြော) across ${estimatedSceneCount} vivid scenes (~${charBudgetPerScene}–130 Myanmar chars per scene, keeping the whole plot from beginning through climax and moral ending with zero repetitive filler).`
        : `ADAPTATION MODE: Adapt the full plot in strict chronological order (beginning, middle, climax, ending) into ~${estimatedSceneCount} scenes targeting ~${clampedTargetMin} minutes total (~9 Myanmar chars/sec, ~${charBudgetPerScene} Myanmar chars per scene) using natural, emotional spoken Burmese storytelling narration (မြန်မာပုံပြင်/ဝတ္ထု နောက်ခံစကားပြော).`;

      const sharedBibleDirective = hasSharedBible
        ? `\nSHARED SERIES STORY BIBLE (MUST BE KEPT IDENTICAL FOR VISUAL CONSISTENCY ACROSS EPISODES):
- Keep existing globalStyleLine: "${globalStyleLine}"
- Keep existing characters verbatim (same id, name, age, visualDescription):
${(sharedStoryBible.characters || [])
  .map(
    (c: { id?: string; name?: string; age?: string; visualDescription?: string }) =>
      `  * ${c.name} (${c.age}): ${c.visualDescription}`
  )
  .join("\n")}
- Only add NEW characters if they appear for the first time in this episode.`
        : "";

      const episodeDirective = episodeInfo
        ? `\nEPISODE CONTEXT: Series "${episodeInfo.seriesTitleEn || episodeInfo.seriesTitleMm || "Story Series"}", Episode ${episodeInfo.episodeNumber || 1} of ${episodeInfo.totalEpisodes || 1}. Summary: ${episodeInfo.summary || ""}`
        : "";

      const storyboardPrompt = `You are a master Storyboard Director & Burmese Storyteller (Google Flow / Story Studio).
Build a complete **Story Bible** and a chronological **Visual Storyboard** from the text below.

INPUT METADATA:
- Detected Language: ${detectedLanguage}
- Title Hint: ${String(titleHint || "").trim() || "(auto-detect from story)"}
- Aspect Ratio: ${ratio}
- Requested Global Art Style: ${globalStyleLine}
- Target Duration: ${clampedTargetMin} minutes (${wasChapterSummarized ? "Long novel digested across chapters — preserve the ENTIRE arc including the ending" : isVeryShortInput ? "Short story" : "Full story"})
- Narration Directive: ${narrationDirective}${episodeDirective}${sharedBibleDirective}

REQUIREMENTS:
1. **Story Bible**:
   - characters: Every recurring character with { id ("char_1", ...), name, age, visualDescription }. The visualDescription MUST be concrete and consistent (species/ethnicity, face, eyes, hair/fur, outfit, exact colors, props).
   - locations: Key settings/places.
   - era: Time period & atmosphere.
   - globalStyleLine: Start from "${globalStyleLine}" and refine into one cohesive visual art-direction sentence.
   - summary: Concise 1-2 sentence overview of the complete story arc.
2. **Scenes** (chronological 1..N):
   - id: 1, 2, ...
   - burmeseNarration: Natural spoken Burmese storytelling narration (မြန်မာစာသားစစ်စစ် — no stray non-Myanmar/non-Latin scripts). Respect the ~9 Myanmar chars/sec pacing target.
   - sourceExcerpt: Short corresponding English or source-language beat label for reference.
   - charactersPresent: Array of character names (matching storyBible.characters[].name) visibly appearing in this shot.
   - shotType: EXACTLY one of "wide", "medium", "close-up". Vary camera framing cinematically across scenes!
   - motion: EXACTLY one of "zoom-in", "zoom-out", "pan-left", "pan-right".
   - imagePrompt: Vivid English image-generation prompt formatted for ${ratio} aspect ratio. CRITICAL CONSISTENCY RULE: Every scene's imagePrompt MUST explicitly include the globalStyleLine AND the FULL fixed visualDescription (face/hair/clothes/colors) of EVERY character in charactersPresent, followed by clear pose, action, setting, lighting, and shot framing ("${ratio} composition, no text or watermarks in image").
   - estimatedSeconds: Number (~burmeseNarration character count / 9, clamped 3.5..24).
3. Also provide englishTitle, myanmarTitle (catchy Burmese story title), and category (EXACTLY one of: "Sci-Fi & Thriller", "Horror & Mystery", "Crime & Heist", "K-Drama Suspense", "Survival & Disaster") + myanmarCategory.

STORY TEXT:
${storyInputForPlanner}`;

      interface StoryboardPayload {
        englishTitle?: string;
        myanmarTitle?: string;
        category?: string;
        myanmarCategory?: string;
        storyBible?: {
          characters?: Array<{
            id: string;
            name: string;
            age: string;
            visualDescription: string;
          }>;
          locations?: string[];
          era?: string;
          globalStyleLine?: string;
          summary?: string;
        };
        scenes?: Array<{
          id: number;
          burmeseNarration: string;
          sourceExcerpt: string;
          charactersPresent: string[];
          shotType: string;
          motion: string;
          imagePrompt: string;
          estimatedSeconds: number;
        }>;
      }

      responder.onProgress({
        stage: "storyboard",
        model: GEMINI_MODELS.STORYBOARD_WRITER,
        message: `Building Story Bible & Storyboard scenes (${GEMINI_MODELS.STORYBOARD_WRITER})...`,
      });

      const parsed = await callGeminiJsonWithRetry<StoryboardPayload>({
        model: GEMINI_MODELS.STORYBOARD_WRITER,
        contextLabel: "story-storyboard",
        estimatedInputTokens: estimateInputTokens({ text: storyboardPrompt }),
        onProgress: responder.onProgress,
        invokeGemini: () =>
          ai.models.generateContent({
            model: GEMINI_MODELS.STORYBOARD_WRITER,
            contents: storyboardPrompt,
            config: {
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  englishTitle: { type: Type.STRING },
                  myanmarTitle: { type: Type.STRING },
                  category: { type: Type.STRING },
                  myanmarCategory: { type: Type.STRING },
                  storyBible: {
                    type: Type.OBJECT,
                    properties: {
                      characters: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            id: { type: Type.STRING },
                            name: { type: Type.STRING },
                            age: { type: Type.STRING },
                            visualDescription: { type: Type.STRING },
                          },
                          required: ["id", "name", "age", "visualDescription"],
                        },
                      },
                      locations: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING },
                      },
                      era: { type: Type.STRING },
                      globalStyleLine: { type: Type.STRING },
                      summary: { type: Type.STRING },
                    },
                    required: [
                      "characters",
                      "locations",
                      "era",
                      "globalStyleLine",
                      "summary",
                    ],
                  },
                  scenes: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        id: { type: Type.INTEGER },
                        burmeseNarration: { type: Type.STRING },
                        sourceExcerpt: { type: Type.STRING },
                        charactersPresent: {
                          type: Type.ARRAY,
                          items: { type: Type.STRING },
                        },
                        shotType: { type: Type.STRING },
                        motion: { type: Type.STRING },
                        imagePrompt: { type: Type.STRING },
                        estimatedSeconds: { type: Type.NUMBER },
                      },
                      required: [
                        "id",
                        "burmeseNarration",
                        "sourceExcerpt",
                        "charactersPresent",
                        "shotType",
                        "motion",
                        "imagePrompt",
                        "estimatedSeconds",
                      ],
                    },
                  },
                },
                required: [
                  "englishTitle",
                  "myanmarTitle",
                  "category",
                  "myanmarCategory",
                  "storyBible",
                  "scenes",
                ],
              },
            },
          }),
        validateParsed: (obj) =>
          Boolean(
            obj &&
              obj.storyBible &&
              Array.isArray(obj.scenes) &&
              obj.scenes.length > 0
          ),
      });

      const allowedShots = new Set(["wide", "medium", "close-up"]);
      const allowedMotions = new Set([
        "zoom-in",
        "zoom-out",
        "pan-left",
        "pan-right",
      ]);

      const rawChars = Array.isArray(parsed.storyBible?.characters)
        ? parsed.storyBible!.characters.map((c, idx) => ({
            id: c.id || `char_${idx + 1}`,
            name: String(c.name || `Character ${idx + 1}`).trim(),
            age: String(c.age || "Unknown").trim(),
            visualDescription: String(c.visualDescription || "").trim(),
          }))
        : [];

      const mergedChars = hasSharedBible
        ? [
            ...(sharedStoryBible.characters || []).map(
              (
                sc: { id?: string; name?: string; age?: string; visualDescription?: string },
                idx: number
              ) => ({
                id: sc.id || `char_${idx + 1}`,
                name: String(sc.name || `Character ${idx + 1}`).trim(),
                age: String(sc.age || "Unknown").trim(),
                visualDescription: String(sc.visualDescription || "").trim(),
              })
            ),
            ...rawChars.filter(
              (rc) =>
                !(sharedStoryBible.characters || []).some(
                  (sc: { name?: string }) =>
                    String(sc.name || "").trim().toLowerCase() ===
                    rc.name.toLowerCase()
                )
            ),
          ]
        : rawChars;

      const normalizedBible = {
        characters: mergedChars,
        locations: Array.isArray(parsed.storyBible?.locations)
          ? Array.from(
              new Set([
                ...(hasSharedBible && Array.isArray(sharedStoryBible.locations)
                  ? sharedStoryBible.locations.map((l: string) => String(l).trim())
                  : []),
                ...parsed.storyBible!.locations.map((l) => String(l).trim()),
              ])
            ).filter(Boolean)
          : [],
        era:
          (hasSharedBible && String(sharedStoryBible.era || "").trim()) ||
          String(parsed.storyBible?.era || "Timeless").trim(),
        globalStyleLine:
          (hasSharedBible &&
            String(sharedStoryBible.globalStyleLine || "").trim()) ||
          String(parsed.storyBible?.globalStyleLine || "").trim() ||
          globalStyleLine,
        summary: String(parsed.storyBible?.summary || "").trim(),
      };

      const normalizedScenes = (parsed.scenes || []).map((s, idx) => {
        const shotType = allowedShots.has(s.shotType)
          ? (s.shotType as "wide" | "medium" | "close-up")
          : idx === 0
          ? "wide"
          : idx % 3 === 2
          ? "close-up"
          : "medium";
        const motion = allowedMotions.has(s.motion)
          ? (s.motion as "zoom-in" | "zoom-out" | "pan-left" | "pan-right")
          : (["zoom-in", "pan-right", "zoom-out", "pan-left"][idx % 4] as
              | "zoom-in"
              | "zoom-out"
              | "pan-left"
              | "pan-right");

        const burmeseNarration = String(s.burmeseNarration || "").trim();
        const estFromChars = Math.max(
          3.5,
          Math.min(26, Number((burmeseNarration.length / 9).toFixed(2)))
        );
        const estimatedSeconds =
          Number.isFinite(Number(s.estimatedSeconds)) &&
          Number(s.estimatedSeconds) >= 3
            ? Number(Number(s.estimatedSeconds).toFixed(2))
            : estFromChars;

        return {
          id: idx + 1,
          burmeseNarration,
          sourceExcerpt: String(s.sourceExcerpt || "").trim(),
          charactersPresent: Array.isArray(s.charactersPresent)
            ? s.charactersPresent.map((n) => String(n).trim()).filter(Boolean)
            : [],
          shotType,
          motion,
          imagePrompt: String(s.imagePrompt || "").trim(),
          estimatedSeconds,
        };
      });

      return responder.sendResult({
        englishTitle: String(parsed.englishTitle || titleHint || "Untitled Story").trim(),
        myanmarTitle: String(parsed.myanmarTitle || "မြန်မာပုံပြင် ဇာတ်လမ်း").trim(),
        category: String(parsed.category || "Sci-Fi & Thriller").trim(),
        myanmarCategory: String(parsed.myanmarCategory || "ပုံပြင်နှင့် ဝတ္ထု").trim(),
        detectedLanguage,
        wasChapterSummarized,
        storyBible: normalizedBible,
        scenes: normalizedScenes,
      });
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "story-storyboard");
      return responder.sendError(friendly.status, friendly);
    } finally {
      if (!responder.isFinished()) {
        responder.sendError(500, {
          code: "STREAM_TERMINATED",
          error: "Storyboard stream ended unexpectedly before sending a result.",
          errorMm: "Storyboard တုံ့ပြန်မှု မပြည့်စုံဘဲ ရပ်တန့်သွားပါသည်။",
        });
      }
    }
  });

  // 2b. Split a story/book into N consecutive episodes at natural cliffhangers (quota-safe Flash-Lite)
  app.post("/api/story/episodes", async (req: Request, res: Response) => {
    const responder = createProgressResponder(req, res);
    try {
      const {
        text,
        episodeCount = 5,
        minutesPerEpisode = 3,
        language,
      } = req.body || {};

      const cleanText = String(text || "")
        .replace(/\r\n/g, "\n")
        .trim();
      if (!cleanText || cleanText.length < 10) {
        return responder.sendError(400, {
          code: "STORY_TEXT_REQUIRED",
          error: "Story text must be at least 10 characters to split into episodes.",
          errorMm: "အပိုင်းခွဲရန် ပုံပြင်/ဝတ္ထုစာသား အနည်းဆုံး စာလုံး ၁၀ လုံး ထည့်သွင်းပေးပါ။",
        });
      }

      const targetEpisodes = Math.max(
        1,
        Math.min(20, Math.round(Number(episodeCount) || 5))
      );
      const minsPerEp = Math.max(
        1,
        Math.min(15, Math.round(Number(minutesPerEpisode) || 3))
      );
      const detectedLanguage =
        String(language || "").trim() || detectStoryLanguage(cleanText);
      const ai = getGenAIClient();

      interface PlannedEpisodeItem {
        number: number;
        titleMm: string;
        titleEn: string;
        summary: string;
        text?: string;
        chunkStart?: number;
        chunkEnd?: number;
        startAnchor?: string;
        endAnchor?: string;
      }

      let rawEpisodes: PlannedEpisodeItem[] = [];

      if (cleanText.length > 14000) {
        const chunks = splitTextIntoTrackedStoryChunks(cleanText, 9500, 16);
        const chunkSummaries: string[] = [];

        for (let i = 0; i < chunks.length; i++) {
          responder.onProgress({
            stage: "episodes_summarize",
            model: GEMINI_MODELS.BULK_FLASH_LITE,
            message: `Summarizing section ${i + 1}/${chunks.length} with ${GEMINI_MODELS.BULK_FLASH_LITE} to find episode cliffhangers...`,
          });

          const sumPrompt = `Summarize Section ${i} of ${chunks.length - 1} (zero-indexed) of a story/book in strict chronological order.
Include:
1. Every plot development, turning point, and character encounter in order (never omit the ending if this is the final section).
2. Good dramatic cliffhanger/chapter pause moments inside this section.
3. Exact 4-6 word opening phrase and closing phrase from the text for boundary alignment.

SECTION ${i} (chars ${chunks[i].startOffset}..${chunks[i].endOffset}):
${chunks[i].text}`;

          const sumRes = await callGeminiJsonWithRetry<{
            summary?: string;
            cliffhangers?: string[];
          }>({
            model: GEMINI_MODELS.BULK_FLASH_LITE,
            contextLabel: `story-episodes-chunk-${i}`,
            estimatedInputTokens: estimateInputTokens({ text: sumPrompt }),
            onProgress: responder.onProgress,
            invokeGemini: async () => {
              const interaction = await ai.interactions.create({
                model: GEMINI_MODELS.BULK_FLASH_LITE,
                input: sumPrompt,
                store: false,
                response_format: {
                  type: "text",
                  mime_type: "application/json",
                  schema: {
                    type: "object",
                    properties: {
                      summary: { type: "string" },
                      cliffhangers: {
                        type: "array",
                        items: { type: "string" },
                      },
                    },
                    required: ["summary", "cliffhangers"],
                  },
                },
              });
              return { text: interaction.output_text };
            },
            validateParsed: (obj) =>
              Boolean(obj && typeof obj.summary === "string" && obj.summary.trim()),
          });

          const cliffNote = Array.isArray(sumRes.cliffhangers) && sumRes.cliffhangers.length > 0
            ? ` | Cliffhangers: ${sumRes.cliffhangers.join("; ")}`
            : "";
          chunkSummaries.push(`[CHUNK ${i}] ${sumRes.summary}${cliffNote}`);
        }

        responder.onProgress({
          stage: "episodes_plan",
          model: GEMINI_MODELS.BULK_FLASH_LITE,
          message: `Planning ${targetEpisodes} consecutive episodes at natural cliffhangers...`,
        });

        const planPrompt = `You are a Serialized Story Editor planning a ${targetEpisodes}-episode Burmese narrated video series (~${minsPerEp} minutes per episode).
Source language: ${detectedLanguage}.
Split the ENTIRE story chronologically into EXACTLY ${targetEpisodes} consecutive episodes (1 to ${targetEpisodes}) covering 100% of the story from CHUNK 0 all the way to the ending in CHUNK ${chunks.length - 1} (NEVER skip or cut off the ending).
Choose episode boundaries at natural cliffhangers, chapter breaks, or dramatic reveals.
For EACH episode return:
- number: 1..${targetEpisodes}
- titleMm: Catchy Burmese episode title (မြန်မာလို)
- titleEn: Concise English episode title (2-6 words, good for filenames)
- summary: 1-sentence Burmese/English summary of this episode's arc
- chunkStart: integer 0..${chunks.length - 1}
- chunkEnd: integer 0..${chunks.length - 1} (>= chunkStart, consecutive without skipping chunks)
- startAnchor: short verbatim 3-6 word phrase near the start of this episode
- endAnchor: short verbatim 3-6 word phrase near the end/cliffhanger of this episode
- text: Self-contained chronological story text/synopsis for this episode (rich enough to storyboard a ${minsPerEp}-minute episode if source slicing is broad).

CHRONOLOGICAL CHUNK SUMMARIES:
${chunkSummaries.join("\n\n")}`;

        const planned = await callGeminiJsonWithRetry<{
          episodes?: PlannedEpisodeItem[];
        }>({
          model: GEMINI_MODELS.BULK_FLASH_LITE,
          contextLabel: "story-episodes-plan-long",
          estimatedInputTokens: estimateInputTokens({ text: planPrompt }),
          onProgress: responder.onProgress,
          invokeGemini: async () => {
            const interaction = await ai.interactions.create({
              model: GEMINI_MODELS.BULK_FLASH_LITE,
              input: planPrompt,
              store: false,
              response_format: {
                type: "text",
                mime_type: "application/json",
                schema: {
                  type: "object",
                  properties: {
                    episodes: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          number: { type: "integer" },
                          titleMm: { type: "string" },
                          titleEn: { type: "string" },
                          summary: { type: "string" },
                          chunkStart: { type: "integer" },
                          chunkEnd: { type: "integer" },
                          startAnchor: { type: "string" },
                          endAnchor: { type: "string" },
                          text: { type: "string" },
                        },
                        required: [
                          "number",
                          "titleMm",
                          "titleEn",
                          "summary",
                          "chunkStart",
                          "chunkEnd",
                          "text",
                        ],
                      },
                    },
                  },
                  required: ["episodes"],
                },
              },
            });
            return { text: interaction.output_text };
          },
          validateParsed: (obj) =>
            Boolean(obj && Array.isArray(obj.episodes) && obj.episodes.length > 0),
        });

        const plannedList = planned.episodes || [];
        let cursorOffset = 0;

        rawEpisodes = Array.from({ length: targetEpisodes }, (_, idx) => {
          const epNum = idx + 1;
          const item =
            plannedList[idx] ||
            plannedList[plannedList.length - 1] || {
              number: epNum,
              titleMm: `အပိုင်း (${epNum})`,
              titleEn: `Episode ${epNum}`,
              summary: "",
              text: "",
            };

          const isLast = idx === targetEpisodes - 1;
          const expectedEnd = Math.round(
            ((idx + 1) / targetEpisodes) * cleanText.length
          );
          let endOffset = isLast ? cleanText.length : expectedEnd;

          const cEndIdx = Math.max(
            0,
            Math.min(chunks.length - 1, Number(item.chunkEnd ?? idx))
          );
          if (!isLast && chunks[cEndIdx]) {
            const candidateChunkEnd = chunks[cEndIdx].endOffset;
            if (candidateChunkEnd > cursorOffset + 200) {
              endOffset = candidateChunkEnd;
            }
          }

          if (!isLast && item.endAnchor && item.endAnchor.trim().length >= 5) {
            const needle = item.endAnchor.trim().toLowerCase();
            const searchFrom = Math.min(cleanText.length, cursorOffset + 200);
            const foundIdx = cleanText.toLowerCase().indexOf(needle, searchFrom);
            if (foundIdx !== -1 && foundIdx < cleanText.length - 120) {
              endOffset = Math.min(
                cleanText.length,
                foundIdx + item.endAnchor.trim().length
              );
            }
          }

          if (!isLast && endOffset <= cursorOffset + 80) {
            endOffset = Math.min(cleanText.length, Math.max(cursorOffset + 200, expectedEnd));
          }
          if (!isLast && endOffset < cleanText.length) {
            const nextBreak = cleanText.indexOf("\n", endOffset);
            if (nextBreak !== -1 && nextBreak - endOffset < 400) {
              endOffset = nextBreak;
            }
          }

          const slicedSource = cleanText.slice(cursorOffset, endOffset).trim();
          cursorOffset = endOffset;

          const epText =
            slicedSource.length >= 60
              ? slicedSource.length > 18000 && item.text && item.text.length >= 120
                ? `${item.text.trim()}\n\n[Source Excerpt Start]\n${slicedSource.slice(0, 6000)}\n...\n${slicedSource.slice(-4000)}`
                : slicedSource
              : String(item.text || item.summary || cleanText.slice(0, 1200)).trim();

          return {
            number: epNum,
            titleMm: String(item.titleMm || `အပိုင်း (${epNum})`).trim(),
            titleEn: String(item.titleEn || `Episode ${epNum}`).trim(),
            summary: String(item.summary || `Episode ${epNum} of ${targetEpisodes}`).trim(),
            text: epText,
          };
        });
      } else {
        responder.onProgress({
          stage: "episodes_plan",
          model: GEMINI_MODELS.BULK_FLASH_LITE,
          message: `Splitting story into ${targetEpisodes} consecutive cliffhanger episodes (${GEMINI_MODELS.BULK_FLASH_LITE})...`,
        });

        const splitPrompt = `You are a Serialized Story Editor. Split the COMPLETE story below into EXACTLY ${targetEpisodes} consecutive episodes (1 to ${targetEpisodes}), targeting ~${minsPerEp} minutes per episode when narrated.
Source language: ${detectedLanguage}.

STRICT RULES:
1. Cover 100% of the story in exact chronological order from beginning to the very ending (Episode ${targetEpisodes} MUST contain the ending/moral/resolution — never skip the ending!).
2. Pick episode break points at natural dramatic cliffhangers, turning points, or scene transitions.
3. Even if the story is short, thoughtfully divide the beats across all ${targetEpisodes} consecutive episodes without repeating prior episodes' content.
4. For each episode return:
   - number: 1..${targetEpisodes}
   - titleMm: Engaging Burmese episode title (မြန်မာလို)
   - titleEn: Short, vivid English episode title (2-6 words)
   - summary: 1-line summary of what happens in this episode
   - text: The consecutive portion of story text/beats belonging to this episode so it can be directly storyboarded into scenes.

STORY TEXT:
${cleanText}`;

        const splitRes = await callGeminiJsonWithRetry<{
          episodes?: PlannedEpisodeItem[];
        }>({
          model: GEMINI_MODELS.BULK_FLASH_LITE,
          contextLabel: "story-episodes-split",
          estimatedInputTokens: estimateInputTokens({ text: splitPrompt }),
          onProgress: responder.onProgress,
          invokeGemini: async () => {
            const interaction = await ai.interactions.create({
              model: GEMINI_MODELS.BULK_FLASH_LITE,
              input: splitPrompt,
              store: false,
              response_format: {
                type: "text",
                mime_type: "application/json",
                schema: {
                  type: "object",
                  properties: {
                    episodes: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          number: { type: "integer" },
                          titleMm: { type: "string" },
                          titleEn: { type: "string" },
                          summary: { type: "string" },
                          text: { type: "string" },
                        },
                        required: [
                          "number",
                          "titleMm",
                          "titleEn",
                          "summary",
                          "text",
                        ],
                      },
                    },
                  },
                  required: ["episodes"],
                },
              },
            });
            return { text: interaction.output_text };
          },
          validateParsed: (obj) =>
            Boolean(obj && Array.isArray(obj.episodes) && obj.episodes.length > 0),
        });

        const list = splitRes.episodes || [];
        rawEpisodes = Array.from({ length: targetEpisodes }, (_, idx) => {
          const epNum = idx + 1;
          const found =
            list.find((e) => Number(e.number) === epNum) || list[idx];
          const fallbackStart = Math.floor((idx / targetEpisodes) * cleanText.length);
          const fallbackEnd = Math.floor(((idx + 1) / targetEpisodes) * cleanText.length);
          const fallbackSlice = cleanText.slice(fallbackStart, fallbackEnd).trim();
          return {
            number: epNum,
            titleMm: String(found?.titleMm || `အပိုင်း (${epNum})`).trim(),
            titleEn: String(found?.titleEn || `Episode ${epNum}`).trim(),
            summary: String(
              found?.summary || `Part ${epNum} of ${targetEpisodes}`
            ).trim(),
            text: String(found?.text || fallbackSlice || cleanText).trim(),
          };
        });
      }

      const normalizedEpisodes = rawEpisodes.map((ep, idx) => ({
        number: idx + 1,
        titleMm: ep.titleMm || `အပိုင်း (${idx + 1})`,
        titleEn: ep.titleEn || `Episode ${idx + 1}`,
        summary: ep.summary || `Episode ${idx + 1}`,
        text: ep.text || ep.summary,
      }));

      return responder.sendResult(normalizedEpisodes);
    } catch (error: unknown) {
      const friendly = formatFriendlyGeminiError(error, "story-episodes");
      return responder.sendError(friendly.status, friendly);
    } finally {
      if (!responder.isFinished()) {
        responder.sendError(500, {
          code: "STREAM_TERMINATED",
          error: "Episode split stream ended unexpectedly before sending a result.",
          errorMm: "အပိုင်းခွဲခြင်း တုံ့ပြန်မှု မပြည့်စုံဘဲ ရပ်တန့်သွားပါသည်။",
        });
      }
    }
  });

  // 3. Generate Scene Image on Server (Gemini Image Model, quota-safe retries + TPM limiter + character reference image)
  app.post("/api/story/generate-image", async (req: Request, res: Response) => {
    const responder = createProgressResponder(req, res);
    try {
      const {
        prompt,
        aspectRatio = "16:9",
        styleLine = "",
        referenceImageDataUrl,
        characterDescriptions = [],
      } = req.body || {};

      const cleanPrompt = String(prompt || "").trim();
      if (!cleanPrompt) {
        return responder.sendError(400, {
          code: "PROMPT_REQUIRED",
          error: "Image prompt is required.",
          errorMm: "ပုံဖန်တီးရန် Prompt စာသား လိုအပ်ပါသည်။",
        });
      }

      const validRatio: "16:9" | "9:16" = aspectRatio === "9:16" ? "9:16" : "16:9";
      const ai = getGenAIClient();

      const charBlock =
        Array.isArray(characterDescriptions) && characterDescriptions.length > 0
          ? `\nStrict Character Visual Consistency Reference:\n${characterDescriptions
              .slice(0, 6)
              .map((d: string) => `- ${String(d).trim()}`)
              .join("\n")}`
          : "";

      const fullPrompt = `${styleLine ? `Visual Art Style: ${String(styleLine).trim()}.\n` : ""}${cleanPrompt}${charBlock}\nNo embedded text, captions, speech bubbles, or watermarks in the image.`;

      const parts: Array<
        | { text: string }
        | { inlineData: { data: string; mimeType: string } }
      > = [];

      let hasReferenceImage = false;
      // Attach previous scene image of same main character for visual consistency
      if (typeof referenceImageDataUrl === "string" && referenceImageDataUrl) {
        const refMatch = referenceImageDataUrl.match(
          /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=]+)$/i
        );
        if (refMatch) {
          hasReferenceImage = true;
          parts.push({
            inlineData: {
              mimeType: refMatch[1] === "image/jpg" ? "image/jpeg" : refMatch[1],
              data: refMatch[2],
            },
          });
          parts.push({
            text: `Keep the main character(s)'s face, clothing, and exact colors consistent with this reference frame.\n\n${fullPrompt}`,
          });
        } else {
          parts.push({ text: fullPrompt });
        }
      } else {
        parts.push({ text: fullPrompt });
      }

      const candidateModels = [
        GEMINI_MODELS.IMAGE_PRIMARY,
        GEMINI_MODELS.IMAGE_FALLBACK,
      ];

      let lastErr: unknown = null;

      for (const modelName of candidateModels) {
        try {
          const response = await callGeminiWithQuota({
            model: modelName,
            contextLabel: `story-generate-image:${modelName}`,
            estimatedInputTokens: estimateInputTokens({
              text: fullPrompt,
              imageCount: hasReferenceImage ? 1 : 0,
            }),
            onProgress: responder.onProgress,
            invoke: async () => {
              const r = await ai.models.generateContent({
                model: modelName,
                contents: { parts },
                config: {
                  imageConfig: {
                    aspectRatio: validRatio,
                  },
                },
              });

              const candidate = r.candidates?.[0];
              if (
                candidate?.finishReason &&
                String(candidate.finishReason).toUpperCase().includes("SAFETY")
              ) {
                throw new Error(
                  `Image generation blocked by safety filter (${candidate.finishReason}).`
                );
              }
              return r;
            },
          });

          const respParts = response.candidates?.[0]?.content?.parts ?? [];
          for (const p of respParts) {
            if ((p as { thought?: boolean }).thought) continue;
            if (p.inlineData?.data) {
              const mime = p.inlineData.mimeType || "image/png";
              return responder.sendResult({
                imageDataUrl: `data:${mime};base64,${p.inlineData.data}`,
                modelUsed: modelName,
                aspectRatio: validRatio,
              });
            }
          }

          throw new Error(
            "Image model completed without returning an image payload."
          );
        } catch (err: unknown) {
          lastErr = err;
          if (err instanceof DailyQuotaExhaustedError) {
            throw err;
          }
          const raw = err instanceof Error ? err.message : String(err);
          const lower = raw.toLowerCase();
          if (
            lower.includes("not_found") ||
            lower.includes("not found") ||
            /\b404\b/.test(lower)
          ) {
            continue;
          }
          throw err;
        }
      }

      throw lastErr || new Error("No image model succeeded.");
    } catch (error: unknown) {
      const friendly = formatImageApiError(error, "story-generate-image");
      return responder.sendError(friendly.status, friendly);
    } finally {
      if (!responder.isFinished()) {
        responder.sendError(500, {
          code: "STREAM_TERMINATED",
          error: "Image generation stream ended unexpectedly before sending a result.",
          errorMm: "ပုံဖန်တီးမှု တုံ့ပြန်မှု မပြည့်စုံဘဲ ရပ်တန့်သွားပါသည်။",
        });
      }
    }
  });
}
