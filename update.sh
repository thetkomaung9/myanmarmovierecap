#!/bin/bash
# Pull the latest RecapMM Studio from GitHub (synced from Google AI Studio), then run it.
# Your local .env, .npmrc, start.sh and update.sh are not tracked, so they are kept.
cd "$(dirname "$0")"
REPO=https://github.com/thetkomaung9/burmese_recap.git
if [ ! -d .git ]; then
  git init -q -b main && git remote add origin "$REPO"
fi
echo "▶ GitHub က နောက်ဆုံး version ကို ဆွဲယူနေသည်..."
git fetch -q origin main || { echo "❌ git fetch မအောင်မြင်ပါ (GitHub login / internet စစ်ပါ)"; exit 1; }
OLD=$(git rev-parse -q --verify HEAD 2>/dev/null)
git reset -q --hard origin/main
git branch -q --set-upstream-to=origin/main main 2>/dev/null
echo "✅ Updated: $(git log -1 --format='%h  %s  (%cr)')"
if [ -z "$OLD" ] || [ ! -d node_modules ] || ! git diff --quiet "$OLD" HEAD -- package.json package-lock.json; then
  echo "▶ package.json ပြောင်းထားလို့ npm install လုပ်နေသည်..."
  SHIM=$(mktemp -d); ln -s "$(command -v python3)" "$SHIM/python"
  PATH="$SHIM:$PATH" npm install --legacy-peer-deps || exit 1
fi
bash start.sh
