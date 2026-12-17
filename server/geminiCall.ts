import type { Request, Response } from "express";
import { GoogleGenAI, MediaResolution } from "@google/genai";
import { FREE_TIER_LIMITS, GEMINI_MODELS } from "./geminiModels.ts";

export function getGenAIClient(timeoutMs = 60_000): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: {
      timeout: timeoutMs,
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

// speechMetadata, speechConfig, and Live API require v1beta in @google/genai >= 3.0.0
export function getTtsGenAIClient(timeoutMs = 45_000): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    apiVersion: "v1beta",
    httpOptions: {
      timeout: timeoutMs,
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

export class AIParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AIParseError";
  }
}

export class DailyQuotaExhaustedError extends Error {
  public readonly detail: string;
  public readonly rateLimitUrl = "https://ai.dev/rate-limit";

  constructor(detail: string) {
    super(
      `Daily Gemini Free Tier quota exhausted. Check your usage at https://ai.dev/rate-limit (${detail})`
    );
    this.name = "DailyQuotaExhaustedError";
    this.detail = detail;
  }
}

export type ProgressCallback = (info: {
  stage: string;
  message: string;
  waitSec?: number;
  model?: string;
}) => void;

const BURMESE_DIGITS = ["၀", "၁", "၂", "၃", "၄", "၅", "၆", "၇", "၈", "၉"];

export function toBurmeseDigits(num: number): string {
  return String(Math.max(0, Math.round(num)))
    .split("")
    .map((ch) => (ch >= "0" && ch <= "9" ? BURMESE_DIGITS[Number(ch)] : ch))
    .join("");
}

export function buildFreeTierWaitMessage(waitSec: number): string {
  const cleanSec = Math.max(1, Math.ceil(waitSec));
  return `Free tier limit — waiting ${cleanSec}s, then continuing automatically (Free tier ကန့်သတ်ချက်ကြောင့် ${toBurmeseDigits(cleanSec)} စက္ကန့် စောင့်ပြီး အလိုအလျောက် ဆက်လုပ်ပါမည်)`;
}

/**
 * Strip markdown JSON fences if Gemini wraps structured output in ```json ... ```
 */
export function stripJsonCodeFences(text: string): string {
  const trimmed = String(text || "").trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

export function parseJsonSafely<T>(
  rawText: string | undefined,
  contextLabel: string
): T {
  const cleaned = stripJsonCodeFences(rawText || "");
  if (!cleaned) {
    throw new AIParseError(`Empty JSON response from Gemini (${contextLabel}).`);
  }
  try {
    return JSON.parse(cleaned) as T;
  } catch (err: unknown) {
    const parseMsg = err instanceof Error ? err.message : String(err);
    throw new AIParseError(
      `Invalid JSON from Gemini (${contextLabel}): ${parseMsg}`
    );
  }
}

/**
 * Estimate input token count for rate-limiting before calling Gemini.
 */
export function estimateInputTokens(options: {
  text?: string;
  textChars?: number;
  videoDurationSec?: number;
  mediaResolution?: MediaResolution | "LOW" | "MEDIUM" | "HIGH";
  audioDurationSec?: number;
  imageCount?: number;
}): number {
  let chars = options.textChars || 0;
  if (options.text) chars += options.text.length;
  let tokens = Math.ceil(chars / 4);

  if (options.videoDurationSec && options.videoDurationSec > 0) {
    const res = options.mediaResolution;
    const perSec =
      res === MediaResolution.MEDIA_RESOLUTION_LOW || res === "LOW"
        ? FREE_TIER_LIMITS.VIDEO_TOKENS_PER_SEC_LOW
        : res === MediaResolution.MEDIA_RESOLUTION_MEDIUM || res === "MEDIUM"
        ? FREE_TIER_LIMITS.VIDEO_TOKENS_PER_SEC_MEDIUM
        : FREE_TIER_LIMITS.VIDEO_TOKENS_PER_SEC_HIGH;
    tokens += Math.ceil(options.videoDurationSec * perSec);
  }

  if (options.audioDurationSec && options.audioDurationSec > 0) {
    tokens += Math.ceil(options.audioDurationSec * 32);
  }

  if (options.imageCount && options.imageCount > 0) {
    tokens += options.imageCount * 260;
  }

  return Math.max(16, tokens);
}

/**
 * Extract structured Gemini error payload from SDK ApiError or its JSON message string.
 */
function parseStructuredGeminiError(error: unknown): {
  code?: number;
  status?: string;
  message: string;
  details: Array<Record<string, unknown>>;
} {
  const raw =
    error instanceof Error ? error.message : String(error || "Unknown error");
  const errCode = (error as { status?: number; code?: number })?.status;

  // @google/genai often places JSON inside err.message: '{"error":{"code":429,...}}'
  const jsonStart = raw.indexOf("{");
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(raw.slice(jsonStart)) as {
        error?: {
          code?: number;
          status?: string;
          message?: string;
          details?: Array<Record<string, unknown>>;
        };
      };
      if (parsed?.error) {
        return {
          code: parsed.error.code ?? errCode,
          status: parsed.error.status,
          message: parsed.error.message || raw,
          details: Array.isArray(parsed.error.details)
            ? parsed.error.details
            : [],
        };
      }
    } catch {
      // Fallback to raw message
    }
  }

  return {
    code: errCode,
    message: raw,
    details: [],
  };
}

