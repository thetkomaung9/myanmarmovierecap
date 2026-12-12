"""FastAPI server. Jobs run one at a time in a background worker (video work is heavy)."""
from __future__ import annotations

import json
import shutil
import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from . import config, pipeline

app = FastAPI(title="Myanmar Recap & Translate")
app.add_middleware(CORSMiddleware, allow_origins=config.CORS_ORIGINS,
                   allow_methods=["*"], allow_headers=["*"])

VOICES = {
    "my-MM-NilarNeural": "နီလာ (အမျိုးသမီး)",
    "my-MM-ThihaNeural": "သီဟ (အမျိုးသား)",
}

executor = ThreadPoolExecutor(max_workers=1)
jobs: dict[str, dict] = {}
lock = threading.Lock()


class Options(BaseModel):
    mode: Literal["recap", "translate"] = "recap"
    voice: str = "my-MM-NilarNeural"
    target_minutes: int = Field(5, ge=1, le=20)
    dub: bool = True
    subtitles: bool = True


class LinkJob(Options):
    url: str


def _update(job_id: str, **kw):
    with lock:
        jobs[job_id].update(kw, updated=time.time())
        (config.DATA_DIR / job_id / "job.json").write_text(json.dumps(jobs[job_id], ensure_ascii=False))


def _run(job_id: str, opts: Options, url: str | None, upload: Path | None):
    workdir = config.DATA_DIR / job_id

    def report(step: str, progress: float):
        _update(job_id, step=step, progress=round(min(max(progress, 0), 1), 3))

    try:
        _update(job_id, status="running")
        if url:
            src, title = pipeline.download(url, workdir, report)
        else:
            src, title = upload, upload.stem
        _update(job_id, title=title)
        dur, _ = pipeline.media_info(src)
        if dur > config.MAX_VIDEO_MINUTES * 60:
            raise RuntimeError(f"Video က {config.MAX_VIDEO_MINUTES} မိနစ်ထက် ရှည်နေပါတယ်")

        lang, segs = pipeline.transcribe(src, workdir, report)
        (workdir / "transcript.json").write_text(json.dumps(segs, ensure_ascii=False, indent=1))

        if opts.mode == "recap":
            script = pipeline.make_recap_script(segs, lang, title, dur, opts.target_minutes, report)
            (workdir / "script.json").write_text(json.dumps(script, ensure_ascii=False, indent=1))
            _update(job_id, title=script.get("title") or title)
            pipeline.render_recap(src, workdir, script, opts.voice, opts.subtitles, report)
        else:
            texts = pipeline.translate_segments(segs, lang, report)
            pipeline.render_translate(src, workdir, segs, texts, opts.voice, opts.dub,
                                      opts.subtitles, report)
        _update(job_id, status="done", step="ပြီးပါပြီ ✅", progress=1.0, language=lang)
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        _update(job_id, status="error", step="အမှားဖြစ်သွားပါတယ်", error=str(e)[:800])


def _new_job(opts: Options, source: str) -> str:
    if opts.voice not in VOICES:
        raise HTTPException(400, "Unknown voice")
    job_id = uuid.uuid4().hex[:12]
    (config.DATA_DIR / job_id).mkdir(parents=True)
    with lock:
        jobs[job_id] = {"id": job_id, "status": "queued", "step": "တန်းစီစောင့်နေသည်",
                        "progress": 0.0, "source": source, "title": None, "error": None,
                        "options": opts.model_dump(), "created": time.time()}
    _update(job_id)
    return job_id


@app.get("/api/voices")
def voices():
    return VOICES


@app.post("/api/jobs")
def create_job(body: LinkJob):
    if not body.url.startswith(("http://", "https://")):
        raise HTTPException(400, "Link မှားနေပါတယ်")
    opts = Options(**body.model_dump(exclude={"url"}))
    job_id = _new_job(opts, body.url)
    executor.submit(_run, job_id, opts, body.url, None)
    return jobs[job_id]


@app.post("/api/jobs/upload")
async def create_upload_job(
    file: UploadFile = File(...),
    mode: Literal["recap", "translate"] = Form("recap"),
    voice: str = Form("my-MM-NilarNeural"),
    target_minutes: int = Form(5),
    dub: bool = Form(True),
    subtitles: bool = Form(True),
):
    opts = Options(mode=mode, voice=voice, target_minutes=target_minutes, dub=dub, subtitles=subtitles)
    job_id = _new_job(opts, file.filename or "upload")
    suffix = Path(file.filename or "video.mp4").suffix or ".mp4"
    dest = config.DATA_DIR / job_id / f"upload{suffix}"
    with dest.open("wb") as f:
        shutil.copyfileobj(file.file, f)
    executor.submit(_run, job_id, opts, None, dest)
    return jobs[job_id]


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(404, "Job not found")
    return job


@app.get("/api/jobs")
def list_jobs():
    return sorted(jobs.values(), key=lambda j: j["created"], reverse=True)[:30]


def _file(job_id: str, name: str) -> Path:
    if job_id not in jobs:
        raise HTTPException(404, "Job not found")
    p = config.DATA_DIR / job_id / name
    if not p.exists():
        raise HTTPException(404, "File not ready")
    return p


@app.get("/api/jobs/{job_id}/video")
def get_video(job_id: str):
    return FileResponse(_file(job_id, "output.mp4"), media_type="video/mp4",
                        filename=f"myanmar-{job_id}.mp4")


@app.get("/api/jobs/{job_id}/srt")
def get_srt(job_id: str):
    return FileResponse(_file(job_id, "myanmar.srt"), media_type="text/plain",
                        filename=f"myanmar-{job_id}.srt")


@app.get("/api/jobs/{job_id}/script")
def get_script(job_id: str):
    return json.loads(_file(job_id, "script.json").read_text())


# Reload finished jobs after a restart
for f in config.DATA_DIR.glob("*/job.json"):
    try:
        j = json.loads(f.read_text())
        if j.get("status") in ("queued", "running"):
            j.update(status="error", error="Server restart ဖြစ်သွားလို့ ရပ်သွားပါတယ်")
        jobs[j["id"]] = j
    except Exception:  # noqa: BLE001
        pass
