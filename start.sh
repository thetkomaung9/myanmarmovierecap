#!/bin/bash
# RecapMM Studio (AI Studio app) — run locally on Mac
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "❌ Node.js မရှိပါ — brew install node"; exit 1; }
[ -f .env ] || { echo "❌ .env မရှိပါ — GEMINI_API_KEY=... ထည့်ပါ"; exit 1; }
[ -d node_modules/yt-dlp-exec/bin ] || { echo "▶ npm install (ပထမဆုံးအကြိမ်သာ)..."; SHIM=$(mktemp -d); ln -s "$(command -v python3)" "$SHIM/python"; PATH="$SHIM:$PATH" npm install --legacy-peer-deps || exit 1; }
export PORT=3001
(sleep 6 && open http://localhost:3001) &
npm run dev