function parseDurationStringToSeconds(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "object" && val !== null) {
    const s = Number((val as { seconds?: number | string }).seconds);
    if (Number.isFinite(s)) return s;
  }
  const str = String(val || "").trim();
  if (!str) return null;
  const secMatch = str.match(/^([0-9]+(?:\.[0-9]+)?)\s*s$/i);
  if (secMatch) return Number(secMatch[1]);
  const hmsMatch = str.match(
    /(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*([0-9]+(?:\.[0-9]+)?)\s*s/i
  );
  if (hmsMatch) {
    const h = Number(hmsMatch[1] || 0);
    const m = Number(hmsMatch[2] || 0);
    const s = Number(hmsMatch[3] || 0);
    return h * 3600 + m * 60 + s;
  }
  return null;
}

/**
 * Parse RetryInfo.retryDelay or "Please retry in Xs" from a 429 error.
 */
export function extractRetryDelaySeconds(error: unknown): number | null {
  const structured = parseStructuredGeminiError(error);
  for (const d of structured.details) {
    const typeStr = String(d["@type"] || "");
    if (typeStr.includes("RetryInfo") && d.retryDelay !== undefined) {
      const sec = parseDurationStringToSeconds(d.retryDelay);
      if (sec !== null && sec > 0) return sec;
    }
  }

  const msg = structured.message;
  const retryHms = msg.match(
    /retry in\s+(?:(\d+)h)?(?:(\d+)m)?([0-9]+(?:\.[0-9]+)?)s/i
  );
  if (retryHms) {
    const h = Number(retryHms[1] || 0);
    const m = Number(retryHms[2] || 0);
    const s = Number(retryHms[3] || 0);
    return h * 3600 + m * 60 + s;
  }

  return null;
}

export function isRateLimitError(error: unknown): boolean {
  const structured = parseStructuredGeminiError(error);
  if (structured.code === 429 || structured.status === "RESOURCE_EXHAUSTED") {
    return true;
  }
  const lower = structured.message.toLowerCase();
  return (
    /\b429\b/.test(lower) ||
    lower.includes("resource_exhausted") ||
    lower.includes("quota exceeded") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests")
  );
}

/**
 * Detect whether a 429 error represents an exhausted DAILY quota (not per-minute TPM/RPM).
 */
export function isDailyQuotaExhausted(error: unknown): boolean {
  const structured = parseStructuredGeminiError(error);
  if (!isRateLimitError(error)) return false;

  const retrySec = extractRetryDelaySeconds(error);
  // Any retry delay longer than 5 minutes indicates daily/billing lock rather than a 60s TPM reset
  if (retrySec !== null && retrySec > 300) {
    return true;
  }

  let hasPerDay = false;
  let hasPerMinute = false;

  for (const d of structured.details) {
    const typeStr = String(d["@type"] || "");
    if (typeStr.includes("QuotaFailure") && Array.isArray(d.violations)) {
      for (const v of d.violations as Array<Record<string, unknown>>) {
        const text = `${v.quotaId || ""} ${v.quotaMetric || ""} ${v.description || ""}`.toLowerCase();
        if (text.includes("perday") || text.includes("per day") || text.includes("daily")) {
          hasPerDay = true;
        }
        if (text.includes("perminute") || text.includes("per minute")) {
          hasPerMinute = true;
        }
      }
    }
  }

  const lowerMsg = structured.message.toLowerCase();
  if (
    lowerMsg.includes("perday") ||
    lowerMsg.includes("requests per day") ||
    lowerMsg.includes("tokens per day") ||
    lowerMsg.includes("daily quota")
  ) {
    hasPerDay = true;
  }
  if (
    lowerMsg.includes("perminute") ||
    lowerMsg.includes("per minute") ||
    lowerMsg.includes("input_token_count")
  ) {
    hasPerMinute = true;
  }

  if (hasPerDay && !hasPerMinute) return true;
  // If limit is explicitly 0 on Free Tier and mentions per day, retrying won't recover
  if (hasPerDay && lowerMsg.includes("limit: 0")) return true;

  return false;
}

