import os
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.getenv("DATA_DIR", BASE_DIR / "data")).resolve()
FONTS_DIR = BASE_DIR / "fonts"

# AI provider: "gemini" (free tier on Google AI Studio) or "anthropic"
LLM_PROVIDER = os.getenv("LLM_PROVIDER", "gemini").lower()
GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")
ANTHROPIC_MODEL = os.getenv("ANTHROPIC_MODEL", "claude-sonnet-5-5")

# Speech-to-text (faster-whisper). tiny / base / small / medium / large-v3
WHISPER_MODEL = os.getenv("WHISPER_MODEL", "small")
WHISPER_DEVICE = os.getenv("WHISPER_DEVICE", "auto")
WHISPER_COMPUTE = os.getenv("WHISPER_COMPUTE", "int8")

# Subtitles: on Mac "Myanmar Sangam MN" is built in; or drop a .ttf into backend/fonts/
SUB_FONT = os.getenv("SUB_FONT", "Noto Sans Myanmar")
SUB_FONT_SIZE = int(os.getenv("SUB_FONT_SIZE", "20"))

TTS_RATE = os.getenv("TTS_RATE", "+0%")
MAX_VIDEO_MINUTES = int(os.getenv("MAX_VIDEO_MINUTES", "180"))
CORS_ORIGINS = [o.strip() for o in os.getenv("CORS_ORIGINS", "http://localhost:3000").split(",")]

DATA_DIR.mkdir(parents=True, exist_ok=True)
