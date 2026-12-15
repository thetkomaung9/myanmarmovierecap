/**
 * Central configurable Gemini model constants.
 * Keeps higher-quota lightweight Flash-Lite for bulk operations (translation,
 * TTS-fit shortening, script polish, chapter summarization, story memory, audit)
 * and reserves the larger Recap/Storyboard writer model for primary video recap
 * & Story Studio storyboard synthesis.
 */

export const GEMINI_MODELS = {
  // Primary recap & storyboard synthesis (larger reasoning model)
  RECAP_WRITER: process.env.GEMINI_RECAP_MODEL || "gemini-4-hydrogen",
  STORYBOARD_WRITER:
    process.env.GEMINI_STORYBOARD_MODEL || "gemini-4-hydrogen",

  // Bulk high-volume text tasks & automatic 503 high-demand Flash fallback
  BULK_FLASH_LITE: process.env.GEMINI_BULK_MODEL || "gemini-3.5-flash-lite",
  FLASH_FALLBACK: process.env.GEMINI_FLASH_FALLBACK_MODEL || "gemini-3.5-flash-lite",
  FLASH_FALLBACK_2: process.env.GEMINI_FLASH_FALLBACK_2_MODEL || "",

  // Audio transcription, TTS, image, Veo & Live
  TRANSCRIBE: process.env.GEMINI_TRANSCRIBE_MODEL || "gemini-3.5-transcribe",
  TTS: process.env.GEMINI_TTS_MODEL || "gemini-3.8-flash-lite-tts",
  IMAGE_PRIMARY:
    process.env.GEMINI_IMAGE_MODEL || "gemini-3.1-flash-lite-image",
  IMAGE_FALLBACK:
    process.env.GEMINI_IMAGE_FALLBACK_MODEL || "gemini-2.5-flash-image",
  VEO: process.env.GEMINI_VEO_MODEL || "veo-3.1-fast-generate-preview",
  LIVE: process.env.GEMINI_LIVE_MODEL || "gemini-4-live",
} as const;

export const FREE_TIER_LIMITS = {
  // Target rolling 60s token budget safely below the 250,000 TPM free-tier ceiling
  ROLLING_TPM_BUDGET: 220_000,
  ROLLING_WINDOW_MS: 60_000,
  // Video duration threshold above which sequential 8-minute chunks are used
  LONG_VIDEO_THRESHOLD_SEC: 10 * 60, // 10 minutes
  VIDEO_CHUNK_WINDOW_SEC: 8 * 60, // 8 minutes
  // Token estimates per second of video at different media resolutions
  VIDEO_TOKENS_PER_SEC_LOW: 100, // ~66 visual (LOW res 1fps) + ~32 audio
  VIDEO_TOKENS_PER_SEC_MEDIUM: 260,
  VIDEO_TOKENS_PER_SEC_HIGH: 300,
  MAX_429_RETRIES: 4,
  RETRY_5XX_BACKOFF_MS: [2000, 5000, 10000, 20000] as readonly number[],
  RETRY_503_BACKOFF_MS: [
    3000, 6000, 10000, 15000, 20000, 25000, 30000,
  ] as readonly number[],
} as const;