function isTimeoutOrAbortError(error: unknown): boolean {
  if (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  ) {
    return true;
  }
  const structured = parseStructuredGeminiError(error);
  if (structured.code === 504 || structured.status === "DEADLINE_EXCEEDED") {
    return true;
  }
  const lower = structured.message.toLowerCase();
  return (
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("deadline_exceeded") ||
    lower.includes("etimedout") ||
    lower.includes("aborted") ||
    /\b504\b/.test(lower)
  );
}

function isRetryableTransientError(error: unknown): boolean {
  if (error instanceof AIParseError) return true;
  if (isTimeoutOrAbortError(error)) return true;
  const structured = parseStructuredGeminiError(error);
  if (
    structured.code === 500 ||
    structured.code === 502 ||
    structured.code === 503 ||
    structured.code === 504
  ) {
    return true;
  }
  const lower = structured.message.toLowerCase();
  return (
    /\b(500|502|503|504)\b/.test(lower) ||
    lower.includes("overloaded") ||
    lower.includes("service unavailable") ||
    lower.includes("temporarily unavailable") ||
    lower.includes("internal error") ||
    lower.includes("internal server error") ||
    lower.includes("econnreset") ||
    lower.includes("socket hang up") ||
    lower.includes("fetch failed")
  );
}

function is503UnavailableError(error: unknown): boolean {
  const structured = parseStructuredGeminiError(error);
  if (structured.code === 503 || structured.status === "UNAVAILABLE") {
    return true;
  }
  const lower = structured.message.toLowerCase();
  return (
    /\b503\b/.test(lower) ||
    lower.includes("unavailable") ||
    lower.includes("high demand") ||
    lower.includes("overloaded") ||
    lower.includes("service unavailable")
  );
}

// ============================================================================
// Per-Model Rolling 60s Token Limiter + Sequential Execution Queue
// ============================================================================
interface TokenLedgerEntry {
  ts: number;
  tokens: number;
}

const modelQueues = new Map<string, Promise<unknown>>();
const modelTokenLedgers = new Map<string, TokenLedgerEntry[]>();

function pruneLedger(model: string, now: number): TokenLedgerEntry[] {
  const raw = modelTokenLedgers.get(model) || [];
  const cutoff = now - FREE_TIER_LIMITS.ROLLING_WINDOW_MS;
  const active = raw.filter((entry) => entry.ts > cutoff);
  modelTokenLedgers.set(model, active);
  return active;
}

function sumLedger(entries: TokenLedgerEntry[]): number {
  let total = 0;
  for (const e of entries) total += e.tokens;
  return total;
}

