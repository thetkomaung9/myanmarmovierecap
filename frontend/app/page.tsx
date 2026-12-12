"use client";

import { useEffect, useRef, useState } from "react";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

type Job = {
  id: string;
  status: "queued" | "running" | "done" | "error";
  step: string;
  progress: number;
  title: string | null;
  error: string | null;
  source: string;
  options: { mode: "recap" | "translate" };
};

export default function Home() {
  const [source, setSource] = useState<"link" | "file">("link");
  const [url, setUrl] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [mode, setMode] = useState<"recap" | "translate">("recap");
  const [voice, setVoice] = useState("my-MM-NilarNeural");
  const [minutes, setMinutes] = useState(5);
  const [dub, setDub] = useState(true);
  const [subtitles, setSubtitles] = useState(true);
  const [job, setJob] = useState<Job | null>(null);
  const [history, setHistory] = useState<Job[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const loadHistory = () =>
    fetch(`${API}/api/jobs`).then((r) => r.json()).then(setHistory).catch(() => {});

  useEffect(() => {
    loadHistory();
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, []);

  const poll = (id: string) => {
    if (timer.current) clearInterval(timer.current);
    timer.current = setInterval(async () => {
      try {
        const j: Job = await fetch(`${API}/api/jobs/${id}`).then((r) => r.json());
        setJob(j);
        if (j.status === "done" || j.status === "error") {
          clearInterval(timer.current!);
          loadHistory();
        }
      } catch {
        /* server busy — try again next tick */
      }
    }, 2000);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      let res: Response;
      if (source === "link") {
        res = await fetch(`${API}/api/jobs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url, mode, voice, target_minutes: minutes, dub, subtitles }),
        });
      } else {
        if (!file) throw new Error("Video file ရွေးပါ");
        const fd = new FormData();
        fd.append("file", file);
        fd.append("mode", mode);
        fd.append("voice", voice);
        fd.append("target_minutes", String(minutes));
        fd.append("dub", String(dub));
        fd.append("subtitles", String(subtitles));
        res = await fetch(`${API}/api/jobs/upload`, { method: "POST", body: fd });
      }
      if (!res.ok) throw new Error((await res.json()).detail || "Server error");
      const j: Job = await res.json();
      setJob(j);
      poll(j.id);
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const running = job && (job.status === "queued" || job.status === "running");

  return (
    <main className="wrap">
      <header>
        <h1>🎬 Myanmar Recap Studio</h1>
        <p className="sub">Video link ထည့်ရုံနဲ့ မြန်မာ recap video ဒါမှမဟုတ် မြန်မာ ဘာသာပြန် video ရယူပါ</p>
      </header>

      <form className="card" onSubmit={submit}>
        <div className="tabs">
          <button type="button" className={mode === "recap" ? "on" : ""} onClick={() => setMode("recap")}>
            📖 Recap (အကျဉ်းချုပ်)
          </button>
          <button type="button" className={mode === "translate" ? "on" : ""} onClick={() => setMode("translate")}>
            🌐 ဘာသာပြန်
          </button>
        </div>

        <div className="row">
          <label className="radio">
            <input type="radio" checked={source === "link"} onChange={() => setSource("link")} /> Link
          </label>
          <label className="radio">
            <input type="radio" checked={source === "file"} onChange={() => setSource("file")} /> File upload
          </label>
        </div>

        {source === "link" ? (
          <input
            className="input"
            type="url"
            required
            placeholder="https://www.youtube.com/watch?v=..."
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        ) : (
          <input className="input" type="file" accept="video/*" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        )}

        <div className="grid">
          <label>
            အသံ
            <select value={voice} onChange={(e) => setVoice(e.target.value)}>
              <option value="my-MM-NilarNeural">နီလာ (အမျိုးသမီး)</option>
              <option value="my-MM-ThihaNeural">သီဟ (အမျိုးသား)</option>
            </select>
          </label>

          {mode === "recap" ? (
            <label>
              Recap အရှည် — {minutes} မိနစ်
              <input type="range" min={1} max={20} value={minutes} onChange={(e) => setMinutes(+e.target.value)} />
            </label>
          ) : (
            <label className="check">
              <input type="checkbox" checked={dub} onChange={(e) => setDub(e.target.checked)} /> မြန်မာ အသံနဲ့ dub လုပ်မယ်
            </label>
          )}

          <label className="check">
            <input type="checkbox" checked={subtitles} onChange={(e) => setSubtitles(e.target.checked)} /> မြန်မာ စာတန်းထိုး ထည့်မယ်
          </label>
        </div>

        <button className="go" disabled={busy || !!running}>
          {busy ? "ပို့နေသည်..." : running ? "လုပ်ဆောင်နေသည်..." : "🚀 စတင်မယ်"}
        </button>
        {err && <p className="error">{err}</p>}
        <p className="note">
          ⚠️ ကိုယ်ပိုင် video သို့မဟုတ် ခွင့်ပြုချက်ရှိသော content များကိုသာ အသုံးပြုပါ။ ရုပ်ရှင်များကို ပြန်တင်ပါက copyright claim ခံရနိုင်ပါသည်။
        </p>
      </form>

      {job && (
        <section className="card">
          <h2>{job.title || job.source}</h2>
          <div className="bar">
            <div style={{ width: `${Math.round(job.progress * 100)}%` }} className={job.status} />
          </div>
          <p className="step">
            {job.step} · {Math.round(job.progress * 100)}%
          </p>
          {job.status === "error" && <p className="error">{job.error}</p>}
          {job.status === "done" && (
            <>
              <video controls src={`${API}/api/jobs/${job.id}/video`} className="player" />
              <div className="row">
                <a className="btn" href={`${API}/api/jobs/${job.id}/video`}>⬇️ Video</a>
                <a className="btn ghost" href={`${API}/api/jobs/${job.id}/srt`}>⬇️ မြန်မာ .srt</a>
              </div>
            </>
          )}
        </section>
      )}

      {history.length > 0 && (
        <section className="card">
          <h2>ယခင် video များ</h2>
          <ul className="hist">
            {history.map((h) => (
              <li key={h.id}>
                <button type="button" onClick={() => { setJob(h); if (h.status === "running" || h.status === "queued") poll(h.id); }}>
                  {h.options?.mode === "translate" ? "🌐" : "📖"} {h.title || h.source}
                </button>
                <span className={`tag ${h.status}`}>{h.status}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
