"""Video pipeline: download → transcribe → AI (recap / translate) → Myanmar TTS → ffmpeg render."""
from __future__ import annotations

import asyncio
import json
import shutil
import subprocess
import wave
from pathlib import Path
from typing import Callable

import numpy as np

from . import config, llm, myanmar

Report = Callable[[str, float], None]  # (step message, overall progress 0..1)

ENC = [
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-r", "30",
    "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "2",
]
FIT_720P = (
    "scale=1280:720:force_original_aspect_ratio=decrease,"
    "pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30"
)
SR = 24000  # sample rate for the dubbing track


# ---------------------------------------------------------------- helpers
def sh(cmd: list[str], cwd: Path | None = None) -> str:
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"{cmd[0]} failed:\n{r.stderr[-1500:]}")
    return r.stdout


def media_info(path: Path) -> tuple[float, bool]:
    d = json.loads(sh(["ffprobe", "-v", "error", "-print_format", "json",
                       "-show_format", "-show_streams", str(path)]))
    dur = float(d["format"].get("duration") or 0)
    has_audio = any(s.get("codec_type") == "audio" for s in d["streams"])
    return dur, has_audio


_HAS_SUBTITLES_FILTER = None


def can_burn_subtitles() -> bool:
    """True if this ffmpeg build has the libass 'subtitles' filter."""
    global _HAS_SUBTITLES_FILTER
    if _HAS_SUBTITLES_FILTER is None:
        r = subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True)
        _HAS_SUBTITLES_FILTER = any(
            len(l.split()) > 1 and l.split()[1] == "subtitles" for l in r.stdout.splitlines()
        )
    return _HAS_SUBTITLES_FILTER


def sub_filter(workdir: Path, ass_name: str) -> str:
    """ffmpeg subtitles filter for an .ass file (style lives inside the file, so no quoting issues).
    Uses relative paths because ffmpeg runs with cwd=workdir."""
    extra = ""
    if config.FONTS_DIR.exists() and any(config.FONTS_DIR.glob("*.[ot]tf")):
        dst = workdir / "fonts"
        if not dst.exists():
            shutil.copytree(config.FONTS_DIR, dst)
        extra = ":fontsdir=fonts"
    return f"subtitles=filename={ass_name}{extra}"


def write_subs(workdir: Path, stem: str, items) -> str:
    """Write <stem>.srt and <stem>.ass; return the .ass file name."""
    items = list(items)
    myanmar.write_srt(workdir / f"{stem}.srt", items)
    myanmar.write_ass(workdir / f"{stem}.ass", items, config.SUB_FONT, config.SUB_FONT_SIZE * 2 + 4)
    return f"{stem}.ass"


def mux_soft_subs(workdir: Path, video: str, srt: str, out: str):
    """Fallback when ffmpeg has no libass: attach subtitles as a selectable track."""
    sh(["ffmpeg", "-y", "-i", video, "-i", srt, "-map", "0", "-map", "1", "-c", "copy",
        "-c:s", "mov_text", "-metadata:s:s:0", "language=mya", "-movflags", "+faststart", out],
       cwd=workdir)


# ---------------------------------------------------------------- 1. download
def download(url: str, workdir: Path, report: Report) -> tuple[Path, str]:
    import yt_dlp

    def hook(d):
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate")
            if total:
                report("Video ဒေါင်းလုဒ်လုပ်နေသည်", 0.15 * d["downloaded_bytes"] / total)

    opts = {
        "format": "bv*[height<=720]+ba/b[height<=720]/b",
        "outtmpl": str(workdir / "source.%(ext)s"),
        "merge_output_format": "mp4",
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "progress_hooks": [hook],
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=False)
        if (info.get("duration") or 0) > config.MAX_VIDEO_MINUTES * 60:
            raise RuntimeError(f"Video က {config.MAX_VIDEO_MINUTES} မိနစ်ထက် ရှည်နေပါတယ်")
        ydl.process_info(info)
    files = [p for p in workdir.glob("source.*") if p.suffix not in (".part", ".ytdl")]
    if not files:
        raise RuntimeError("Download မအောင်မြင်ပါ")
    return max(files, key=lambda p: p.stat().st_size), info.get("title") or "video"


