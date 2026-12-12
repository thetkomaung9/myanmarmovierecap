#!/bin/bash
# Myanmar Recap Studio — one-time setup (macOS)
set -e
cd "$(dirname "$0")"
if ! command -v brew >/dev/null; then echo "❌ Homebrew မရှိပါ — https://brew.sh မှာ install လုပ်ပြီး ပြန် run ပါ"; exit 1; fi
command -v ffmpeg >/dev/null || brew install ffmpeg
command -v node   >/dev/null || brew install node
echo "▶ Backend (Python) packages..."
cd backend
[ -d .venv ] || python3 -m venv .venv
source .venv/bin/activate
pip install -q -U pip
pip install -q -r requirements.txt
cd ../frontend
echo "▶ Frontend (npm) packages..."
npm install --silent
if grep -q "your-gemini-key" ../backend/.env; then
  echo "⚠️  backend/.env ထဲမှာ GEMINI_API_KEY မထည့်ရသေးပါ — ဖွင့်ပေးပါမယ်"
  open -e ../backend/.env
fi
echo "✅ Setup ပြီးပါပြီ။ ./start.sh ကို run ပါ"