function createAbortError(message = "Request cancelled"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitWithCountdown(
  waitSec: number,
  model: string,
  stage: string,
  onProgress?: ProgressCallback,
  signal?: AbortSignal
): Promise<void> {
  const totalSec = Math.max(1, Math.ceil(waitSec));
  for (let remaining = totalSec; remaining > 0; remaining -= 2) {
    if (signal?.aborted) throw createAbortError();
    onProgress?.({
      stage,
      waitSec: remaining,
      model,
      message: buildFreeTierWaitMessage(remaining),
    });
    const sleepSec = Math.min(2, remaining);
    await sleepAbortable(sleepSec * 1000, signal);
  }
}

async function runSerializedUnderModelTpmLimiter<T>(
  model: string,
  estimatedTokens: number,
  onProgress: ProgressCallback | undefined,
  task: (recordActualTokens: (actualTokens?: number) => void) => Promise<T>
): Promise<T> {
  const previous = modelQueues.get(model) || Promise.resolve();

  const currentPromise = previous
    .catch(() => {
      // Isolate prior errors so queue never stalls
    })
    .then(async () => {
      // Ensure rolling 60s input tokens stay below 220,000 TPM budget
      while (true) {
        const now = Date.now();
        const active = pruneLedger(model, now);
        const used = sumLedger(active);
        const wouldExceed =
          used > 0 &&
          used + estimatedTokens > FREE_TIER_LIMITS.ROLLING_TPM_BUDGET;

        if (!wouldExceed || active.length === 0) {
          break;
        }

        // Wait until enough earliest ledger entries fall outside the 60s rolling window
        let freed = 0;
        let targetExpireAt = active[0].ts + FREE_TIER_LIMITS.ROLLING_WINDOW_MS;
        for (const entry of active) {
          freed += entry.tokens;
          targetExpireAt = entry.ts + FREE_TIER_LIMITS.ROLLING_WINDOW_MS;
          if (
            used - freed + estimatedTokens <=
            FREE_TIER_LIMITS.ROLLING_TPM_BUDGET
          ) {
            break;
          }
        }

        const waitMs = Math.max(1000, targetExpireAt - now + 600);
        const waitSec = Math.ceil(waitMs / 1000);
        console.log(
          `[gemini-limiter] Model ${model} rolling usage ${used} + est ${estimatedTokens} > ${FREE_TIER_LIMITS.ROLLING_TPM_BUDGET} TPM. Waiting ${waitSec}s.`
        );
        await waitWithCountdown(waitSec, model, "waiting_tpm", onProgress);
      }

      const ledgerEntry: TokenLedgerEntry = {
        ts: Date.now(),
        tokens: estimatedTokens,
      };
      const ledger = pruneLedger(model, ledgerEntry.ts);
      ledger.push(ledgerEntry);
      modelTokenLedgers.set(model, ledger);

      const recordActualTokens = (actualTokens?: number) => {
        if (
          typeof actualTokens === "number" &&
          Number.isFinite(actualTokens) &&
          actualTokens > 0
        ) {
          ledgerEntry.tokens = actualTokens;
        }
      };

      return await task(recordActualTokens);
    });

  modelQueues.set(model, currentPromise);
  return currentPromise;
}

export interface GeminiCallOptions<T> {
  model: string;
  contextLabel: string;
  estimatedInputTokens?: number;
  max429Retries?: number;
  onProgress?: ProgressCallback;
  signal?: AbortSignal;
  invoke: (activeModel: string) => Promise<T>;
  extractPromptTokenCount?: (res: T) => number | undefined;
}

/**
 * Unified server-side Gemini caller:
 * - Serializes requests per model & enforces rolling ~220k TPM budget
 * - Reads RetryInfo.retryDelay / "retry in Xs" on 429, waits delay + 1s, retries up to 4x
 * - Stops immediately with https://ai.dev/rate-limit guidance when daily quota is exhausted
 * - Exponential backoff on 500/503/504/network/JSON errors
 * - Automatically retries once with GEMINI_MODELS.FLASH_FALLBACK if 503 high-demand persists after retries
 * - Emits live progress updates so UI shows exact Burmese + English wait messages
 */
export async function callGeminiWithQuota<T>(
  options: GeminiCallOptions<T>
): Promise<T> {
  const {
    model,
    contextLabel,
    estimatedInputTokens = 1200,
    max429Retries = FREE_TIER_LIMITS.MAX_429_RETRIES,
    onProgress,
    signal,
    invoke,
    extractPromptTokenCount,
  } = options;

  const flash1 = GEMINI_MODELS.FLASH_FALLBACK;
  const flash2 = GEMINI_MODELS.FLASH_FALLBACK_2;
  const candidateModels = [model, flash1, flash2].filter(
    (m, idx, arr): m is string => Boolean(m) && arr.indexOf(m) === idx
  );
  const exhaustedDailyModels = new Set<string>();
  const triedModels = new Set<string>([model]);

  let activeModel = model;
  let usedFlashFallback = !flash1 || flash1 === model;
  let retries429 = 0;
  let retries5xx = 0;
  let retries503 = 0;
  let lastError: unknown;

  while (true) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    try {
      const result = await runSerializedUnderModelTpmLimiter(
        activeModel,
        estimatedInputTokens,
        onProgress,
        async (recordActualTokens) => {
          if (signal?.aborted) {
            throw createAbortError();
          }
          const res = await invoke(activeModel);
          const actual =
            extractPromptTokenCount?.(res) ??
            (res as { usageMetadata?: { promptTokenCount?: number } })
              ?.usageMetadata?.promptTokenCount;
          recordActualTokens(actual);
          return res;
        }
      );
      return result;
    } catch (err: unknown) {
      lastError = err;

      if (signal?.aborted) {
        throw createAbortError();
      }

      if (err instanceof DailyQuotaExhaustedError) {
        throw err;
      }

      if (isRateLimitError(err)) {
        if (isDailyQuotaExhausted(err)) {
          exhaustedDailyModels.add(activeModel);
          const fallbackCandidates = [flash1, flash2].filter(
            (m): m is string =>
              Boolean(m) && m !== activeModel && !exhaustedDailyModels.has(m)
          );
          const nextFallback =
            fallbackCandidates.find((m) => !triedModels.has(m)) ||
            fallbackCandidates[0];

          if (nextFallback) {
            usedFlashFallback = true;
            triedModels.add(nextFallback);
            console.warn(
              `[${contextLabel}] Daily Free Tier quota reached on ${activeModel}. Falling back to Flash model (${nextFallback}).`
            );
            activeModel = nextFallback;
            retries429 = 0;
            retries5xx = 0;
            retries503 = 0;
            onProgress?.({
              stage: "model_fallback",
              model: nextFallback,
              message: `Main model daily limit reached (${model}) — retrying automatically with Flash model (${nextFallback})... (ပင်မမော်ဒယ် နေ့စဉ်ကန့်သတ်ချက်ပြည့်သဖြင့် Flash မော်ဒယ်ဖြင့် ဆက်လုပ်နေပါသည်)`,
            });
            continue;
          }
          const msg = err instanceof Error ? err.message : String(err);
          throw new DailyQuotaExhaustedError(msg);
        }

        if (retries429 >= max429Retries) {
          throw err;
        }
        retries429++;

        const parsedDelay = extractRetryDelaySeconds(err);
        // Wait RetryInfo.retryDelay + 1s buffer (fallback 20s + 1s)
        const waitSec =
          parsedDelay !== null
            ? Math.max(2, Math.ceil(parsedDelay) + 1)
            : 18 + retries429 * 4;

        console.warn(
          `[${contextLabel}] 429 RESOURCE_EXHAUSTED on ${activeModel} (attempt ${retries429}/${max429Retries}). Waiting ${waitSec}s before retry.`
        );
        await waitWithCountdown(waitSec, activeModel, "waiting_quota", onProgress, signal);
        continue;
      }

      if (is503UnavailableError(err)) {
        const untriedFallback = [flash1, flash2].find(
          (m): m is string =>
            Boolean(m) &&
            m !== activeModel &&
            !triedModels.has(m) &&
            !exhaustedDailyModels.has(m)
        );

        // Give the primary model 2 quick retries before initial fallback
        if (
          !usedFlashFallback &&
          untriedFallback &&
          retries5xx < Math.min(2, FREE_TIER_LIMITS.RETRY_5XX_BACKOFF_MS.length)
        ) {
          const delayMs = FREE_TIER_LIMITS.RETRY_5XX_BACKOFF_MS[retries5xx];
          retries5xx++;
          const waitSec = Math.ceil(delayMs / 1000);
          console.warn(
            `[${contextLabel}] 503 high demand on ${activeModel} (attempt ${retries5xx}): ${err instanceof Error ? err.message : err}. Retrying in ${waitSec}s.`
          );
          onProgress?.({
            stage: "retrying_transient",
            waitSec,
            model: activeModel,
            message: `Temporary AI server busy — retrying automatically in ${waitSec}s... (AI ဆာဗာ ခဏအလုပ်များနေပါသည် — ${toBurmeseDigits(waitSec)} စက္ကန့်အကြာ ပြန်ကြိုးစားပါမည်)`,
          });
          await sleepAbortable(delayMs, signal);
          continue;
        }

        // Switch immediately to any untried fallback model (FLASH_FALLBACK, or FLASH_FALLBACK_2)
        if (untriedFallback) {
          usedFlashFallback = true;
          triedModels.add(untriedFallback);
          console.warn(
            `[${contextLabel}] 503 UNAVAILABLE / high demand persisted on ${activeModel}. Falling back to Flash model (${untriedFallback}).`
          );
          activeModel = untriedFallback;
          retries429 = 0;
          retries5xx = 0;
          retries503 = 0;
          onProgress?.({
            stage: "model_fallback",
            model: untriedFallback,
            message: `Main model busy (503 high demand) — retrying automatically with Flash model (${untriedFallback})... (ပင်မ AI မော်ဒယ် အလုပ်များနေသဖြင့် Flash မော်ဒယ်ဖြင့် အလိုအလျောက် ပြန်ကြိုးစားနေပါသည်)`,
          });
          continue;
        }

        // Already on a fallback model (or no unused fallback left): use extended 503 backoff (~110s)
        // and rotate across available non-daily-exhausted models (e.g. main -> flash -> main -> flash).
        if (retries503 < FREE_TIER_LIMITS.RETRY_503_BACKOFF_MS.length) {
          const delayMs = FREE_TIER_LIMITS.RETRY_503_BACKOFF_MS[retries503];
          retries503++;
          const waitSec = Math.ceil(delayMs / 1000);
          const availablePool = candidateModels.filter(
            (m) => !exhaustedDailyModels.has(m)
          );
          const nextModel =
            availablePool.length > 1
              ? availablePool[
                  (Math.max(0, availablePool.indexOf(activeModel)) + 1) %
                    availablePool.length
                ]
              : activeModel;

          console.warn(
            `[${contextLabel}] 503 high demand on ${activeModel} (extended retry ${retries503}/${FREE_TIER_LIMITS.RETRY_503_BACKOFF_MS.length}, next model: ${nextModel}). Waiting ${waitSec}s.`
          );
          activeModel = nextModel;
          onProgress?.({
            stage: "retrying_transient",
            waitSec,
            model: activeModel,
            message: `Temporary AI server busy — retrying automatically in ${waitSec}s... (AI ဆာဗာ ခဏအလုပ်များနေပါသည် — ${toBurmeseDigits(waitSec)} စက္ကန့်အကြာ ပြန်ကြိုးစားပါမည်)`,
          });
          await sleepAbortable(delayMs, signal);
          continue;
        }

        throw lastError;
      }

      const untriedFallback = [flash1, flash2].find(
        (m): m is string =>
          Boolean(m) &&
          m !== activeModel &&
          !triedModels.has(m) &&
          !exhaustedDailyModels.has(m)
      );
      const maxTransientRetries =
        untriedFallback && isTimeoutOrAbortError(err)
          ? Math.min(2, FREE_TIER_LIMITS.RETRY_5XX_BACKOFF_MS.length)
          : FREE_TIER_LIMITS.RETRY_5XX_BACKOFF_MS.length;

      if (isRetryableTransientError(err) && retries5xx < maxTransientRetries) {
        const delayMs = FREE_TIER_LIMITS.RETRY_5XX_BACKOFF_MS[retries5xx];
        retries5xx++;
        const waitSec = Math.ceil(delayMs / 1000);
        console.warn(
          `[${contextLabel}] Transient error on ${activeModel} (attempt ${retries5xx}): ${err instanceof Error ? err.message : err}. Retrying in ${waitSec}s.`
        );
        onProgress?.({
          stage: "retrying_transient",
          waitSec,
          model: activeModel,
          message: `Temporary AI server busy — retrying automatically in ${waitSec}s... (AI ဆာဗာ ခဏအလုပ်များနေပါသည် — ${toBurmeseDigits(waitSec)} စက္ကန့်အကြာ ပြန်ကြိုးစားပါမည်)`,
        });
        await sleepAbortable(delayMs, signal);
        continue;
      }

      // If main model still fails with timeout after retries, retry with Flash fallback
      if (untriedFallback && isTimeoutOrAbortError(err)) {
        usedFlashFallback = true;
        triedModels.add(untriedFallback);
        console.warn(
          `[${contextLabel}] Request timeout persisted on ${activeModel}. Falling back to Flash model (${untriedFallback}).`
        );
        activeModel = untriedFallback;
        retries429 = 0;
        retries5xx = 0;
        retries503 = 0;
        onProgress?.({
          stage: "model_fallback",
          model: untriedFallback,
          message: `Main model busy (timeout) — retrying automatically with Flash model (${untriedFallback})... (ပင်မ AI မော်ဒယ် အလုပ်များနေသဖြင့် Flash မော်ဒယ်ဖြင့် အလိုအလျောက် ပြန်ကြိုးစားနေပါသည်)`,
        });
        continue;
      }

      throw lastError;
    }
  }
}

