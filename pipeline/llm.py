"""LLM provider adapters for the FashionTube labeler (label_videos.py). Stdlib only.

Every adapter has the same interface:

    adapter.complete(system: str, user: str, max_tokens: int) -> (text, in_tokens, out_tokens)
    adapter.name -> "provider:model" string stored in labels.model

Adapters
  MockAdapter          no network; returns a structurally valid label derived from the title
  OpenAICompatAdapter  POST {OPENAI_COMPAT_BASE_URL}/chat/completions (DeepSeek and other compatible APIs)
                       env: OPENAI_COMPAT_BASE_URL, OPENAI_COMPAT_API_KEY, OPENAI_COMPAT_MODEL
                       optional: OPENAI_COMPAT_JSON_MODE=0 (turn off response_format json_object),
                                 OPENAI_COMPAT_EXTRA_JSON='{"temperature":0.3}' (merged into the body)
  AnthropicAdapter     POST https://api.anthropic.com/v1/messages, anthropic-version 2023-06-01
                       env: ANTHROPIC_API_KEY, ANTHROPIC_MODEL
                       optional: ANTHROPIC_EXTRA_JSON='{"output_config":{"effort":"low"}}' (merged into the body)

Key values are read from the environment only, never logged, and scrubbed from every error message.
Retries: 429 / 5xx / 529 / network errors, exponential backoff with jitter, honours Retry-After.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import math
import os
import random
import re
import socket
import threading
import time
import urllib.error
import urllib.request

RETRY_STATUS = {408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529}
DEFAULT_TIMEOUT = float(os.environ.get("LLM_TIMEOUT", "120"))
DEFAULT_RETRIES = int(os.environ.get("LLM_MAX_RETRIES", "5"))

PROVIDER_ENV = {
    "openai-compat": ("OPENAI_COMPAT_BASE_URL", "OPENAI_COMPAT_API_KEY", "OPENAI_COMPAT_MODEL"),
    "anthropic": ("ANTHROPIC_API_KEY", "ANTHROPIC_MODEL"),
}


class LLMError(Exception):
    """API failure after retries. `status` is the HTTP code (None for network errors)."""

    def __init__(self, msg: str, *, status: int | None = None, retryable: bool = False):
        super().__init__(scrub(msg))
        self.status = status
        self.retryable = retryable


def _secret_values() -> list[str]:
    out = []
    for k, v in os.environ.items():
        if v and len(v) >= 8 and (k.endswith("_KEY") or k.endswith("_TOKEN") or "SECRET" in k):
            out.append(v)
    return out


def scrub(s: str) -> str:
    """Remove any env secret value (and bearer/x-api-key echoes) from a string before it is shown or logged."""
    s = str(s)
    for v in _secret_values():
        s = s.replace(v, "***")
    s = re.sub(r"(?i)(bearer\s+)[A-Za-z0-9._\-]{8,}", r"\1***", s)
    s = re.sub(r"(?i)(x-api-key[\"':\s]+)[A-Za-z0-9._\-]{8,}", r"\1***", s)
    s = re.sub(r"\bsk-[A-Za-z0-9_\-]{8,}", "sk-***", s)
    return s


def missing_env(provider: str) -> list[str]:
    """Names (never values) of required env vars that are unset for this provider."""
    return [k for k in PROVIDER_ENV.get(provider, ()) if not os.environ.get(k)]


def _extra_json(var: str) -> dict:
    raw = os.environ.get(var, "").strip()
    if not raw:
        return {}
    try:
        val = json.loads(raw)
    except json.JSONDecodeError as e:
        raise LLMError(f"{var} is not valid JSON: {e}") from None
    if not isinstance(val, dict):
        raise LLMError(f"{var} must be a JSON object")
    return val


def _deep_merge(base: dict, extra: dict) -> dict:
    out = dict(base)
    for k, v in extra.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def _backoff(attempt: int) -> float:
    return min(60.0, 2.0 * (2 ** attempt)) * (0.75 + random.random() * 0.5)


def _retry_after(e: urllib.error.HTTPError) -> float | None:
    v = e.headers.get("retry-after") if e.headers else None
    if not v:
        return None
    try:
        return min(120.0, max(0.5, float(v)))
    except ValueError:
        return None


def _read_error_body(e: urllib.error.HTTPError) -> str:
    try:
        return e.read().decode("utf-8", "replace")
    except Exception:  # noqa: BLE001 — best effort only
        return ""


def post_json(url: str, headers: dict, payload: dict, *, label: str,
              timeout: float = DEFAULT_TIMEOUT, max_retries: int = DEFAULT_RETRIES) -> dict:
    """POST JSON with retries. Raises LLMError; never includes headers in messages."""
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    attempt = 0
    while True:
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                body = resp.read().decode("utf-8", "replace")
            try:
                return json.loads(body)
            except json.JSONDecodeError:
                raise LLMError(f"{label}: response was not JSON: {body[:200]}") from None
        except urllib.error.HTTPError as e:
            body = _read_error_body(e)
            retryable = e.code in RETRY_STATUS
            if retryable and attempt < max_retries:
                time.sleep(_retry_after(e) or _backoff(attempt))
                attempt += 1
                continue
            raise LLMError(f"{label}: HTTP {e.code}: {body[:600]}", status=e.code, retryable=retryable) from None
        except (urllib.error.URLError, TimeoutError, socket.timeout, ConnectionError,
                http.client.HTTPException) as e:
            if attempt < max_retries:
                time.sleep(_backoff(attempt))
                attempt += 1
                continue
            raise LLMError(f"{label}: network error after {attempt} retries: {e}", retryable=True) from None


class OpenAICompatAdapter:
    provider = "openai-compat"

    def __init__(self, timeout: float = DEFAULT_TIMEOUT, max_retries: int = DEFAULT_RETRIES):
        miss = missing_env(self.provider)
        if miss:
            raise LLMError("missing env: " + ", ".join(miss))
        base = os.environ["OPENAI_COMPAT_BASE_URL"].strip().rstrip("/")
        self.url = base if base.endswith("/chat/completions") else base + "/chat/completions"
        self.model = os.environ["OPENAI_COMPAT_MODEL"].strip()
        self._key = os.environ["OPENAI_COMPAT_API_KEY"].strip()
        self.json_mode = os.environ.get("OPENAI_COMPAT_JSON_MODE", "1") != "0"
        self.extra = _extra_json("OPENAI_COMPAT_EXTRA_JSON")
        self.timeout, self.max_retries = timeout, max_retries
        self._lock = threading.Lock()

    @property
    def name(self) -> str:
        return f"{self.provider}:{self.model}"

    def __repr__(self) -> str:  # never show the key
        return f"<OpenAICompatAdapter {self.model} @ {self.url}>"

    def complete(self, system: str, user: str, max_tokens: int) -> tuple[str, int, int]:
        body = {
            "model": self.model,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "max_tokens": max_tokens,
        }
        if self.json_mode:
            body["response_format"] = {"type": "json_object"}
        body = _deep_merge(body, self.extra)
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {self._key}"}
        try:
            r = post_json(self.url, headers, body, label=self.name, timeout=self.timeout, max_retries=self.max_retries)
        except LLMError as e:
            # Some compatible servers reject response_format: drop JSON mode once and carry on.
            if e.status == 400 and self.json_mode and "response_format" in str(e).lower():
                with self._lock:
                    self.json_mode = False
                body.pop("response_format", None)
                r = post_json(self.url, headers, body, label=self.name, timeout=self.timeout,
                              max_retries=self.max_retries)
            else:
                raise
        try:
            msg = r["choices"][0]["message"]
        except (KeyError, IndexError, TypeError):
            raise LLMError(f"{self.name}: unexpected response shape: {json.dumps(r)[:300]}") from None
        usage = r.get("usage") or {}
        return (msg.get("content") or ""), int(usage.get("prompt_tokens") or 0), int(usage.get("completion_tokens") or 0)


class AnthropicAdapter:
    provider = "anthropic"
    URL = "https://api.anthropic.com/v1/messages"
    VERSION = "2023-06-01"

    def __init__(self, timeout: float = DEFAULT_TIMEOUT, max_retries: int = DEFAULT_RETRIES):
        miss = missing_env(self.provider)
        if miss:
            raise LLMError("missing env: " + ", ".join(miss))
        self.model = os.environ["ANTHROPIC_MODEL"].strip()
        self._key = os.environ["ANTHROPIC_API_KEY"].strip()
        self.extra = _extra_json("ANTHROPIC_EXTRA_JSON")
        self.timeout, self.max_retries = timeout, max_retries

    @property
    def name(self) -> str:
        return f"{self.provider}:{self.model}"

    def __repr__(self) -> str:
        return f"<AnthropicAdapter {self.model}>"

    def complete(self, system: str, user: str, max_tokens: int) -> tuple[str, int, int]:
        body = {
            "model": self.model,
            "max_tokens": max_tokens,
            "system": system,
            "messages": [{"role": "user", "content": user}],
        }
        body = _deep_merge(body, self.extra)
        headers = {"Content-Type": "application/json", "x-api-key": self._key, "anthropic-version": self.VERSION}
        r = post_json(self.URL, headers, body, label=self.name, timeout=self.timeout, max_retries=self.max_retries)
        blocks = r.get("content") or []
        text = "".join(b.get("text", "") for b in blocks if isinstance(b, dict) and b.get("type") == "text")
        u = r.get("usage") or {}
        in_t = int(u.get("input_tokens") or 0) + int(u.get("cache_creation_input_tokens") or 0) \
            + int(u.get("cache_read_input_tokens") or 0)
        return text, in_t, int(u.get("output_tokens") or 0)


# ---------------------------------------------------------------- mock

_MOCK_TYPES = [  # (keywords in lowercase title, content_type)
    (("haul",), "haul"), (("try-on", "try on", "trying on"), "try-on"), (("unboxing",), "haul"),
    (("runway", "fashion show", " show", "défilé", "collection"), "runway"),
    (("review", "vs", "worth it", "honest"), "review"), (("interview", "in conversation", " on "), "interview"),
    (("documentary", "trailer", "inside the"), "documentary"),
    (("how to", "tutorial", "how i", "diy", "draft", "sew", "make"), "tutorial"),
    (("history", "evolution", "origins", "victorian", "1880s", "century"), "history"),
    (("vlog", "day in", "week in"), "vlog"), (("news", "release", "recap", "appointed", "announces"), "news"),
    (("podcast", "episode", "ep."), "podcast"), (("lookbook",), "lookbook"), (("campaign", "film", "| nike"), "campaign"),
]
# Raw spellings the mock may emit; label_videos.py canonicalises them (so the mock exercises that code too).
_MOCK_HOUSES = ["Christian Dior", "Dior", "Chanel", "CHANEL", "Louis Vuitton", "LV", "Margiela", "Hermès", "Hermes",
                "Prada", "Miu Miu", "Gucci", "YSL", "Saint Laurent", "Balenciaga", "Valentino", "Rick Owens",
                "Helmut Lang", "Cartier", "Rolex", "Omega", "Nike", "Jordan", "Zara", "Uniqlo", "Bottega Veneta",
                "Loewe", "Celine", "Céline", "Comme des Garçons", "CDG", "Levi's", "MR PORTER", "Mr Porter"]
_MOCK_GARMENTS = ["corset", "blazer", "trench", "denim", "jeans", "suit", "bodice", "trousers", "sneaker", "watch",
                  "lipstick", "dress", "jacket", "coat", "bag"]
_SEASON_RE = re.compile(r"(?i)\b((?:haute couture |couture )?(?:spring[- /]summer|fall[- /]winter|autumn[- /]winter|"
                        r"spring|fall|autumn|resort|cruise|pre-fall|ss|fw|aw)\s?'?(?:20)?\d{2}(?:/\d{2})?)\b")
_ERA_RE = re.compile(r"\b(1[5-9]\d0s|'?[2-9]0s|1[5-9]\d0's)\b")


class MockAdapter:
    """Offline stand-in. Deterministic per title. `bad_every=N` makes every Nth call return broken JSON
    (to exercise the repair path); a repair prompt always gets a valid answer."""

    provider = "mock"
    name = "mock"
    REPAIR_MARKER = "Your previous reply was not valid"

    def __init__(self, bad_every: int = 0, latency: float = 0.0):
        self.bad_every = bad_every
        self.latency = latency
        self._n = 0
        self._lock = threading.Lock()

    def complete(self, system: str, user: str, max_tokens: int) -> tuple[str, int, int]:
        with self._lock:
            self._n += 1
            n = self._n
        if self.latency:
            time.sleep(self.latency)
        m = re.search(r"^Title: (.*)$", user, re.M)
        title = m.group(1).strip() if m else ""
        in_tokens = math.ceil(len(system + user) / 4)
        if self.bad_every and n % self.bad_every == 0 and self.REPAIR_MARKER not in user:
            text = '{"content_type": "runway", "summary_en": "truncated'  # deliberately invalid
        else:
            text = json.dumps(self.label_for(title), ensure_ascii=False)
        return text, in_tokens, math.ceil(len(text) / 4)

    @staticmethod
    def label_for(title: str) -> dict:
        h = hashlib.sha256(title.encode("utf-8")).digest()
        low = f" {title.lower()} "
        ctype = "other"
        for kws, ct in _MOCK_TYPES:
            if any(k in low for k in kws):
                ctype = ct
                break
        commercial = ctype in ("haul", "try-on") or "code" in low or "sponsored" in low
        houses = []
        for raw in _MOCK_HOUSES:
            if re.search(r"(?<![A-Za-z])" + re.escape(raw.lower()) + r"(?![A-Za-z])", title.lower()):
                houses.append(raw)
        seasons = [s for s in _SEASON_RE.findall(title)]
        eras = _ERA_RE.findall(title)
        garments = [g for g in _MOCK_GARMENTS if g in low]
        words = re.findall(r"\w+", title)
        summary = "Mock summary of: " + " ".join(words[:40]) if words else "Mock summary."
        return {
            "content_type": ctype,
            "is_commercial": commercial,
            "fashion_relevance": 1 + h[0] % 3,
            "evergreen": 3 if ctype in ("history", "documentary", "tutorial") else h[1] % 4,
            "quality": 1 + h[2] % 3,
            "summary_en": summary,
            "summary_zh": ("模拟摘要：" + title)[:80],
            "topics": [ctype.replace("-", " "), "mock"],
            "houses": houses,
            "designers": [],
            "people": [],
            "seasons": seasons,
            "eras": eras,
            "garments": garments,
            "techniques": ["sewing"] if ctype == "tutorial" else [],
        }


def make_adapter(provider: str, **kw):
    if provider == "mock":
        return MockAdapter(**kw)
    if provider == "openai-compat":
        return OpenAICompatAdapter()
    if provider == "anthropic":
        return AnthropicAdapter()
    raise ValueError(f"unknown provider {provider!r}")