# ---------------------------------------------------------------- 2. transcribe
_whisper = None


def transcribe(src: Path, workdir: Path, report: Report) -> tuple[str, list[dict]]:
    global _whisper
    from faster_whisper import WhisperModel

    audio = workdir / "audio.wav"
    sh(["ffmpeg", "-y", "-i", str(src), "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(audio)])
    report("အသံကို စာသားပြောင်းနေသည် (Whisper)", 0.16)
    if _whisper is None:
        _whisper = WhisperModel(config.WHISPER_MODEL, device=config.WHISPER_DEVICE,
                                compute_type=config.WHISPER_COMPUTE)
    # Decode the 16 kHz mono WAV ourselves (avoids PyAV version issues in faster-whisper)
    with wave.open(str(audio), "rb") as w:
        pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)
    samples = pcm.astype(np.float32) / 32768.0
    segments, info = _whisper.transcribe(samples, vad_filter=True)
    out = []
    for s in segments:
        if s.text.strip():
            out.append({"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip()})
        if info.duration:
            report("အသံကို စာသားပြောင်းနေသည် (Whisper)", 0.16 + 0.24 * min(s.end / info.duration, 1))
    if not out:
        raise RuntimeError("Video ထဲမှာ စကားပြောသံ မတွေ့ပါ")
    return info.language, out


# ---------------------------------------------------------------- 3a. AI: translate
TRANSLATE_PROMPT = """Translate these subtitle lines (source language: {lang}) into natural, spoken Myanmar (Burmese).
Use Myanmar Unicode (not Zawgyi). Keep each line short and conversational, keep names recognisable.
Return ONLY a JSON array of exactly {n} strings, in the same order.

Lines:
{lines}"""


def translate_segments(segs: list[dict], lang: str, report: Report) -> list[str]:
    out: list[str] = []
    batch_size = 50
    for i in range(0, len(segs), batch_size):
        lines = [s["text"] for s in segs[i : i + batch_size]]
        prompt = TRANSLATE_PROMPT.format(lang=lang, n=len(lines),
                                         lines=json.dumps(lines, ensure_ascii=False, indent=0))
        result = None
        for _ in range(3):
            try:
                arr = llm.ask_json(prompt, max_tokens=8000)
                if isinstance(arr, list) and len(arr) == len(lines):
                    result = [str(x) for x in arr]
                    break
            except Exception:
                continue
        if result is None:
            raise RuntimeError("AI ဘာသာပြန်တာ မအောင်မြင်ပါ (API key / model စစ်ပါ)")
        out.extend(result)
        report("မြန်မာလို ဘာသာပြန်နေသည်", 0.40 + 0.15 * min((i + batch_size) / len(segs), 1))
    return out


# ---------------------------------------------------------------- 3b. AI: recap script
RECAP_PROMPT = """You write scripts for a popular Myanmar (Burmese) movie-recap YouTube channel.
Below is the timestamped transcript (in seconds) of a video titled "{title}"
(total length {dur:.0f} s, original language: {lang}).

Write a recap narration in natural, engaging spoken Burmese (Myanmar Unicode, not Zawgyi),
third-person storytelling style, covering the story from beginning to end.
The whole narration should take about {minutes} minutes to read aloud (≈{chars} Burmese characters).
Split it into {min_s}-{max_s} scenes in chronological order. For each scene, pick the time range of the
original video that best shows what that narration describes. Each narration is 1–3 sentences.

Return ONLY JSON:
{{"title": "<catchy Burmese title>", "scenes": [{{"start": <sec>, "end": <sec>, "narration": "<Burmese>"}}]}}

Transcript:
{transcript}"""


def _compact_transcript(segs: list[dict], limit: int = 120_000) -> str:
    block = 0.0
    while True:
        lines, cur_t, cur = [], None, []
        for s in segs:
            if cur_t is None:
                cur_t = s["start"]
            cur.append(s["text"])
            if s["end"] - cur_t >= block:
                lines.append(f"[{cur_t:.0f}] {' '.join(cur)}")
                cur_t, cur = None, []
        if cur:
            lines.append(f"[{cur_t:.0f}] {' '.join(cur)}")
        text = "\n".join(lines)
        if len(text) <= limit or block > 120:
            return text[:limit]
        block = block * 2 if block else 10.0


def make_recap_script(segs, lang, title, dur, minutes, report) -> dict:
    report("AI က recap script ရေးနေသည်", 0.42)
    minutes = max(1, min(minutes, 20))
    prompt = RECAP_PROMPT.format(
        title=title, dur=dur, lang=lang, minutes=minutes, chars=minutes * 550,
        min_s=max(4, minutes * 5), max_s=max(8, minutes * 8),
        transcript=_compact_transcript(segs),
    )
    last_err = None
    for _ in range(3):
        try:
            data = llm.ask_json(prompt, max_tokens=12000)
            scenes = [s for s in data.get("scenes", []) if str(s.get("narration", "")).strip()]
            if scenes:
                for s in scenes:
                    s["start"] = max(0.0, min(float(s.get("start", 0)), dur))
                data["scenes"] = scenes
                return data
        except Exception as e:  # noqa: BLE001
            last_err = e
    raise RuntimeError(f"AI recap script မရပါ: {last_err}")


# ---------------------------------------------------------------- 4. Myanmar TTS
async def _tts_many(items: list[tuple[str, Path]], voice: str, concurrency: int = 4):
    import edge_tts

    sem = asyncio.Semaphore(concurrency)

    async def one(text, path):
        async with sem:
            for attempt in range(3):
                try:
                    await edge_tts.Communicate(text, voice, rate=config.TTS_RATE).save(str(path))
                    return
                except Exception:
                    if attempt == 2:
                        raise
                    await asyncio.sleep(1.5)

    await asyncio.gather(*(one(t, p) for t, p in items))


def tts_many(items: list[tuple[str, Path]], voice: str):
    asyncio.run(_tts_many(items, voice))


# ---------------------------------------------------------------- 5a. render: recap
def render_recap(src: Path, workdir: Path, script: dict, voice: str, subtitles: bool,
                 report: Report) -> Path:
    dur, has_audio = media_info(src)
    scenes = script["scenes"]
    report("မြန်မာ အသံ ဖန်တီးနေသည်", 0.56)
    tts_many([(s["narration"], workdir / f"n{i:03}.mp3") for i, s in enumerate(scenes)], voice)

    clips, all_subs, t_total = [], [], 0.0
    for i, sc in enumerate(scenes):
        narr = workdir / f"n{i:03}.mp3"
        speech = media_info(narr)[0]
        d = speech + 0.35
        start = min(sc["start"], max(0.0, dur - d))
        timed = myanmar.timed_chunks(sc["narration"], 0.0, speech)
        all_subs += [(a + t_total, b + t_total, txt) for a, b, txt in timed]

        vf = f"{FIT_720P},tpad=stop_mode=clone:stop_duration={d:.2f}"
        if subtitles and can_burn_subtitles():
            vf += "," + sub_filter(workdir, write_subs(workdir, f"c{i:03}", timed))
        if has_audio:
            af = ("[0:a]volume=0.08,aresample=44100,apad[bg];[1:a]aresample=44100,apad[na];"
                  "[bg][na]amix=inputs=2:duration=first:normalize=0[a]")
        else:
            af = "[1:a]aresample=44100,apad[a]"
        clip = f"c{i:03}.mp4"
        sh(["ffmpeg", "-y", "-ss", f"{start:.2f}", "-t", f"{d:.2f}", "-i", str(src), "-i", narr.name,
            "-filter_complex", f"[0:v]{vf}[v];{af}", "-map", "[v]", "-map", "[a]",
            "-t", f"{d:.2f}", *ENC, clip], cwd=workdir)
        clips.append(clip)
        t_total += d
        report("Recap video တည်ဆောက်နေသည်", 0.75 + 0.22 * (i + 1) / len(scenes))

    (workdir / "list.txt").write_text("".join(f"file '{c}'\n" for c in clips))
    out = workdir / "output.mp4"
    myanmar.write_srt(workdir / "myanmar.srt", all_subs)
    if subtitles and not can_burn_subtitles():
        sh(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", "list.txt", "-c", "copy",
            "joined.mp4"], cwd=workdir)
        mux_soft_subs(workdir, "joined.mp4", "myanmar.srt", out.name)
    else:
        sh(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", "list.txt", "-c", "copy",
            "-movflags", "+faststart", out.name], cwd=workdir)
    return out


# ---------------------------------------------------------------- 5b. render: translate (+ dub)
def _decode(mp3: Path, tempo: float) -> np.ndarray:
    af = f"atempo={tempo:.3f}" if tempo > 1.01 else "anull"
    r = subprocess.run(["ffmpeg", "-v", "error", "-i", str(mp3), "-af", af, "-f", "f32le",
                        "-ac", "1", "-ar", str(SR), "-"], capture_output=True, check=True)
    return np.frombuffer(r.stdout, dtype=np.float32)


def build_dub_track(segs, texts, voice, workdir: Path, total: float, report: Report) -> Path:
    items = [(t, workdir / f"d{i:04}.mp3") for i, t in enumerate(texts) if t.strip()]
    report("မြန်မာ အသံ (dubbing) ဖန်တီးနေသည်", 0.56)
    tts_many(items, voice)
    track = np.zeros(int((total + 10) * SR), dtype=np.float32)
    for i, (seg, text) in enumerate(zip(segs, texts)):
        mp3 = workdir / f"d{i:04}.mp3"
        if not text.strip() or not mp3.exists():
            continue
        nxt = segs[i + 1]["start"] if i + 1 < len(segs) else total
        slot = max(0.6, nxt - seg["start"])
        tempo = min(max(media_info(mp3)[0] / slot, 1.0), 1.7)  # speed up a bit if it doesn't fit
        pcm = _decode(mp3, tempo)
        a = int(seg["start"] * SR)
        b = min(len(track), a + len(pcm))
        track[a:b] += pcm[: b - a]
        if i % 20 == 0:
            report("မြန်မာ အသံ (dubbing) ဖန်တီးနေသည်", 0.6 + 0.15 * i / len(segs))
    pcm16 = (np.clip(track, -1, 1) * 32767).astype(np.int16)
    out = workdir / "dub.wav"
    with wave.open(str(out), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm16.tobytes())
    return out


def render_translate(src: Path, workdir: Path, segs, texts, voice: str, dub: bool,
                     subtitles: bool, report: Report) -> Path:
    dur, has_audio = media_info(src)
    ass = write_subs(workdir, "myanmar", [(s["start"], s["end"], t) for s, t in zip(segs, texts)])
    burn = subtitles and can_burn_subtitles()
    inputs = ["-i", str(src)]
    vf = "[0:v]scale=-2:min(720\\,ih),setsar=1"
    if burn:
        vf += "," + sub_filter(workdir, ass)
    graph = [vf + "[v]"]
    maps = ["-map", "[v]"]
    if dub:
        dub_wav = build_dub_track(segs, texts, voice, workdir, dur, report)
        inputs += ["-i", dub_wav.name]
        if has_audio:
            graph.append("[0:a]volume=0.2,aresample=44100[bg];[1:a]aresample=44100[du];"
                         "[bg][du]amix=inputs=2:duration=first:normalize=0[a]")
        else:
            graph.append("[1:a]aresample=44100[a]")
        maps += ["-map", "[a]"]
    elif has_audio:
        maps += ["-map", "0:a"]
    report("Video တည်ဆောက်နေသည် (subtitle ထည့်နေသည်)", 0.8)
    out = workdir / "output.mp4"
    target = "noburn.mp4" if (subtitles and not burn) else out.name
    sh(["ffmpeg", "-y", *inputs, "-filter_complex", ";".join(graph), *maps,
        "-t", f"{dur:.2f}", *ENC, "-movflags", "+faststart", target], cwd=workdir)
    if target != out.name:
        mux_soft_subs(workdir, target, "myanmar.srt", out.name)
    return out
