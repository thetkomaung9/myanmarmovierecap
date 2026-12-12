# 🎬 Myanmar Recap Studio

Video link (YouTube စသည်) သို့မဟုတ် video file ထည့်ရုံနဲ့ —

- **📖 Recap mode** — AI က ဇာတ်လမ်းကို မြန်မာလို recap script ရေး → မြန်မာ အသံနဲ့ ပြောပြ → သက်ဆိုင်ရာ အခန်းတွေ ဖြတ်ပြီး recap video ထုတ်ပေး
- **🌐 Translate mode** — နိုင်ငံခြား video ကို မြန်မာ စာတန်းထိုး + (ရွေးချယ်လျှင်) မြန်မာ အသံ dub

```
Link → yt-dlp → Whisper (speech-to-text) → Gemini/Claude (recap / ဘာသာပြန်) → edge-tts (မြန်မာအသံ) → ffmpeg → MP4 + .srt
```

## လိုအပ်ချက်

- Python 3.10+, Node.js 18+
- **ffmpeg** — Mac: `brew install ffmpeg`
- Gemini API key (အခမဲ့) — https://aistudio.google.com → *Get API key*
  (သို့မဟုတ် Anthropic API key)

## Run လုပ်နည်း

**1. Backend**

```bash
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env        # GEMINI_API_KEY ထည့်ပါ
uvicorn app.main:app --port 8000
```

**2. Frontend** (terminal အသစ်)

```bash
cd frontend
npm install
npm run dev
```

Browser မှာ http://localhost:3000 ဖွင့်ပါ။

## Settings (`backend/.env`)

| Key | ရှင်းလင်းချက် |
|---|---|
| `LLM_PROVIDER` | `gemini` သို့မဟုတ် `anthropic` |
| `GEMINI_MODEL` | Model နာမည် — AI Studio မှာ လက်ရှိ ရနိုင်တဲ့ model နဲ့ စစ်ပါ |
| `WHISPER_MODEL` | `small` (မြန်) → `medium` / `large-v3` (ပိုတိကျ၊ နှေး) |
| `SUB_FONT` | Subtitle font။ စာလုံးကွဲနေရင် `Myanmar Sangam MN` (Mac built-in) ပြောင်းပါ၊ ဒါမှမဟုတ် Pyidaungsu / Noto Sans Myanmar `.ttf` ကို `backend/fonts/` ထဲ ထည့်ပါ |
| `TTS_RATE` | မြန်မာ အသံ အမြန်နှုန်း — ဥပမာ `+10%` |

## အချိန်ကြာပုံ (MacBook M1, CPU)

10 မိနစ် video → Whisper `small` နဲ့ ~3–5 မိနစ်၊ ကျန်အဆင့်တွေ ~2–4 မိနစ်။
ရုပ်ရှင် ၂ နာရီဆိုရင် တော်တော်ကြာမယ် — Whisper ကို GPU ရှိတဲ့ server (သို့) Google Colab မှာ run ရင် ပိုမြန်ပါတယ်။

## API

| Method | Path | |
|---|---|---|
| POST | `/api/jobs` | `{url, mode, voice, target_minutes, dub, subtitles}` |
| POST | `/api/jobs/upload` | multipart: `file` + အထက်ပါ fields |
| GET | `/api/jobs/{id}` | status / progress |
| GET | `/api/jobs/{id}/video` | ထွက်လာတဲ့ MP4 |
| GET | `/api/jobs/{id}/srt` | မြန်မာ subtitle |
| GET | `/api/jobs/{id}/script` | Recap script (JSON) |

ဖိုင်တွေအားလုံး `backend/data/<job-id>/` ထဲမှာ သိမ်းထားပါတယ် (transcript.json, script.json စသည်) — script ကို ပြင်ပြီး ပြန် render လုပ်ချင်ရင် အဆင်ပြေပါတယ်။

## ⚠️ သတိပြုရန်

သူများ video / ရုပ်ရှင်တွေကို download လုပ်ပြီး ပြန်တင်တာဟာ YouTube ToS နဲ့ copyright ကို ချိုးဖောက်နိုင်ပြီး claim/strike ခံရနိုင်ပါတယ်။ ကိုယ်ပိုင် content သို့မဟုတ် ခွင့်ပြုချက်ရထားတဲ့ content များနဲ့ အသုံးပြုပါ။
