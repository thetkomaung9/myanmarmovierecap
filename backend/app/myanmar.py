"""Myanmar text helpers: syllable breaking (so subtitle lines wrap cleanly) and SRT writing."""
import re

# Syllable break pattern (after Ye Kyaw Thu's sylbreak)
_CONSONANT = "က-အ"
_EN = "a-zA-Z0-9"
_OTHER = r"ဣဤဥဦဧဩဪဿ၌၍၏၀-၉၊။!-/:-@\[-`{-~\s"
_BREAK = re.compile(
    r"((?<!္)[" + _CONSONANT + r"](?![်္])|[" + _EN + _OTHER + r"])"
)


def syllables(text: str) -> list[str]:
    return [s for s in _BREAK.sub(r"|\1", text).split("|") if s]


def wrap(text: str, width: int = 34) -> list[str]:
    lines, cur = [], ""
    for tok in syllables(text.strip()):
        if len(cur) + len(tok) > width and cur.strip() and tok not in "။၊,.!?":
            cut = cur.rfind(" ")
            if cut > width * 0.5:  # prefer breaking at a space
                lines.append(cur[:cut].strip())
                cur = cur[cut + 1 :] + tok
            else:
                lines.append(cur.strip())
                cur = tok
        else:
            cur += tok
    if cur.strip():
        lines.append(cur.strip())
    return lines


def chunks(text: str, max_chars: int = 68) -> list[str]:
    """Split narration into subtitle-sized pieces (≤ 2 lines each)."""
    pieces = [p.strip() for p in re.split(r"(?<=[။၊!?.])\s*", text) if p.strip()]
    out: list[str] = []
    for p in pieces:
        if len(p) <= max_chars:
            out.append(p)
        else:
            out.extend(wrap(p, max_chars))
    return out or [text]


def timed_chunks(text: str, start: float, end: float):
    parts = chunks(text)
    total = sum(len(p) for p in parts) or 1
    t, out = start, []
    for p in parts:
        d = (end - start) * len(p) / total
        out.append((t, t + d, p))
        t += d
    return out


def _ts(sec: float) -> str:
    ms = int(round(max(sec, 0) * 1000))
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02}:{m:02}:{s:02},{ms:03}"


def write_srt(path, items):
    """items: iterable of (start, end, text)."""
    blocks = []
    for i, (a, b, text) in enumerate(items, 1):
        body = "\n".join(wrap(text)) or " "
        blocks.append(f"{i}\n{_ts(a)} --> {_ts(b)}\n{body}\n")
    path.write_text("\n".join(blocks), encoding="utf-8")


def write_ass(path, items, font: str, size: int = 44, width: int = 1280, height: int = 720):
    """Write an .ass subtitle file with the style embedded (no force_style quoting needed)."""
    def t(sec: float) -> str:
        cs = int(round(max(sec, 0) * 100))
        h, cs = divmod(cs, 360000)
        m, cs = divmod(cs, 6000)
        s_, cs = divmod(cs, 100)
        return f"{h}:{m:02}:{s_:02}.{cs:02}"

    head = (
        "[Script Info]\nScriptType: v4.00+\nWrapStyle: 2\n"
        f"PlayResX: {width}\nPlayResY: {height}\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
        "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, "
        "Alignment, MarginL, MarginR, MarginV, Encoding\n"
        f"Style: Default,{font},{size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,"
        "0,0,0,0,100,100,0,0,1,3,0,2,40,40,40,1\n\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )
    lines = []
    for a, b, text in items:
        body = "\\N".join(x.replace("{", "(").replace("}", ")") for x in wrap(text)) or " "
        lines.append(f"Dialogue: 0,{t(a)},{t(b)},Default,,0,0,0,,{body}")
    path.write_text(head + "\n".join(lines) + "\n", encoding="utf-8")