export async function callGeminiJsonWithRetry<T>(options: {
  model: string;
  contextLabel: string;
  estimatedInputTokens?: number;
  onProgress?: ProgressCallback;
  signal?: AbortSignal;
  invokeGemini: (activeModel: string) => Promise<{
    text?: string;
    usageMetadata?: { promptTokenCount?: number };
  }>;
  validateParsed?: (parsed: T) => boolean;
}): Promise<T> {
  const {
    model,
    contextLabel,
    estimatedInputTokens,
    onProgress,
    signal,
    invokeGemini,
    validateParsed,
  } = options;

  return callGeminiWithQuota<T>({
    model,
    contextLabel,
    estimatedInputTokens,
    onProgress,
    signal,
    invoke: async (activeModel) => {
      const response = await invokeGemini(activeModel);
      const parsed = parseJsonSafely<T>(response.text, contextLabel);
      if (validateParsed && !validateParsed(parsed)) {
        throw new AIParseError(
          `Incomplete JSON payload returned by Gemini (${contextLabel}).`
        );
      }
      if (parsed && typeof parsed === "object") {
        Object.defineProperty(parsed, "__modelUsed", {
          value: activeModel,
          enumerable: false,
        });
        if (response.usageMetadata?.promptTokenCount) {
          Object.defineProperty(parsed, "__promptTokenCount", {
            value: response.usageMetadata.promptTokenCount,
            enumerable: false,
          });
        }
      }
      return parsed;
    },
    extractPromptTokenCount: (parsed) =>
      (parsed as { __promptTokenCount?: number })?.__promptTokenCount,
  });
}

