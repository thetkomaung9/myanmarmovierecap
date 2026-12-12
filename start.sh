#!/bin/bash
# Starts backend (port 8000) + frontend (port 3000) and opens the browser
cd "$(dirname "$0")"
if grep -q "your-gemini-key" backend/.env; then echo "❌ backend/.env ထဲမှာ GEMINI_API_KEY ထည့်ပါ"; open -e backend/.env; exit 1; fi
(cd backend && source .venv/bin/activate && uvicorn app.main:app --port 8000) &
BACKEND=$!
trap "kill $BACKEND 2>/dev/null" EXIT
(sleep 8 && open http://localhost:3000) &
cd frontend && npm run dev
