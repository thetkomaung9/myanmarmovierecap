"""Small wrapper so the rest of the code doesn't care which AI provider is used."""
import json
import re

from . import config

_client = None


def _get_client():
    global _client
    if _client is None:
        if config.LLM_PROVIDER == "anthropic":
            import anthropic

            _client = anthropic.Anthropic()  # reads ANTHROPIC_API_KEY
        else:
            from google import genai

            _client = genai.Client()  # reads GEMINI_API_KEY
    return _client


def ask(prompt: str, max_tokens: int = 8000, want_json: bool = False) -> str:
    client = _get_client()
    if config.LLM_PROVIDER == "anthropic":
        resp = client.messages.create(
            model=config.ANTHROPIC_MODEL,
            max_tokens=max_tokens,
            messages=[{"role": "user", "content": prompt}],
        )
        return "".join(b.text for b in resp.content if getattr(b, "type", "") == "text")

    cfg = {"max_output_tokens": max_tokens}
    if want_json:
        cfg["response_mime_type"] = "application/json"
    resp = client.models.generate_content(model=config.GEMINI_MODEL, contents=prompt, config=cfg)
    return resp.text or ""


def extract_json(text: str):
    text = text.strip()
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    starts = [i for i in (text.find("["), text.find("{")) if i != -1]
    if not starts:
        raise ValueError("AI response had no JSON")
    start = min(starts)
    end = max(text.rfind("]"), text.rfind("}"))
    return json.loads(text[start : end + 1])


def ask_json(prompt: str, max_tokens: int = 8000):
    return extract_json(ask(prompt, max_tokens=max_tokens, want_json=True))