function isRealVideoUnavailableError(raw: string): boolean {
  const lower = raw.toLowerCase();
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

export function formatFriendlyGeminiError(
  error: unknown,
  contextLabel = "GeminiAPI"
): {
  status: number;
  code: string;
  error: string;
  errorMm: string;
  detail: string;
  rateLimitUrl?: string;
} {
  console.error(`[${contextLabel}]`, error);

  if (error instanceof DailyQuotaExhaustedError) {
    return {
      status: 429,
      code: "DAILY_QUOTA_EXCEEDED",
      error:
        "Daily Gemini Free Tier quota is exhausted for today. View your limits at https://ai.dev/rate-limit or switch to a billing-enabled API key in Settings > Secrets.",
      errorMm:
        "ယနေ့အတွက် Gemini Free Tier နေ့စဉ် Quota ကုန်သွားပါပြီ။ https://ai.dev/rate-limit တွင် Quota စစ်ဆေးပါ (သို့) Settings > Secrets တွင် Billing API Key ပြောင်းလဲပါ။",
      detail: error.detail,
      rateLimitUrl: "https://ai.dev/rate-limit",
    };
  }

  const raw =
    error instanceof Error ? error.message : String(error || "Unknown error");
  const lower = raw.toLowerCase();

  if (isRateLimitError(error) && isDailyQuotaExhausted(error)) {
    return {
      status: 429,
      code: "DAILY_QUOTA_EXCEEDED",
      error:
        "Daily Gemini Free Tier quota is exhausted for today. View your limits at https://ai.dev/rate-limit or switch to a billing-enabled API key in Settings > Secrets.",
      errorMm:
        "ယနေ့အတွက် Gemini Free Tier နေ့စဉ် Quota ကုန်သွားပါပြီ။ https://ai.dev/rate-limit တွင် Quota စစ်ဆေးပါ (သို့) Settings > Secrets တွင် Billing API Key ပြောင်းလဲပါ။",
      detail: raw,
      rateLimitUrl: "https://ai.dev/rate-limit",
    };
  }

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

  if (isRateLimitError(error)) {
    return {
      status: 429,
      code: "QUOTA_EXCEEDED",
      error:
        "Gemini API rate limit exceeded even after waiting and retrying. Check usage at https://ai.dev/rate-limit or wait 1 minute before retrying.",
      errorMm:
        "Gemini API အသုံးပြုမှု ပမာဏ (Quota) ဆက်တိုက် ပြည့်နေပါသည်။ ၁ မိနစ်ခန့် စောင့်ပြီး ထပ်ကြိုးစားပါ (သို့) https://ai.dev/rate-limit တွင် စစ်ဆေးပါ။",
      detail: raw,
      rateLimitUrl: "https://ai.dev/rate-limit",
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

  if (is503UnavailableError(error)) {
    return {
      status: 503,
      code: "AI_BUSY",
      error:
        "Google's AI servers are very busy right now (503 high demand). We retried for about 2 minutes. Please wait 1–2 minutes and press Retry.",
      errorMm:
        "Google AI ဆာဗာများ ယခု အလွန်အလုပ်များနေပါသည် (503)။ ၂ မိနစ်ခန့် အလိုအလျောက် ပြန်ကြိုးစားပြီးပါပြီ။ ၁-၂ မိနစ်စောင့်ပြီး Retry ကို ထပ်နှိပ်ပါ။",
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

// ============================================================================
// Content-Negotiated NDJSON Progress Responder (supports live progress OR standard JSON)
// ============================================================================
export interface ProgressResponder {
  isStreaming: boolean;
  isFinished: () => boolean;
  signal: AbortSignal;
  onProgress: ProgressCallback;
  sendResult: (data: unknown, statusCode?: number) => void;
  sendError: (statusCode: number, errorBody: unknown) => void;
}

export function createProgressResponder(
  req: Request,
  res: Response
): ProgressResponder {
  const wantsStream =
    req.headers["x-progress-stream"] === "1" || req.query.stream === "1";

  let headersStarted = false;
  let clientAborted = false;
  let finished = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  const abortController = new AbortController();

  const clearHeartbeat = () => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  // Listen on `res` (ServerResponse), NOT `req`: Node emits `req` 'close'
  // immediately after Express finishes reading the POST JSON body.
  res.on("close", () => {
    if (!res.writableEnded) {
      clientAborted = true;
      clearHeartbeat();
      abortController.abort(createAbortError("Client closed connection"));
    }
  });

  const ensureStreamStarted = () => {
    if (!wantsStream || headersStarted || res.headersSent) return;
    headersStarted = true;
    res.status(200);
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
  };

  const writeNdjsonLine = (obj: unknown) => {
    if (clientAborted || res.writableEnded || res.destroyed) return;
    ensureStreamStarted();
    try {
      res.write(`${JSON.stringify(obj)}\n`);
    } catch {
      // Ignore write error after client disconnect
    }
  };

  const endStreamSafely = () => {
    clearHeartbeat();
    try {
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch {
      // Ignore end error on closed socket
    }
  };

  // Emit a keep-alive heartbeat every 10s so hosting proxies never close idle streams
  if (wantsStream) {
    heartbeatTimer = setInterval(() => {
      if (finished || clientAborted || res.writableEnded || res.destroyed) {
        clearHeartbeat();
        return;
      }
      writeNdjsonLine({
        type: "progress",
        stage: "heartbeat",
        message: "Still working… (ဆက်လုပ်နေဆဲ)",
      });
    }, 10_000);
    heartbeatTimer.unref?.();
  }

  return {
    isStreaming: wantsStream,
    isFinished: () => finished || res.writableEnded,
    signal: abortController.signal,
    onProgress: (info) => {
      if (wantsStream && !finished) {
        writeNdjsonLine({ type: "progress", ...info });
      }
    },
    sendResult: (data, statusCode = 200) => {
      clearHeartbeat();
      if (finished || res.writableEnded) return;
      finished = true;
      if (wantsStream) {
        try {
          writeNdjsonLine({ type: "result", status: statusCode, data });
        } catch (serErr) {
          const msg =
            serErr instanceof Error ? serErr.message : "Response serialization error";
          writeNdjsonLine({
            type: "error",
            status: 500,
            error: { code: "SERIALIZE_ERROR", error: msg },
          });
        }
        endStreamSafely();
      } else {
        res.status(statusCode).json(data);
      }
    },
    sendError: (statusCode, errorBody) => {
      clearHeartbeat();
      if (finished || res.writableEnded) return;
      finished = true;
      if (wantsStream) {
        writeNdjsonLine({ type: "error", status: statusCode, error: errorBody });
        endStreamSafely();
      } else {
        res.status(statusCode).json(errorBody);
      }
    },
  };
}
