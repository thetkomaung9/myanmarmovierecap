#!/usr/bin/env bash
# RecapMM Studio — project data ကို GitHub ပေါ် backup လုပ်ရန်
# အသုံးပြုပုံ:  cd ~/development/recapmm-studio && bash backup.sh
set -e
cd "$(dirname "$0")"

SRC=".data/projects.json"
if [ ! -f "$SRC" ]; then
  echo "❌ $SRC မတွေ့ပါ။ App ကို အနည်းဆုံး တစ်ခါ run ပြီး project လုပ်ထားရပါမယ်။"
  exit 1
fi

mkdir -p backups
STAMP="$(date +%Y-%m-%d_%H%M)"
DEST="backups/projects_${STAMP}.json"
cp "$SRC" "$DEST"
cp "$SRC" "backups/projects_latest.json"
echo "✅ Backup ဖိုင်: $DEST"

git add backups/ backup.sh
if git diff --cached --quiet; then
  echo "ℹ️  ပြောင်းလဲမှု မရှိပါ — commit မလုပ်ပါ။"
  exit 0
fi
git commit -m "backup: project data ${STAMP}"

echo "⬆️  burmese_recap (origin) သို့ push လုပ်နေသည်..."
git push origin main
if git remote | grep -q '^mmr$'; then
  echo "⬆️  myanmarmovierecap (mmr) သို့ push လုပ်နေသည်..."
  git push mmr main
fi
echo "🎉 GitHub backup ပြီးပါပြီ။"
