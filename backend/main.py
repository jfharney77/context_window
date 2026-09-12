"""Context Visualizer backend.

Loads a LangGraph state.json (written by cv_export.py) and serves a
token-level breakdown of the context window.
"""

import asyncio
import difflib
import functools
import hashlib
import json
import logging
import os
import re
import tempfile
import time
import urllib.parse
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from fastapi import Depends, FastAPI, Header, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import PlainTextResponse, StreamingResponse
from pydantic import BaseModel, ValidationError

# --- Security configuration --------------------------------------------------
API_KEY: str = os.environ.get("API_KEY", "")
CORS_ORIGINS: list[str] = [
    o.strip()
    for o in os.environ.get(
        "CORS_ORIGINS",
        "http://localhost:5173,http://127.0.0.1:5173,http://localhost:5174,http://127.0.0.1:5174",
    ).split(",")
    if o.strip()
]
# GitHub token used (server-side only) to create Gists for the "Share via Gist"
# export. Read from the environment so the secret never reaches the browser.
# GIST_TOKEN takes precedence; GITHUB_TOKEN is accepted as a common fallback.
GIST_TOKEN: str = os.environ.get("GIST_TOKEN", "") or os.environ.get("GITHUB_TOKEN", "")
# Notion integration token (server-side only) for the "Export to Notion" feature.
# NOTION_TOKEN takes precedence; NOTION_API_KEY is accepted as a common fallback.
# NOTION_PARENT_PAGE_ID is the default parent page a new export page is created
# under (the integration must be shared with that page). A request may override it.
NOTION_TOKEN: str = os.environ.get("NOTION_TOKEN", "") or os.environ.get("NOTION_API_KEY", "")
NOTION_PARENT_PAGE_ID: str = os.environ.get("NOTION_PARENT_PAGE_ID", "")
NOTION_VERSION: str = os.environ.get("NOTION_VERSION", "2022-06-28")
# Linear / Jira "File as bug" integration. No tokens are needed: the feature
# builds *prefilled issue-creation deep links* the browser opens, so the user
# stays in their own authenticated session and reviews the ticket before
# submitting. Config is just the coordinates needed to aim the link:
#   Linear — LINEAR_WORKSPACE (url key, e.g. "acme") and LINEAR_TEAM (team key,
#     e.g. "ENG"). A full LINEAR_NEW_ISSUE_URL template overrides both.
#   Jira  — JIRA_SITE (e.g. "acme" -> acme.atlassian.net), JIRA_PROJECT_ID
#     (numeric) and JIRA_ISSUETYPE_ID (numeric; defaults to a Bug type). A full
#     JIRA_NEW_ISSUE_URL template overrides them.
LINEAR_WORKSPACE: str = os.environ.get("LINEAR_WORKSPACE", "")
LINEAR_TEAM: str = os.environ.get("LINEAR_TEAM", "")
LINEAR_NEW_ISSUE_URL: str = os.environ.get("LINEAR_NEW_ISSUE_URL", "")
JIRA_SITE: str = os.environ.get("JIRA_SITE", "")
JIRA_PROJECT_ID: str = os.environ.get("JIRA_PROJECT_ID", "")
JIRA_ISSUETYPE_ID: str = os.environ.get("JIRA_ISSUETYPE_ID", "10004")
JIRA_NEW_ISSUE_URL: str = os.environ.get("JIRA_NEW_ISSUE_URL", "")
RATE_LIMIT_DEFAULT: str = os.environ.get("RATE_LIMIT_DEFAULT", "60/minute")
RATE_LIMIT_HEAVY: str = os.environ.get("RATE_LIMIT_HEAVY", "10/minute")
MAX_CONTENT_SIZE: int = int(os.environ.get("MAX_CONTENT_SIZE", str(50 * 1024 * 1024)))
# State-file size pre-check: above this byte threshold a load is flagged as
# "large" so the UI can warn (with an estimated parse time) before committing to
# a parse that would otherwise freeze the page for seconds. Advisory only — the
# hard cap is MAX_CONTENT_SIZE; this just gives the user a heads-up. Default 10 MB.
STATE_SIZE_WARN_BYTES: int = int(os.environ.get("STATE_SIZE_WARN_BYTES", str(10 * 1024 * 1024)))
# Rough JSON-parse + tokenize throughput used to turn a byte count into an
# estimated parse time for the warning. Calibrated conservatively (tokenization
# dominates and varies with content); env-tunable so operators can match their
# hardware. Must stay > 0.
STATE_PARSE_BYTES_PER_SEC: float = max(
    1.0, float(os.environ.get("STATE_PARSE_BYTES_PER_SEC", str(8 * 1024 * 1024)))
)
# --- Local file reading (off by default) -------------------------------------
# Uploading a state.json from the browser is the primary and default path. Asking
# the *server* to read an absolute path off its own filesystem is a file-read
# primitive the moment this is reachable by anyone but the operator, so it is
# opt-in: set CV_ALLOW_LOCAL_PATHS=1 (and, ideally, CV_LOCAL_ROOT) to enable it.
def _env_flag(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


ALLOW_LOCAL_PATHS: bool = _env_flag("CV_ALLOW_LOCAL_PATHS", False)
# The single directory a local-path load may read from, when enabled. Defaults to
# this project's own directory so even a misconfigured opt-in can only reach the
# viewer's own sample states — not sibling projects, not $HOME. ALLOWED_PATHS is
# kept as a comma-separated legacy alias (it predates CV_LOCAL_ROOT).
_PROJECT_DIR: Path = Path(__file__).resolve().parent.parent  # context_window/
_ALLOWED_PATHS: list[Path] = [
    Path(p).expanduser().resolve()
    for p in (
        os.environ.get("CV_LOCAL_ROOT")
        or os.environ.get("ALLOWED_PATHS")
        or str(_PROJECT_DIR)
    ).split(",")
    if p.strip()
]

audit_log = logging.getLogger("context_window.audit")
# Warnings about the integrity of a loaded state file (e.g. missing per-message
# token counts that forced local estimation). Kept separate from the audit log
# so operators can route/filter these "the numbers may be off" alerts on their own.
load_log = logging.getLogger("context_window.load")

# Neither uvicorn nor pytest configures the root logger, so without a handler of
# our own these INFO lines (the startup file-access scope in particular) would go
# nowhere — an operator would have no way to see what the loader may read. Attach
# one stream handler once, and only if nothing upstream has already configured
# logging, so a deployment that sets up its own handlers isn't double-logged.
for _lg in (audit_log, load_log):
    if not _lg.handlers and not logging.getLogger().handlers:
        _h = logging.StreamHandler()
        _h.setFormatter(logging.Formatter("%(levelname)s:     %(name)s %(message)s"))
        _lg.addHandler(_h)
    _lg.setLevel(logging.INFO)

try:
    import tiktoken
    _enc = tiktoken.get_encoding("cl100k_base")
except Exception:  # tiktoken missing or no network for BPE download
    _enc = None


# When no real tokenizer is available (tiktoken absent, offline) the last-resort
# estimate is a whitespace word split scaled by this multiplier. 1.3 words->tokens
# is a decent average for English prose, but CJK / code-heavy / non-English
# transcripts tokenize very differently (often >1.3), so it's user-tunable via
# /api/settings/fallback_multiplier and the settings panel. Clamped to a sane band.
DEFAULT_FALLBACK_MULTIPLIER = 1.3
FALLBACK_MULTIPLIER_MIN = 1.0
FALLBACK_MULTIPLIER_MAX = 4.0
_fallback_multiplier = DEFAULT_FALLBACK_MULTIPLIER


def _chunk_word(word: str, n: int) -> list[str]:
    """Split ``word`` into ``n`` (>=1) near-equal contiguous substrings.

    Used so the whitespace fallback can emit ~``multiplier`` pieces per word and
    keep the per-token chip view showing real substrings (not opaque padding)
    while ``len(encode(text))`` still lands on the calibrated token estimate.
    """
    if n <= 1 or len(word) <= 1:
        return [word]
    n = min(n, len(word))
    size = len(word) / n
    chunks = [word[round(k * size):round((k + 1) * size)] for k in range(n)]
    return [c for c in chunks if c]


def _whitespace_split(text: str, multiplier: float) -> list[str]:
    """Whitespace tokenizer stand-in scaled by ``multiplier`` words->tokens.

    Returns a list whose length is ~``round(len(words) * multiplier)`` so every
    counting path (which uses ``len(tok.encode(text))``) stays calibrated without
    special-casing the fallback. A multiplier <= 1.0 just yields the raw words.
    """
    words = text.split()
    if not words or multiplier <= 1.0:
        return words
    pieces: list[str] = []
    target = 0.0
    for w in words:
        target += multiplier
        want = max(1, round(target) - len(pieces))
        pieces.extend(_chunk_word(w, want))
    return pieces


@dataclass
class Tokenizer:
    """A resolved tokenizer for one model.

    ``encode`` returns the token ids for a string; ``piece`` returns the text of
    a single token id (for the per-token chip view). ``approximate`` is True when
    we're standing in with a near-enough tokenizer because the model has no public
    local one (Claude, Gemini) — the UI surfaces this so the counts aren't trusted
    blindly.
    """
    name: str
    encode: Callable[[str], list]
    piece: Callable[[int], str]
    approximate: bool


def _tiktoken_tokenizer(encoding: str, label: str, approximate: bool) -> "Tokenizer":
    enc = tiktoken.get_encoding(encoding)
    return Tokenizer(
        name=label,
        encode=enc.encode,
        piece=lambda i: enc.decode([i]),
        approximate=approximate,
    )


def _hf_tokenizer(repo: str, label: str) -> "Tokenizer":
    """Load a Hugging Face tokenizer (downloaded + cached on first use)."""
    from transformers import AutoTokenizer
    tok = AutoTokenizer.from_pretrained(repo)
    return Tokenizer(
        name=label,
        encode=lambda text: tok.encode(text, add_special_tokens=False),
        piece=lambda i: tok.decode([i]),
        approximate=False,
    )


# model-name substring -> how to build its tokenizer. First match wins.
# HF entries pick a tokenizer that's shared across a family's sizes.
_HF_FAMILIES = [
    ("qwen", "Qwen/Qwen2.5-0.5B", "Qwen2 BPE (exact)"),
    ("llama", "NousResearch/Meta-Llama-3.1-8B", "Llama 3 BPE (exact)"),
    ("mistral", "mistralai/Mistral-7B-v0.1", "Mistral SentencePiece (exact)"),
    ("mixtral", "mistralai/Mistral-7B-v0.1", "Mistral SentencePiece (exact)"),
]
# OpenAI families use a public local tiktoken encoding — exact, no download.
_TIKTOKEN_FAMILIES = [
    (("gpt-4o", "gpt-4.1", "o1", "o3", "o4-", "gpt-5"), "o200k_base", "o200k_base (exact)"),
    (("gpt-4", "gpt-3.5", "gpt-35"), "cl100k_base", "cl100k_base (exact)"),
]


# model-name substring -> published context-window size (tokens). First match
# wins, so list more specific names before their family prefixes. Used by the
# multi-model comparison view to size each model's window when the loaded
# state.json doesn't carry one for that model.
_MODEL_CONTEXT_WINDOWS = [
    ("gpt-4o", 128_000),
    ("gpt-4.1", 1_047_576),
    ("gpt-4-turbo", 128_000),
    ("gpt-4-32k", 32_768),
    ("gpt-4", 8_192),
    ("gpt-3.5", 16_385),
    ("gpt-35", 16_385),
    ("gpt-5", 400_000),
    ("o1", 200_000),
    ("o3", 200_000),
    ("o4-", 200_000),
    ("claude", 200_000),
    ("gemini-1.5-pro", 2_000_000),
    ("gemini-2", 1_000_000),
    ("gemini-1.5", 1_000_000),
    ("gemini", 1_000_000),
    ("llama-3", 128_000),
    ("llama", 128_000),
    ("qwen", 32_768),
    ("mixtral", 32_768),
    ("mistral", 32_768),
]

# Sensible default lineup for the multi-model comparison when the caller doesn't
# name any models: one representative per tokenizer family + window size.
_DEFAULT_COMPARE_MODELS = [
    "gpt-4o",
    "gpt-4",
    "claude-opus-4-8",
    "gemini-1.5-pro",
    "llama-3.1-8b",
    "qwen2.5",
    "mistral-7b",
]


def default_context_window(model: str) -> int:
    """Best-guess published context-window size for a model name.

    Falls back to 128k (the same default the loader uses) for unknown models so
    the comparison still renders a sensible bar.
    """
    m = (model or "").lower()
    for key, window in _MODEL_CONTEXT_WINDOWS:
        if key in m:
            return window
    return 128_000


def _fallback_tokenizer(model: str) -> "Tokenizer":
    """cl100k stand-in for models without a public local tokenizer."""
    if _enc is None:
        # Read the multiplier at call time (module global, not captured) so a
        # settings change takes effect without rebuilding the tokenizer; the
        # name snapshots the value at build time for display.
        return Tokenizer(
            name=f"whitespace ×{_fallback_multiplier:g} (tiktoken unavailable)",
            encode=lambda t: _whitespace_split(t, _fallback_multiplier),
            piece=lambda w: w,
            approximate=True,
        )
    # Claude/Gemini have no public local tokenizer — count_tokens APIs are the
    # only exact source. cl100k is a rough stand-in (it undercounts Claude).
    why = "Claude" if "claude" in model else "Gemini" if "gemini" in model else "this model"
    return _tiktoken_tokenizer(
        "cl100k_base",
        f"cl100k_base (approximate — {why} has no public local tokenizer)",
        approximate=True,
    )


@functools.lru_cache(maxsize=16)
def resolve_tokenizer(model: str) -> "Tokenizer":
    """Pick the best locally-available tokenizer for a model name.

    Open-weight (Qwen/Llama/Mistral) and OpenAI families get exact local
    tokenizers; everything else falls back to a labelled cl100k approximation.
    Any load failure (offline, gated repo) degrades gracefully to the fallback.
    """
    m = (model or "").lower()
    for prefixes, encoding, label in _TIKTOKEN_FAMILIES:
        if any(p in m for p in prefixes):
            try:
                return _tiktoken_tokenizer(encoding, label, approximate=False)
            except Exception:
                return _fallback_tokenizer(m)
    for key, repo, label in _HF_FAMILIES:
        if key in m:
            try:
                return _hf_tokenizer(repo, label)
            except Exception:
                # transformers missing, offline, or gated repo -> approximate.
                return _fallback_tokenizer(m)
    return _fallback_tokenizer(m)


app = FastAPI(title="Context Visualizer")


@app.on_event("startup")
def _log_allowed_paths() -> None:
    """Log the effective file-read scope so an operator can see exactly which
    directories the loader may read (whether broadened via ALLOWED_PATHS or left
    at the project-directory default)."""
    if not ALLOW_LOCAL_PATHS:
        audit_log.info(
            "Server-side file loading is DISABLED (CV_ALLOW_LOCAL_PATHS unset); "
            "state files can only arrive by upload."
        )
        return
    scope = ", ".join(str(p) for p in _ALLOWED_PATHS) or "(none)"
    audit_log.info(
        "Server-side file loading is ENABLED; confined to CV_LOCAL_ROOT: %s", scope
    )

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_methods=["*"],
    allow_headers=["*"],
    allow_credentials=True,
)


# --- Rate limiting (best-effort; degrades gracefully if slowapi is absent) ----
try:
    from slowapi import Limiter, _rate_limit_exceeded_handler
    from slowapi.util import get_remote_address
    from slowapi.errors import RateLimitExceeded

    limiter = Limiter(key_func=get_remote_address)
    app.state.limiter = limiter
    app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)
    _has_limiter = True
except ImportError:
    _has_limiter = False

    class _NoOpLimiter:
        """Stub so ``@limiter.limit(...)`` decorators compile when slowapi is absent."""
        def limit(self, *a, **kw):
            def _decorator(fn):
                return fn
            return _decorator

        def shared_limit(self, *a, **kw):
            return self.limit(*a, **kw)

    limiter = _NoOpLimiter()  # type: ignore[assignment]


# --- API key authentication ---------------------------------------------------
def _verify_api_key(
    authorization: str | None = Header(None, alias="Authorization"),
) -> None:
    """Reject the request when ``API_KEY`` is configured and not matched.

    Expects ``Authorization: Bearer <key>``. When ``API_KEY`` is empty
    (local dev mode), all requests are allowed through.
    """
    if not API_KEY:
        return
    if not authorization:
        raise HTTPException(401, "Missing Authorization header")
    parts = authorization.split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer" or parts[1] != API_KEY:
        raise HTTPException(403, "Invalid API key")


# --- Path traversal protection ------------------------------------------------
def _validate_path(raw: str) -> Path:
    """Resolve a user-supplied path and confine it to the configured local root.

    Two gates, in order:

    1. Local-path loading must be enabled (``CV_ALLOW_LOCAL_PATHS=1``). When it
       isn't — the default — no path reaches the filesystem at all and the caller
       is told to upload the file instead.
    2. The path, fully resolved, must live inside one of ``_ALLOWED_PATHS``.
       Resolution is symlink-following (``Path.resolve``) and both sides are
       resolved, so ``..`` traversal, an absolute path elsewhere, and a symlink
       *inside* the root whose target is outside it are all rejected — what
       matters is where the bytes actually come from, not what the path spells.

    Raises HTTPException 403 in either case.
    """
    if not ALLOW_LOCAL_PATHS:
        raise HTTPException(
            403,
            "Server-side file loading is disabled. Upload the state.json from the "
            "page instead, or start the backend with CV_ALLOW_LOCAL_PATHS=1 and "
            "CV_LOCAL_ROOT set to the directory holding your exports.",
        )
    if not isinstance(raw, str) or not raw.strip():
        raise HTTPException(403, "No path given")
    if "\x00" in raw:
        raise HTTPException(403, "Path contains a null byte")
    # strict=False so a not-yet-existing file still resolves (the caller reports
    # the 404); every existing component, including symlinks, is followed.
    target = Path(raw).expanduser().resolve(strict=False)
    for allowed in _ALLOWED_PATHS:
        root = allowed.resolve(strict=False)
        if target == root or root in target.parents:
            return target
    raise HTTPException(403, "Path not within allowed directories")


def _size_precheck(size_bytes: int, *, filename: str | None = None) -> dict:
    """Describe a would-be load by size, flagging large files with a parse-time hint.

    Returns the byte/MB size, whether it crosses ``STATE_SIZE_WARN_BYTES``, an
    estimated parse time (``STATE_PARSE_BYTES_PER_SEC`` calibration), whether it
    exceeds the hard ``MAX_CONTENT_SIZE`` cap, and a human-readable ``warning``
    string (``None`` when the file is comfortably small). The frontend uses this
    to warn before parsing so a multi-megabyte transcript can't silently freeze
    the UI; the same shape is computed locally from ``File.size`` for uploads.
    """
    size_bytes = max(0, int(size_bytes))
    exceeds = size_bytes > STATE_SIZE_WARN_BYTES
    too_large = size_bytes > MAX_CONTENT_SIZE
    est_seconds = round(size_bytes / STATE_PARSE_BYTES_PER_SEC, 1)
    size_mb = round(size_bytes / (1024 * 1024), 2)
    warning: str | None = None
    if too_large:
        warning = (
            f"{size_mb} MB exceeds the {MAX_CONTENT_SIZE // (1024 * 1024)} MB limit "
            f"and cannot be loaded."
        )
    elif exceeds:
        warning = (
            f"{size_mb} MB is a large transcript and may take about "
            f"{est_seconds:g}s to parse — the page may be unresponsive while it loads."
        )
    return {
        "filename": filename,
        "size_bytes": size_bytes,
        "size_mb": size_mb,
        "threshold_bytes": STATE_SIZE_WARN_BYTES,
        "threshold_mb": round(STATE_SIZE_WARN_BYTES / (1024 * 1024), 2),
        "max_bytes": MAX_CONTENT_SIZE,
        "exceeds_threshold": exceeds,
        "exceeds_max": too_large,
        "estimated_parse_seconds": est_seconds,
        "warning": warning,
    }


# Module-level default tokenizer, used only as the fallback default argument of
# `tokenize`/`count_tokens` when no session-resolved tokenizer is passed. Real
# loads always carry their own tokenizer on the owning Session (below).
_tok: "Tokenizer" = _fallback_tokenizer("")


# --- Multi-session state ------------------------------------------------------
# Each client (browser tab or user) owns an isolated Session keyed by an opaque
# id, so two tabs loading different state.json files no longer clobber a shared
# singleton. The id arrives as the ``X-Session-Id`` header (regular requests) or
# a ``session`` query param (EventSource/WebSocket, which can't set headers); a
# header-less caller falls back to the literal "default" session, preserving the
# pre-session single-client behaviour exactly.
DEFAULT_SESSION_ID = "default"
# Cap and idle-TTL bound memory: a server left running shouldn't accumulate a
# session per tab forever. The default session is never evicted.
_SESSION_MAX = int(os.environ.get("SESSION_MAX", "64"))
_SESSION_TTL = float(os.environ.get("SESSION_TTL_SECONDS", str(2 * 3600)))


@dataclass
class Session:
    """One client's loaded state, isolated from every other session.

    Holds exactly the trio the drill-down endpoints used to read from module
    globals — the parsed ``state``, the tokenized ``messages`` (with per-message
    ``text`` for drill-down), and the ``tok`` resolved for the state's model.
    """
    id: str
    state: dict = field(default_factory=dict)
    messages: list = field(default_factory=list)
    tok: "Tokenizer" = field(default_factory=lambda: _fallback_tokenizer(""))
    created_at: float = field(default_factory=time.time)
    last_active: float = field(default_factory=time.time)
    # Per-session partial-retokenization snapshots, keyed by tokenizer name ->
    # list of (text, ids) indexed by message position. Owned by the session (not a
    # process-global) so two sessions on the same model never diff one's reload
    # against the other's last build — see `_build_summary`.
    prev_tokens: dict = field(default_factory=dict)


_SESSIONS: dict[str, Session] = {DEFAULT_SESSION_ID: Session(id=DEFAULT_SESSION_ID)}


def _evict_idle_sessions(now: float) -> None:
    """Drop sessions idle past the TTL, then enforce the count cap (LRU).

    The default session is exempt from both so the header-less single-client
    path is always available.
    """
    for sid, sess in list(_SESSIONS.items()):
        if sid != DEFAULT_SESSION_ID and now - sess.last_active > _SESSION_TTL:
            del _SESSIONS[sid]
            _watch_sessions.pop(sid, None)
    if len(_SESSIONS) > _SESSION_MAX:
        evictable = sorted(
            (s for s in _SESSIONS.values() if s.id != DEFAULT_SESSION_ID),
            key=lambda s: s.last_active,
        )
        for s in evictable[: len(_SESSIONS) - _SESSION_MAX]:
            _SESSIONS.pop(s.id, None)
            _watch_sessions.pop(s.id, None)


def _resolve_session(sid: str | None, create: bool = True) -> Session:
    """Look up (or lazily create) the Session for ``sid`` and mark it active.

    An unknown id is created on demand when ``create`` is set, so a freshly
    minted client UUID just works on its first request without a separate
    registration round-trip.
    """
    sid = (sid or "").strip() or DEFAULT_SESSION_ID
    now = time.time()
    sess = _SESSIONS.get(sid)
    if sess is None:
        if not create:
            raise HTTPException(404, f"Unknown session: {sid}")
        _evict_idle_sessions(now)
        sess = Session(id=sid)
        _SESSIONS[sid] = sess
    sess.last_active = now
    return sess


def get_session(
    x_session_id: str | None = Header(None, alias="X-Session-Id"),
    session: str | None = None,
) -> Session:
    """FastAPI dependency: resolve the caller's Session from header or query.

    Header (``X-Session-Id``) wins; the ``session`` query param is the fallback
    EventSource/WebSocket clients use since they can't set custom headers.
    """
    return _resolve_session(x_session_id or session)

# Incremental diff loading: cache of {message_content_hash -> tokenized_entry}
# so unchanged messages are never re-tokenized on reload.
_MSG_CACHE: dict[str, dict] = {}
_MSG_CACHE_MAX = 4096

# Per-position snapshot of the last text + token ids seen for each message,
# keyed by tokenizer name -> list indexed by message position. When a reload (or
# a live file-watch poll) finds message i changed, `partial_retokenize` reuses
# this to re-encode only the edited span instead of the whole message. Keyed by
# tokenizer so a model switch never splices across incompatible vocabularies; a
# stale/mismatched entry only costs a guarded fall-back to a full re-encode.
#
# These snapshots are NOT a process global — each `Session` owns its own
# (`Session.prev_tokens`) and each file-watch session keeps one in its
# `_watch_sessions[id]` dict, so two clients on the same model can't contaminate
# each other's partial-retok diff (which would defeat the optimization and
# mis-report the partial_retokenized_messages stats). `_build_summary` takes the
# store to use as an argument.


def _msg_hash(msg: dict, tok_name: str) -> str:
    """Stable cache key for a single message + tokenizer pair."""
    raw = json.dumps(msg, sort_keys=True, ensure_ascii=False)
    return f"{tok_name}:{hashlib.md5(raw.encode(), usedforsecurity=False).hexdigest()}"

# Per-session bookkeeping for the live file-watch stream. Keyed by the opaque
# session id each browser tab generates, so multiple tabs can watch the same (or
# different) state.json without stepping on each other's sequence counters. This
# is deliberately separate from the `_state`/`_messages` singleton above — the
# watcher never mutates the loaded-state used by the drill-down endpoints.
_watch_sessions: dict[str, dict] = {}

# LRU-style cache for token counts. Keyed by "{tokenizer_name}:{md5(text)}".
# Avoids re-encoding unchanged messages on repeated loads or minor file edits.
_TOKEN_COUNT_CACHE: dict[str, int] = {}
_TOKEN_CACHE_MAX = 2048

# Sibling project directories that may contain loadable state.json files.
# Paths are relative to the fable5 project root, two levels above this file.
_PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent
_SIBLING_SCAN: list[tuple[Path, str]] = [
    (_PROJECT_ROOT / "stock-agents", "state_*.json"),
    (_PROJECT_ROOT / "sim_digrading", "state.json"),
    (_PROJECT_ROOT / "sim_digrading" / "runs", "*.json"),
]


# --- state.json schema contract ----------------------------------------------
# The entire input to this app is a file format produced elsewhere (the
# /langgraph-cv skill) and consumed by more than one project, so the contract is
# versioned and checked in under backend/schema/. A producer and a consumer can
# then move independently: a file declaring a version this viewer doesn't support
# gets a specific, actionable message instead of a blank render.
SCHEMA_DIR = Path(__file__).resolve().parent / "schema"
FIXTURE_DIR = Path(__file__).resolve().parent / "fixtures"
# Versions this viewer can read, inclusive. Bump MAX when a new shape is
# supported, MIN when support for an old one is dropped.
MIN_SCHEMA_VERSION = 1
MAX_SCHEMA_VERSION = 1
# Written into new exports by cv_export.export_state.
CURRENT_SCHEMA_VERSION = 1
# A file with no ``schema_version`` predates versioning; it is read as v1 rather
# than rejected, so every export written before this change keeps loading.
ASSUMED_SCHEMA_VERSION = 1

try:
    import jsonschema as _jsonschema
except ImportError:  # optional — structural checks fall back to validate_messages
    _jsonschema = None


@functools.lru_cache(maxsize=8)
def load_schema(version: int) -> dict | None:
    """Return the checked-in JSON Schema for ``version``, or None if absent."""
    path = SCHEMA_DIR / f"state-v{version}.json"
    try:
        return json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return None


def state_schema_version(raw: dict) -> int:
    """The declared ``schema_version``, or ASSUMED_SCHEMA_VERSION when absent.

    A non-integer value is a broken export, not a legacy one, so it is rejected
    rather than silently assumed.
    """
    declared = raw.get("schema_version")
    if declared is None:
        return ASSUMED_SCHEMA_VERSION
    if isinstance(declared, bool) or not isinstance(declared, (int, float)):
        raise HTTPException(
            400,
            f"state.json has a non-numeric 'schema_version' ({declared!r}); "
            f"this viewer reads versions {MIN_SCHEMA_VERSION}-{MAX_SCHEMA_VERSION}.",
        )
    if isinstance(declared, float) and not declared.is_integer():
        raise HTTPException(
            400,
            f"state.json 'schema_version' must be a whole number, got {declared}.",
        )
    return int(declared)


def check_schema_version(raw: dict) -> int:
    """Verify the file's contract version, raising an actionable 400 on mismatch.

    Names both sides of the mismatch and which one to upgrade, so a user who
    updated one half of the pair (the skill or the viewer) is told exactly that
    rather than being shown an empty window.
    """
    version = state_schema_version(raw)
    if version < MIN_SCHEMA_VERSION:
        raise HTTPException(
            400,
            f"This state.json was exported by langgraph-cv schema v{version}, "
            f"but this viewer expects v{MIN_SCHEMA_VERSION}"
            + (f"-v{MAX_SCHEMA_VERSION}" if MAX_SCHEMA_VERSION != MIN_SCHEMA_VERSION else "")
            + " — upgrade the skill (~/.claude/skills/langgraph-cv/) and re-export.",
        )
    if version > MAX_SCHEMA_VERSION:
        raise HTTPException(
            400,
            f"This state.json was exported by langgraph-cv schema v{version}, "
            f"but this viewer only reads up to v{MAX_SCHEMA_VERSION} — upgrade the "
            "Context Visualizer (git pull in context_window/), or re-export with "
            f"a langgraph-cv that writes v{MAX_SCHEMA_VERSION}.",
        )
    return version


def validate_against_schema(raw: dict, version: int) -> None:
    """Structurally validate ``raw`` against the checked-in schema for ``version``.

    A no-op when ``jsonschema`` isn't installed or the schema file is missing —
    ``validate_messages`` still catches the shapes that would crash the parse, so
    the dependency stays optional.
    """
    if _jsonschema is None:
        return
    schema = load_schema(version)
    if schema is None:
        return
    try:
        _jsonschema.validate(raw, schema)
    except _jsonschema.ValidationError as e:  # type: ignore[attr-defined]
        where = ".".join(str(p) for p in e.absolute_path) or "<root>"
        raise HTTPException(
            400,
            f"state.json does not match schema v{version} at {where}: {e.message}",
        )


def validate_state_contract(raw) -> int:
    """Full front-door check for a parsed state file: type, version, structure.

    Returns the effective schema version. Shared by both loader paths so the
    blocking and streaming loaders enforce exactly the same contract.
    """
    if not isinstance(raw, dict):
        raise HTTPException(400, f"state.json must be a JSON object, got {type(raw).__name__}")
    version = check_schema_version(raw)
    if "messages" not in raw:
        raise HTTPException(400, "state.json has no 'messages' key")
    validate_messages(raw["messages"])
    validate_against_schema(raw, version)
    return version


class LoadRequest(BaseModel):
    path: str


class MessageModel(BaseModel):
    """Schema for a single state.json message.

    Only the fields the backend actually reads are typed; anything else the
    exporter wrote through (``id``, ``name``, metadata, ...) is preserved via
    ``extra='allow'`` so validation never rejects an otherwise-fine message.
    The point is to reject the shapes that crash the parse: a non-string
    ``content``, a ``tool_calls`` that isn't a list of objects, etc. Pydantic's
    lax mode still won't coerce e.g. an int into ``content``, which is what we
    want here.
    """
    model_config = {"extra": "allow"}
    role: str | None = None
    content: str | None = None
    tool_calls: list[dict] | None = None
    tool_name: str | None = None


def validate_messages(messages) -> None:
    """Raise HTTPException(400) with a per-message detail on the first bad entry.

    Runs before any global state is mutated so a malformed file leaves the
    previously-loaded state untouched.
    """
    if not isinstance(messages, list):
        raise HTTPException(400, f"'messages' must be a list, got {type(messages).__name__}")
    for i, msg in enumerate(messages):
        if not isinstance(msg, dict):
            raise HTTPException(400, f"message[{i}] must be an object, got {type(msg).__name__}")
        try:
            MessageModel.model_validate(msg)
        except ValidationError as e:
            detail = "; ".join(
                f"{'.'.join(str(p) for p in err['loc']) or '<root>'}: {err['msg']}"
                for err in e.errors()
            )
            raise HTTPException(400, f"message[{i}] is invalid: {detail}")


class CompactRequest(BaseModel):
    keep_last_n: int = 4
    threshold_pct: int = 80
    summary_ratio: float = 0.2


def tokenize(text: str, tok: "Tokenizer | None" = None) -> list[dict]:
    """Return [{id, text}] for each token using the model-resolved tokenizer.

    ``tok`` defaults to the tokenizer resolved for the currently-loaded state
    (``_tok``) so per-token chips match the counts shown for that model — not a
    hardcoded cl100k encoding.
    """
    tok = tok or _tok
    ids = tok.encode(text)
    return [{"id": i if isinstance(i, int) else -1,
             "text": tok.piece(i) if isinstance(i, int) else i} for i in ids]


def count_tokens(text: str, tok: "Tokenizer | None" = None) -> int:
    """Count tokens with the model-resolved tokenizer, cached by content hash.

    The cache is keyed by (tokenizer_name, md5_of_text) so the same text is
    never re-encoded twice across loads that use the same model, while a model
    change naturally uses a different key. The cache is capped at _TOKEN_CACHE_MAX
    entries; when full the oldest quarter is evicted (simple FIFO).
    """
    t = tok or _tok
    h = hashlib.md5(text.encode(), usedforsecurity=False).hexdigest()
    key = f"{t.name}:{h}"
    cached = _TOKEN_COUNT_CACHE.get(key)
    if cached is not None:
        return cached
    n = len(t.encode(text))
    if len(_TOKEN_COUNT_CACHE) >= _TOKEN_CACHE_MAX:
        # Evict the oldest quarter of entries when the cache is full.
        evict = list(_TOKEN_COUNT_CACHE)[: _TOKEN_CACHE_MAX // 4]
        for k in evict:
            del _TOKEN_COUNT_CACHE[k]
    _TOKEN_COUNT_CACHE[key] = n
    return n


# How many extra tokens of slack to peel back from each side of an edit before
# re-encoding. BPE/SentencePiece merges are context-sensitive: the tokens right
# at the boundary of an edit can change even though their characters didn't, so
# we never trust the few tokens immediately adjacent to the changed span — we
# re-encode them too. A small margin covers every merge window seen in practice;
# the reconstruction guard below catches the rare case it doesn't.
_RETOK_MARGIN = 4


def _piece_offsets(ids: "list[int]", tok: "Tokenizer") -> "list[int] | None":
    """Character offset of each token boundary, or None if pieces don't line up.

    ``offsets[k]`` is the character index where token ``k`` begins; the final
    entry is the total decoded length. Returns None when the tokenizer's pieces
    don't reconstruct exactly (special-token normalisation, byte-fallback that
    re-spaces, ...), which is the signal that char-level splicing is unsafe and
    the caller should fall back to a full re-encode.
    """
    offsets = [0]
    for i in ids:
        if not isinstance(i, int):
            return None
        offsets.append(offsets[-1] + len(tok.piece(i)))
    return offsets


def partial_retokenize(
    old_text: str, old_ids: "list[int]", new_text: str,
    tok: "Tokenizer | None" = None, margin: int = _RETOK_MARGIN,
) -> "tuple[list[int], dict]":
    """Re-encode only the changed span of an edited message, reusing the rest.

    Given the previous text and its token ids, find the longest unchanged
    character prefix and suffix, snap those to safe token boundaries (peeling
    back ``margin`` tokens on each side so context-sensitive boundary merges are
    re-evaluated), and re-encode only the changed middle. Unchanged head/tail
    tokens are reused verbatim.

    Returns ``(new_ids, stats)``. ``stats`` reports ``reused`` (tokens kept from
    the old encoding), ``retokenized`` (tokens produced for the changed span),
    ``total`` and ``fell_back`` (True when we had to re-encode the whole thing).
    The result is always verified against a fresh decode of the spliced ids; any
    mismatch triggers a transparent full re-encode, so the output is identical to
    ``tok.encode(new_text)`` — only faster when the edit is local.
    """
    tok = tok or _tok

    def _full() -> "tuple[list[int], dict]":
        ids = list(tok.encode(new_text))
        return ids, {"reused": 0, "retokenized": len(ids),
                     "total": len(ids), "fell_back": True}

    if not old_text or not old_ids:
        return _full()
    offsets = _piece_offsets(old_ids, tok)
    # Pieces must reconstruct the old text for char offsets to be meaningful.
    if offsets is None or offsets[-1] != len(old_text):
        return _full()

    # Longest common character prefix and suffix between old and new text.
    n_old, n_new = len(old_text), len(new_text)
    max_pre = min(n_old, n_new)
    p = 0
    while p < max_pre and old_text[p] == new_text[p]:
        p += 1
    s = 0
    max_suf = max_pre - p  # never let prefix and suffix overlap
    while s < max_suf and old_text[n_old - 1 - s] == new_text[n_new - 1 - s]:
        s += 1
    # Nothing actually changed — caller shouldn't have called us, but be cheap.
    if p == n_old and n_old == n_new:
        return list(old_ids), {"reused": len(old_ids), "retokenized": 0,
                               "total": len(old_ids), "fell_back": False}

    # Largest token boundary k with offsets[k] <= p, then peel back the margin.
    k = 0
    while k < len(old_ids) and offsets[k + 1] <= p:
        k += 1
    k = max(0, k - margin)
    # Smallest token boundary j with offsets[j] >= n_old - s, then peel forward.
    suf_char = n_old - s
    j = len(old_ids)
    while j > 0 and offsets[j - 1] >= suf_char:
        j -= 1
    j = min(len(old_ids), j + margin)

    if k >= j:  # edit spans (almost) the whole message; nothing worth reusing.
        return _full()

    pre_chars = offsets[k]
    tail_len = n_old - offsets[j]          # chars of old text kept as suffix
    mid_end = n_new - tail_len             # changed span ends here in new text
    if mid_end < pre_chars:                # texts too short to splice cleanly
        return _full()

    middle = new_text[pre_chars:mid_end]
    new_ids = list(old_ids[:k]) + list(tok.encode(middle)) + list(old_ids[j:])

    # Correctness guard: the spliced ids must decode back to exactly new_text.
    check = _piece_offsets(new_ids, tok)
    if check is None or check[-1] != n_new or \
            "".join(tok.piece(i) for i in new_ids) != new_text:
        return _full()

    reused = k + (len(old_ids) - j)
    return new_ids, {"reused": reused, "retokenized": len(new_ids) - reused,
                     "total": len(new_ids), "fell_back": False}


def categorize(msg: dict) -> str:
    role = msg.get("role", "")
    if role == "system":
        return "system"
    if role == "human":
        return "human"
    if role == "tool":
        return "tool_result"
    if role == "ai":
        return "tool_call" if msg.get("tool_calls") else "ai"
    return "other"


def message_text(msg: dict) -> str:
    """The text that actually occupies context: content + serialized tool calls."""
    parts = [msg.get("content", "") or ""]
    for tc in msg.get("tool_calls", []) or []:
        parts.append(f"{tc.get('name', '')}({json.dumps(tc.get('args', {}))})")
    return "\n".join(p for p in parts if p)


def authoritative_tokens(msg: dict) -> int | None:
    """Return the file's own per-message token count, or None to estimate.

    A state file may carry the exporter's authoritative count for a message —
    e.g. the provider's reported usage — which is exact for the real model even
    when we only have an approximate local tokenizer. We trust that count over
    our own when it's present. Conventional field names are checked in priority
    order; anything that isn't a non-negative whole number is ignored so a
    malformed field silently falls back to estimation rather than skewing totals.
    """
    candidates = [msg.get("token_count"), msg.get("tokens")]
    for usage_key in ("usage_metadata", "usage"):
        u = msg.get(usage_key)
        if isinstance(u, dict):
            candidates.append(u.get("total_tokens"))
    for c in candidates:
        if isinstance(c, bool):  # bool is an int subclass — never a token count
            continue
        if isinstance(c, int) and c >= 0:
            return c
        if isinstance(c, float) and c.is_integer() and c >= 0:
            return int(c)
    return None


def state_window(raw: dict) -> int:
    """The context window this state should be drawn against.

    Read from the export first — the exporter knows the real window the run had,
    including a deployment that shortened it — and only fall back to the
    per-model table (and then 128k) when the file doesn't say. A zero or
    otherwise unusable value is treated as "didn't say" rather than dividing the
    whole bar by zero.
    """
    declared = raw.get("context_window_tokens")
    if isinstance(declared, bool):
        declared = None
    if isinstance(declared, (int, float)) and declared > 0:
        return int(declared)
    return default_context_window(raw.get("model", "") or "")


def state_counts_exact(raw: dict, estimated_count: int) -> bool:
    """Whether every token count in this state is measured rather than estimated.

    True requires both halves: no message fell back to local estimation *and* the
    exporter didn't tell us its own counts were approximate (``counts_exact:
    false``, which it sets when it had no real tokenizer for the model).
    """
    if estimated_count > 0:
        return False
    return raw.get("counts_exact") is not False


def state_snapshots(raw: dict) -> list[dict]:
    """The export's ordered snapshots, or [] when it carries only a final state.

    A snapshot is ``{label?, timestamp?, event?, messages}`` — the message list as
    it stood at that point — so an event that *removes* messages (compaction) is
    visible as a step rather than inferred from the survivors.
    """
    snaps = raw.get("snapshots")
    if not isinstance(snaps, list):
        return []
    return [s for s in snaps if isinstance(s, dict) and isinstance(s.get("messages"), list)]


def _build_summary(raw, snapshots: "dict | None" = None) -> tuple[dict, list[dict], "Tokenizer"]:
    """Validate + tokenize a parsed state.json without touching global state.

    Returns ``(summary, full_messages, tok)`` where ``summary`` is the JSON the
    API returns, ``full_messages`` carries the per-message ``text`` for
    drill-down, and ``tok`` is the tokenizer resolved for this state's model.
    Kept pure so the file-watch stream (`/api/watch/stream`) can recompute stats
    on every poll without clobbering the singleton state used by `/api/load`.

    ``snapshots`` is the caller-owned partial-retokenization store (a session's
    ``prev_tokens`` or a watch session's): a ``{tokenizer_name -> [(text, ids)]}``
    dict that this call reads the previous build from and updates in place for the
    next one. Passing ``None`` (one-shot callers like compare/diff) uses a
    throwaway store, so the build always full-encodes and never leaks across
    callers.
    """
    # Validate the contract (version + structure + every message) up front so a
    # malformed or wrong-version file yields a clear 400 instead of crashing
    # mid-parse (and without clobbering loaded state).
    schema_version = validate_state_contract(raw)

    # Pick the tokenizer that matches this state's model before counting.
    tok = resolve_tokenizer(raw.get("model", ""))
    full_messages: list[dict] = []
    summaries = []
    totals: dict[str, int] = {}
    running = 0
    estimated_count = 0
    estimated_tokens = 0           # token total carried by estimated messages
    estimated_indices: list[int] = []   # positions that fell back to estimation
    # Partial-retokenization bookkeeping for this build, plus the snapshot we'll
    # publish for the *next* build to diff against.
    store = snapshots if snapshots is not None else {}
    prev_snapshot = store.get(tok.name, [])
    next_snapshot: "list[tuple[str, list[int]]]" = []
    retok_partial = 0   # messages re-encoded by changed-span only
    retok_reused = 0    # tokens carried over verbatim across those edits

    for i, msg in enumerate(raw["messages"]):
        h = _msg_hash(msg, tok.name)
        cached = _MSG_CACHE.get(h)
        if cached is not None:
            # Reuse cached tokenization; only update positional fields.
            text = cached["text"]
            n = cached["tokens"]
            cat = cached["category"]
            estimated = cached["estimated"]
            ids = cached.get("ids")
        else:
            text = message_text(msg)
            auth = authoritative_tokens(msg)
            estimated = auth is None
            cat = categorize(msg)
            ids = None
            if not estimated:
                n = auth
            else:
                # Estimated count: if this position changed since the last build,
                # re-encode only the edited span; otherwise encode fresh (and
                # seed the snapshot so a later edit here can be partial).
                prev = prev_snapshot[i] if i < len(prev_snapshot) else None
                if prev is not None and prev[0] != text and prev[1]:
                    ids, st = partial_retokenize(prev[0], prev[1], text, tok)
                    if not st["fell_back"]:
                        retok_partial += 1
                        retok_reused += st["reused"]
                else:
                    ids = list(tok.encode(text))
                n = len(ids)
            entry_cached = {
                "tokens": n, "category": cat, "text": text,
                "preview": text[:200], "char_count": len(text),
                "estimated": estimated, "ids": ids,
            }
            if len(_MSG_CACHE) >= _MSG_CACHE_MAX:
                evict = list(_MSG_CACHE)[: _MSG_CACHE_MAX // 4]
                for k in evict:
                    del _MSG_CACHE[k]
            _MSG_CACHE[h] = entry_cached
        next_snapshot.append((text, ids if isinstance(ids, list) else []))
        if estimated:
            estimated_count += 1
            estimated_tokens += n
            estimated_indices.append(i)
        totals[cat] = totals.get(cat, 0) + n
        entry = {
            "index": i,
            "role": msg.get("role"),
            "category": cat,
            "tool_name": msg.get("tool_name"),
            "tool_calls": msg.get("tool_calls"),
            "tokens": n,
            "estimated": estimated,
            "start": running,
            "delta": n,  # tokens this message adds (for delta chip in UI)
            "preview": text[:200],
            "char_count": len(text),
            "created_at": msg.get("created_at"),
        }
        running += n
        # Carry the token ids (when we have them) on the full entry so the
        # drill-down and `/api/retokenize` endpoints can splice edits against the
        # existing encoding instead of re-encoding the whole message.
        full_messages.append({**entry, "text": text,
                              "ids": ids if isinstance(ids, list) else None})
        summaries.append(entry)

    store[tok.name] = next_snapshot
    window = state_window(raw)
    counts_exact = state_counts_exact(raw, estimated_count)
    summary = {
        "model": raw.get("model", "unknown"),
        "timestamp": raw.get("timestamp"),
        "tools": raw.get("tools", []),
        "context_window_tokens": window,
        "used_tokens": running,
        "free_tokens": max(window - running, 0),
        "pct_used": round(100 * running / window, 2) if window else 0,
        "totals_by_category": totals,
        "tokenizer": tok.name,
        "tokenizer_approximate": tok.approximate,
        # Which contract the file declared (or was assumed to be), so the UI can
        # say what it is looking at and a consumer can branch on it.
        "schema_version": schema_version,
        # The tokenizer the *exporter* used for its own counts, when it said so.
        "export_tokenizer": raw.get("export_tokenizer") or raw.get("tokenizer"),
        # The headline honesty flag: True only when every block in the bar is a
        # measured count, never an estimate. The UI hatches bars when this is
        # False so a viewer can tell measured from estimated at a glance.
        "counts_exact": counts_exact,
        # How many intermediate snapshots the export carries (0 or 1 = nothing to
        # scrub through). Drives the snapshot scrubber in the UI.
        "snapshot_count": len(state_snapshots(raw)),
        "estimated_message_count": estimated_count,
        "message_count": len(summaries),
        "missing_token_counts": estimated_count > 0,
        # How much of the *total* is guessed, not just how many messages. A few
        # large estimated messages can dominate the window even when the message
        # count looks small, so surface the token share for an honest warning.
        "estimated_token_count": estimated_tokens,
        "estimated_token_fraction": round(estimated_tokens / running, 4) if running else 0,
        # Capped list of affected positions so the UI can point at them without
        # bloating the payload for a file that's missing counts on every message.
        "estimated_message_indices": estimated_indices[:50],
        # Partial-retokenization payoff for this build: how many edited messages
        # were re-encoded by changed span only, and how many tokens that reused.
        "partial_retokenized_messages": retok_partial,
        "partial_reused_tokens": retok_reused,
        "messages": summaries,
    }
    return summary, full_messages, tok


# Messages are tokenized in batches of this size; the streaming loader emits one
# SSE progress event per batch so the UI fills the context bar as the (possibly
# huge) file is processed rather than blocking until the last message is done.
_STREAM_BATCH = 50


def _build_summary_gen(
    raw,
    session: "Session",
    *,
    batch_size: int = _STREAM_BATCH,
) -> "Generator[dict, None, None]":
    """Validate + tokenize a parsed state.json, yielding SSE-style progress events.

    This is the single tokenization path shared by the blocking and streaming
    loaders. Its per-message loop is identical to `_build_summary` — same message
    cache, same `partial_retokenize` reuse on edited estimated messages, same
    per-position `ids` carried on every `full_messages` entry, and the same
    `session.prev_tokens` snapshot published for the next reload to diff against —
    so the streaming path gets exactly the optimizations the non-streaming path
    has. The only difference is that work is emitted incrementally:

    - ``{type: "start", model, timestamp, tools, context_window_tokens,
       total_messages, tokenizer, tokenizer_approximate}`` — metadata, emitted
       before any tokenizing so the UI can render the shell immediately.
    - ``{type: "progress", processed, total, used_tokens, totals_by_category,
       messages}`` — one per ``batch_size`` messages; ``messages`` is just that
       batch's entries.
    - ``{type: "complete", <full summary>}`` — the same payload `/api/load`
      returns (including the ``delta`` field on messages and the partial-retok
      stats); emitted only after the session state and snapshot are committed so
      the drill-down/`/api/retokenize` endpoints work immediately afterwards.

    Validation runs up front (same contract as `_build_summary`, so a malformed
    entry still raises a clean 400 before any event is yielded). Non-streaming
    callers (`_ingest_state`) drive this to ``StopIteration`` and use only the
    final ``complete`` event; streaming callers emit every event as SSE.
    """
    schema_version = validate_state_contract(raw)

    tok = resolve_tokenizer(raw.get("model", ""))
    msgs = raw["messages"]
    total = len(msgs)
    window = state_window(raw)

    yield {
        "type": "start",
        "model": raw.get("model", "unknown"),
        "timestamp": raw.get("timestamp"),
        "tools": raw.get("tools", []),
        "context_window_tokens": window,
        "total_messages": total,
        "tokenizer": tok.name,
        "tokenizer_approximate": tok.approximate,
        "schema_version": schema_version,
        "export_tokenizer": raw.get("export_tokenizer") or raw.get("tokenizer"),
        "snapshot_count": len(state_snapshots(raw)),
    }

    full_messages: list[dict] = []
    summaries = []
    totals: dict[str, int] = {}
    running = 0
    estimated_count = 0
    estimated_tokens = 0
    estimated_indices: list[int] = []
    # Partial-retokenization bookkeeping — read the previous build's snapshot from
    # the session's store and publish a fresh one for the next reload to diff.
    store = session.prev_tokens
    prev_snapshot = store.get(tok.name, [])
    next_snapshot: "list[tuple[str, list[int]]]" = []
    retok_partial = 0   # messages re-encoded by changed-span only
    retok_reused = 0    # tokens carried over verbatim across those edits
    batch: list[dict] = []

    for i, msg in enumerate(msgs):
        h = _msg_hash(msg, tok.name)
        cached = _MSG_CACHE.get(h)
        if cached is not None:
            # Reuse cached tokenization; only update positional fields.
            text = cached["text"]
            n = cached["tokens"]
            cat = cached["category"]
            estimated = cached["estimated"]
            ids = cached.get("ids")
        else:
            text = message_text(msg)
            auth = authoritative_tokens(msg)
            estimated = auth is None
            cat = categorize(msg)
            ids = None
            if not estimated:
                n = auth
            else:
                # Estimated count: if this position changed since the last build,
                # re-encode only the edited span; otherwise encode fresh (and
                # seed the snapshot so a later edit here can be partial).
                prev = prev_snapshot[i] if i < len(prev_snapshot) else None
                if prev is not None and prev[0] != text and prev[1]:
                    ids, st = partial_retokenize(prev[0], prev[1], text, tok)
                    if not st["fell_back"]:
                        retok_partial += 1
                        retok_reused += st["reused"]
                else:
                    ids = list(tok.encode(text))
                n = len(ids)
            entry_cached = {
                "tokens": n, "category": cat, "text": text,
                "preview": text[:200], "char_count": len(text),
                "estimated": estimated, "ids": ids,
            }
            if len(_MSG_CACHE) >= _MSG_CACHE_MAX:
                evict = list(_MSG_CACHE)[: _MSG_CACHE_MAX // 4]
                for k in evict:
                    del _MSG_CACHE[k]
            _MSG_CACHE[h] = entry_cached
        next_snapshot.append((text, ids if isinstance(ids, list) else []))
        if estimated:
            estimated_count += 1
            estimated_tokens += n
            estimated_indices.append(i)
        totals[cat] = totals.get(cat, 0) + n
        entry = {
            "index": i,
            "role": msg.get("role"),
            "category": cat,
            "tool_name": msg.get("tool_name"),
            "tool_calls": msg.get("tool_calls"),
            "tokens": n,
            "estimated": estimated,
            "start": running,
            "delta": n,  # tokens this message adds (for delta chip in UI)
            "preview": text[:200],
            "char_count": len(text),
            "created_at": msg.get("created_at"),
        }
        running += n
        # Carry the token ids (when we have them) on the full entry so the
        # drill-down and `/api/retokenize` endpoints can splice edits against the
        # existing encoding instead of re-encoding the whole message.
        full_messages.append({**entry, "text": text,
                              "ids": ids if isinstance(ids, list) else None})
        summaries.append(entry)
        batch.append(entry)
        if len(batch) >= batch_size or i == total - 1:
            yield {
                "type": "progress",
                "processed": i + 1,
                "total": total,
                "used_tokens": running,
                "totals_by_category": dict(totals),
                "messages": batch,
            }
            batch = []

    store[tok.name] = next_snapshot
    counts_exact = state_counts_exact(raw, estimated_count)
    summary = {
        "model": raw.get("model", "unknown"),
        "timestamp": raw.get("timestamp"),
        "tools": raw.get("tools", []),
        "context_window_tokens": window,
        "used_tokens": running,
        "free_tokens": max(window - running, 0),
        "pct_used": round(100 * running / window, 2) if window else 0,
        "totals_by_category": totals,
        "tokenizer": tok.name,
        "tokenizer_approximate": tok.approximate,
        # Which contract the file declared (or was assumed to be), so the UI can
        # say what it is looking at and a consumer can branch on it.
        "schema_version": schema_version,
        # The tokenizer the *exporter* used for its own counts, when it said so.
        "export_tokenizer": raw.get("export_tokenizer") or raw.get("tokenizer"),
        # The headline honesty flag: True only when every block in the bar is a
        # measured count, never an estimate. The UI hatches bars when this is
        # False so a viewer can tell measured from estimated at a glance.
        "counts_exact": counts_exact,
        # How many intermediate snapshots the export carries (0 or 1 = nothing to
        # scrub through). Drives the snapshot scrubber in the UI.
        "snapshot_count": len(state_snapshots(raw)),
        "estimated_message_count": estimated_count,
        "message_count": len(summaries),
        "missing_token_counts": estimated_count > 0,
        "estimated_token_count": estimated_tokens,
        "estimated_token_fraction": round(estimated_tokens / running, 4) if running else 0,
        "estimated_message_indices": estimated_indices[:50],
        "partial_retokenized_messages": retok_partial,
        "partial_reused_tokens": retok_reused,
        "messages": summaries,
    }
    # Commit to the session (like `_ingest_state`) only after a clean pass, so
    # per-token drill-down works on the just-loaded conversation.
    session.state, session.messages, session.tok = raw, full_messages, tok
    yield {"type": "complete", **summary}


def _warn_missing_token_counts(summary: dict, source: str, session: "Session") -> None:
    """Emit a one-line server-side alert when a load fell back to estimation.

    The UI already badges the user, but operators watching the logs get no signal
    that a file's numbers are partly guessed. Log a single WARNING per load with
    the message share, the token share, and a sample of affected positions — so a
    file silently missing its provider usage doesn't go unnoticed. No-op when
    every message carried an authoritative count.
    """
    if not summary.get("missing_token_counts"):
        return
    n_est = summary.get("estimated_message_count", 0)
    n_total = summary.get("message_count", 0)
    tok_frac = summary.get("estimated_token_fraction", 0)
    indices = summary.get("estimated_message_indices", [])
    sample = ",".join(str(i) for i in indices[:10])
    if len(indices) > 10 or n_est > len(indices):
        sample += ",…"
    load_log.warning(
        "missing token counts source=%s session=%s estimated=%d/%d messages "
        "(%.1f%% of tokens) tokenizer=%s%s indices=[%s]",
        source, session.id, n_est, n_total, 100 * tok_frac, summary.get("tokenizer"),
        " approximate" if summary.get("tokenizer_approximate") else "", sample,
    )


def _ingest_state(raw, session: "Session") -> dict:
    """Validate, tokenize, and store a parsed state.json, returning the summary.

    Shared by the path-based (`/api/load`) and content-based (`/api/load_content`,
    used by the browser file upload) entry points so both behave identically.
    Drives `_build_summary_gen` — the same generator `/api/load_stream` streams —
    to completion, discarding the intermediate ``start``/``progress`` events and
    using only the final ``complete`` payload. The generator commits the result
    to ``session`` (state, messages, tok, and the prev_tokens snapshot) before it
    yields ``complete``, so the drill-down endpoints read consistent state.
    """
    for event in _build_summary_gen(raw, session):
        if event["type"] == "complete":
            _warn_missing_token_counts(event, source="load", session=session)
            return {k: v for k, v in event.items() if k != "type"}


@app.get("/api/health")
def health(session: "Session" = Depends(get_session)):
    """Liveness probe — reports the caller's session and the active-session count."""
    return {
        "status": "ok",
        "session_id": session.id,
        "state_loaded": bool(session.messages),
        "message_count": len(session.messages),
        "tokenizer": session.tok.name,
        "active_sessions": len(_SESSIONS),
        # Lets the UI present upload as the only way in when server-side path
        # loading is off (the default), instead of offering a box that 403s.
        "local_paths_enabled": ALLOW_LOCAL_PATHS,
        "local_root": [str(p) for p in _ALLOWED_PATHS] if ALLOW_LOCAL_PATHS else [],
        "schema_versions_supported": list(range(MIN_SCHEMA_VERSION, MAX_SCHEMA_VERSION + 1)),
    }


# --- Settings: offline fallback tokenizer multiplier --------------------------
class FallbackMultiplierRequest(BaseModel):
    multiplier: float


@app.get("/api/settings/fallback_multiplier")
def get_fallback_multiplier(_auth: None = Depends(_verify_api_key)):
    """Report the whitespace-fallback words->tokens multiplier and its bounds.

    ``tiktoken_available`` lets the UI explain whether the setting is actually in
    effect (it only governs estimates when no real tokenizer can be loaded).
    """
    return {
        "multiplier": _fallback_multiplier,
        "default": DEFAULT_FALLBACK_MULTIPLIER,
        "min": FALLBACK_MULTIPLIER_MIN,
        "max": FALLBACK_MULTIPLIER_MAX,
        "tiktoken_available": _enc is not None,
    }


@app.put("/api/settings/fallback_multiplier")
def set_fallback_multiplier(
    req: FallbackMultiplierRequest, _auth: None = Depends(_verify_api_key)
):
    """Update the whitespace-fallback multiplier (clamped to the allowed band).

    Clears the token/message caches and the resolved-tokenizer cache so already
    counted messages are re-estimated with the new multiplier on the next build;
    clients should reload the current state to see updated numbers.
    """
    global _fallback_multiplier
    m = req.multiplier
    if m != m or m in (float("inf"), float("-inf")):  # NaN / inf guard
        raise HTTPException(400, "multiplier must be a finite number")
    m = max(FALLBACK_MULTIPLIER_MIN, min(FALLBACK_MULTIPLIER_MAX, float(m)))
    _fallback_multiplier = m
    # Estimates are cached by tokenizer name + content; the name embeds the old
    # multiplier, so drop the caches and rebuild tokenizers to avoid stale counts.
    _TOKEN_COUNT_CACHE.clear()
    _MSG_CACHE.clear()
    resolve_tokenizer.cache_clear()
    audit_log.info("fallback multiplier set to %g", m)
    return {
        "multiplier": _fallback_multiplier,
        "default": DEFAULT_FALLBACK_MULTIPLIER,
        "min": FALLBACK_MULTIPLIER_MIN,
        "max": FALLBACK_MULTIPLIER_MAX,
        "tiktoken_available": _enc is not None,
    }


# --- Session management --------------------------------------------------------
@app.post("/api/session")
def create_session(_auth: None = Depends(_verify_api_key)):
    """Mint a fresh, empty session and return its id.

    Clients can also just invent their own id and send it as ``X-Session-Id`` —
    `_resolve_session` creates unknown ids on demand — but this gives a
    collision-free server-issued UUID for tabs that prefer one.
    """
    now = time.time()
    _evict_idle_sessions(now)
    sid = uuid.uuid4().hex
    _SESSIONS[sid] = Session(id=sid)
    audit_log.info("session create id=%s", sid)
    return {"session_id": sid}


@app.get("/api/sessions")
def list_sessions(_auth: None = Depends(_verify_api_key)):
    """List active sessions with lightweight metadata (no message bodies)."""
    now = time.time()
    return {
        "active_sessions": len(_SESSIONS),
        "sessions": [
            {
                "session_id": s.id,
                "is_default": s.id == DEFAULT_SESSION_ID,
                "state_loaded": bool(s.messages),
                "message_count": len(s.messages),
                "model": s.state.get("model") if s.state else None,
                "tokenizer": s.tok.name,
                "created_at": s.created_at,
                "last_active": s.last_active,
                "idle_seconds": round(now - s.last_active, 1),
            }
            for s in sorted(_SESSIONS.values(), key=lambda s: s.last_active, reverse=True)
        ],
    }


@app.delete("/api/session/{sid}")
def delete_session(sid: str, _auth: None = Depends(_verify_api_key)):
    """Drop a session's loaded state, freeing its memory.

    The default session can't be deleted — it's cleared (reset to empty) instead
    so the header-less path keeps working.
    """
    if sid == DEFAULT_SESSION_ID:
        _SESSIONS[DEFAULT_SESSION_ID] = Session(id=DEFAULT_SESSION_ID)
        _watch_sessions.pop(sid, None)  # drop watch bookkeeping + retok snapshots
        return {"deleted": False, "cleared": True, "session_id": sid}
    existed = _SESSIONS.pop(sid, None) is not None
    if not existed:
        raise HTTPException(404, f"Unknown session: {sid}")
    _watch_sessions.pop(sid, None)  # drop watch bookkeeping + retok snapshots
    audit_log.info("session delete id=%s", sid)
    return {"deleted": True, "cleared": False, "session_id": sid}


@app.get("/api/session/ping")
def ping_session(session: Session = Depends(get_session)):
    """Keep-alive + eviction probe for an open viewer panel.

    Resolving the session (via the dependency) refreshes its ``last_active`` so an
    open-but-idle panel isn't idle-evicted, and creates it if it was already
    evicted. The ``state_loaded`` flag lets the panel detect that recreation
    (empty session) and transparently reload its source. See the multi-viewer
    frontend's keep-alive loop.
    """
    return {
        "session_id": session.id,
        "state_loaded": bool(session.messages),
        "message_count": len(session.messages),
    }


@app.get("/api/settings/size_precheck")
def get_size_precheck_settings(_auth: None = Depends(_verify_api_key)):
    """Report the large-file warning threshold and parse-time calibration.

    Lets the UI run the same size pre-check locally on an uploaded ``File`` (whose
    byte size it already knows) without a round-trip, and warn before reading a
    multi-megabyte transcript into memory.
    """
    return {
        "threshold_bytes": STATE_SIZE_WARN_BYTES,
        "threshold_mb": round(STATE_SIZE_WARN_BYTES / (1024 * 1024), 2),
        "max_bytes": MAX_CONTENT_SIZE,
        "max_mb": MAX_CONTENT_SIZE // (1024 * 1024),
        "parse_bytes_per_sec": STATE_PARSE_BYTES_PER_SEC,
    }


@app.get("/api/precheck")
def precheck_state(path: str, _auth: None = Depends(_verify_api_key)):
    """Stat a server-side state.json and flag it if it's large, before parsing.

    Cheap ``stat`` only — no read or parse — so the UI can warn the user (with an
    estimated parse time) before kicking off a `/api/load`/`/api/load_stream`
    that could otherwise freeze the page on a very large file.
    """
    target = _validate_path(path)
    if not target.is_file():
        raise HTTPException(404, f"File not found: {target}")
    return _size_precheck(target.stat().st_size, filename=target.name)


@app.post("/api/load")
@limiter.limit(RATE_LIMIT_HEAVY)
def load_state(request: Request, req: LoadRequest,
               session: "Session" = Depends(get_session),
               _auth: None = Depends(_verify_api_key)):
    path = _validate_path(req.path)
    if not path.is_file():
        raise HTTPException(404, f"File not found: {path}")
    try:
        raw = json.loads(path.read_text())
    except json.JSONDecodeError as e:
        raise HTTPException(400, f"Invalid JSON: {e}")
    raw["_loaded_path"] = str(path)
    audit_log.info("load path=%s session=%s", path, session.id)
    return _ingest_state(raw, session)


class LoadContentRequest(BaseModel):
    """Raw state.json text uploaded from the browser (file picker)."""
    text: str
    filename: str | None = None


@app.post("/api/load_content")
@limiter.limit(RATE_LIMIT_HEAVY)
def load_content(request: Request, req: LoadContentRequest,
                 session: "Session" = Depends(get_session),
                 _auth: None = Depends(_verify_api_key)):
    """Load a state.json from uploaded text instead of a server-side path.

    Lets the UI offer a file picker so users don't have to type an absolute path
    the backend can see. The text is parsed and run through the same pipeline as
    `/api/load`.
    """
    if len(req.text) > MAX_CONTENT_SIZE:
        raise HTTPException(413, f"Payload too large (max {MAX_CONTENT_SIZE // (1024*1024)} MB)")
    try:
        raw = json.loads(req.text)
    except json.JSONDecodeError as e:
        raise HTTPException(400, f"Invalid JSON: {e}")
    audit_log.info("load_content size=%d session=%s", len(req.text), session.id)
    return _ingest_state(raw, session)


@app.get("/api/load_stream")
async def load_stream(path: str, session: str | None = None, _auth: None = Depends(_verify_api_key)):
    """Progressively load a (possibly large) state.json over Server-Sent Events.

    Same pipeline and result as `/api/load`, but instead of blocking until the
    whole file is tokenized it streams ``start``/``progress``/``complete`` events
    (see `_build_summary_gen`) so the UI can fill the context bar as the
    file is processed. On a clean pass it commits the loaded state to the same
    singleton `/api/load` uses, so per-token drill-down works afterwards. Errors
    (missing file, bad JSON, schema) are delivered as an in-stream
    ``{type: "error", detail}`` event so the client can show them without having
    to read a non-200 body off an EventSource.

    The stream ends after ``complete``/``error``; the client must close the
    EventSource on those events (otherwise the browser auto-reconnects).
    """
    target = _validate_path(path)
    sess = _resolve_session(session)

    async def gen():
        if not target.is_file():
            yield _sse({"type": "error", "detail": f"File not found: {target}"})
            return
        try:
            raw = json.loads(target.read_text())
        except json.JSONDecodeError as e:
            yield _sse({"type": "error", "detail": f"Invalid JSON: {e}"})
            return
        raw["_loaded_path"] = str(target)
        try:
            for event in _build_summary_gen(raw, sess):
                if event["type"] == "complete":
                    _warn_missing_token_counts(event, source="stream", session=sess)
                yield _sse(event)
                # Yield control between batches so a huge file doesn't starve the
                # event loop (and the bytes flush incrementally to the browser).
                await asyncio.sleep(0)
        except HTTPException as e:
            yield _sse({"type": "error", "detail": str(e.detail)})

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.post("/api/compact")
@limiter.limit(RATE_LIMIT_HEAVY)
def compact(request: Request, req: CompactRequest,
            session: "Session" = Depends(get_session),
            _auth: None = Depends(_verify_api_key)):
    """Simulate a context refresh / compaction.

    Keeps every system message plus the last ``keep_last_n`` messages verbatim,
    and collapses the older middle into a single synthetic summary block whose
    size is ``summary_ratio`` of the tokens it replaces. Returns the before and
    after windows so the UI can show what a refresh reclaims.
    """
    _state, _messages = session.state, session.messages
    if not _messages:
        raise HTTPException(400, "No state loaded")

    window = _state.get("context_window_tokens", 128_000)
    used = sum(m["tokens"] for m in _messages)
    threshold_tokens = round(window * req.threshold_pct / 100)
    triggered = used > threshold_tokens

    n = len(_messages)
    keep_last_n = max(0, min(req.keep_last_n, n))
    tail_start = n - keep_last_n
    # Indexes kept verbatim: all system messages + the trailing window.
    kept_idx = {
        i for i, m in enumerate(_messages)
        if m["category"] == "system" or i >= tail_start
    }
    collapsed = [m for i, m in enumerate(_messages) if i not in kept_idx]
    collapsed_tokens = sum(m["tokens"] for m in collapsed)
    summary_tokens = round(collapsed_tokens * req.summary_ratio) if collapsed else 0

    after = []
    inserted_summary = False
    for i, m in enumerate(_messages):
        if i in kept_idx:
            after.append({
                "index": m["index"],
                "role": m["role"],
                "category": m["category"],
                "tool_name": m.get("tool_name"),
                "tokens": m["tokens"],
                "preview": m["preview"],
                "kind": "kept",
            })
        elif not inserted_summary:
            # Drop the summary block in at the position of the first collapsed msg.
            after.append({
                "index": None,
                "role": "summary",
                "category": "summary",
                "tool_name": None,
                "tokens": summary_tokens,
                "preview": (
                    f"[Summary of {len(collapsed)} messages "
                    f"(~{collapsed_tokens:,} tokens compacted to ~{summary_tokens:,})]"
                ),
                "kind": "summary",
            })
            inserted_summary = True
        # else: collapsed messages after the first are simply omitted.

    after_used = sum(m["tokens"] for m in after)
    freed = used - after_used
    return {
        "triggered": triggered,
        "threshold_pct": req.threshold_pct,
        "threshold_tokens": threshold_tokens,
        "keep_last_n": keep_last_n,
        "summary_ratio": req.summary_ratio,
        "context_window_tokens": window,
        "before": {
            "used_tokens": used,
            "free_tokens": max(window - used, 0),
            "pct_used": round(100 * used / window, 2) if window else 0,
            "message_count": n,
        },
        "after": {
            "used_tokens": after_used,
            "free_tokens": max(window - after_used, 0),
            "pct_used": round(100 * after_used / window, 2) if window else 0,
            "message_count": len(after),
        },
        "collapsed_message_count": len(collapsed),
        "collapsed_tokens": collapsed_tokens,
        "summary_tokens": summary_tokens,
        "freed_tokens": freed,
        "pct_reclaimed": round(100 * freed / window, 2) if window else 0,
        "after_messages": after,
    }


@app.post("/api/compaction_preview")
def compaction_preview(req: CompactRequest,
                       session: "Session" = Depends(get_session),
                       _auth: None = Depends(_verify_api_key)):
    """Preview *which* messages would be summarised first, in eviction order.

    Where `/api/compact` answers "how much would a refresh reclaim", this answers
    "what would it touch, and in what order" — so the user can decide whether to
    act before a run hits the limit. Using the same keep rule as the simulator
    (every system message + the last ``keep_last_n`` are kept verbatim), the
    remaining middle messages are the eviction candidates, ordered oldest-first
    (the order a real compactor summarises them in).

    For each candidate we walk the prefix and report the cumulative tokens that
    summarising up to and including it would reclaim — a summarised block keeps
    ``summary_ratio`` of its tokens — plus the projected window usage afterwards.
    The smallest prefix that brings usage back under the threshold is flagged
    (``in_recommended_set``), so the panel can highlight "summarise these N to get
    back under" rather than forcing an all-or-nothing collapse.
    """
    _state, _messages = session.state, session.messages
    if not _messages:
        raise HTTPException(400, "No state loaded")

    window = _state.get("context_window_tokens", 128_000)
    used = sum(m["tokens"] for m in _messages)
    threshold_tokens = round(window * req.threshold_pct / 100)
    triggered = used > threshold_tokens
    # Tokens we'd need to reclaim to get back under the threshold (0 if already
    # under). This is the target the recommended set tries to meet.
    over_tokens = max(used - threshold_tokens, 0)

    n = len(_messages)
    keep_last_n = max(0, min(req.keep_last_n, n))
    tail_start = n - keep_last_n
    # Candidates: everything that isn't a kept system message or in the tail,
    # in original (oldest-first) order — that's the order they'd be evicted.
    candidates = [
        m for i, m in enumerate(_messages)
        if not (m["category"] == "system" or i >= tail_start)
    ]

    ratio = req.summary_ratio
    plan = []
    cumulative_collapsed = 0
    recommended_count = None  # smallest prefix that gets us back under threshold
    for m in candidates:
        cumulative_collapsed += m["tokens"]
        # Summarising the oldest k candidates into one block keeps ratio of their
        # tokens, so the reclaim is the collapsed total minus that summary.
        summary_so_far = round(cumulative_collapsed * ratio)
        cumulative_reclaimed = cumulative_collapsed - summary_so_far
        used_after = used - cumulative_reclaimed
        brings_under = used_after <= threshold_tokens
        if brings_under and recommended_count is None:
            recommended_count = len(plan) + 1
        plan.append({
            "index": m["index"],
            "role": m["role"],
            "category": m["category"],
            "tool_name": m.get("tool_name"),
            "tokens": m["tokens"],
            "preview": m["preview"],
            "fate": "summarize",
            "cumulative_reclaimed": cumulative_reclaimed,
            "used_after": used_after,
            "pct_used_after": round(100 * used_after / window, 2) if window else 0,
            "brings_under_threshold": brings_under,
        })

    # Flag the recommended prefix (oldest N candidates) on each entry so the UI
    # can highlight the minimal set without recomputing it. Only meaningful when
    # the threshold is crossed — under it, nothing needs to go.
    rec_prefix = recommended_count if triggered else 0
    for i, entry in enumerate(plan):
        entry["in_recommended_set"] = (
            rec_prefix is not None and i < rec_prefix
        )

    reclaimable_tokens = plan[-1]["cumulative_reclaimed"] if plan else 0
    return {
        "triggered": triggered,
        "threshold_pct": req.threshold_pct,
        "threshold_tokens": threshold_tokens,
        "keep_last_n": keep_last_n,
        "summary_ratio": ratio,
        "context_window_tokens": window,
        "used_tokens": used,
        "pct_used": round(100 * used / window, 2) if window else 0,
        "over_tokens": over_tokens,
        "candidate_count": len(candidates),
        # Max tokens recoverable by summarising every candidate (the worst case).
        "reclaimable_tokens": reclaimable_tokens,
        # How many of the oldest candidates to summarise to get back under the
        # threshold; null when even summarising them all isn't enough (or there
        # are no candidates), 0 when already under.
        "recommended_drop_count": 0 if not triggered else recommended_count,
        "plan": plan,
    }


class TrimToFitRequest(BaseModel):
    target_tokens: int


@app.post("/api/trim_to_fit")
def trim_to_fit(req: TrimToFitRequest,
                session: "Session" = Depends(get_session),
                _auth: None = Depends(_verify_api_key)):
    """Compute the minimal set of oldest non-system messages to remove so that
    total token usage falls at or below ``target_tokens``.

    Returns the list of message indexes to remove (``remove_indexes``), the
    projected token count after removal (``tokens_after``), and a trimmed copy
    of the full messages list (``trimmed_messages``) so the UI can highlight
    the candidates. Also writes the trimmed state to ``state_trimmed.json``
    alongside the originally loaded file when the state was loaded by path.
    """
    _state, _messages = session.state, session.messages
    if not _messages:
        raise HTTPException(400, "No state loaded")

    used = sum(m["tokens"] for m in _messages)
    if used <= req.target_tokens:
        return {
            "already_fits": True,
            "used_tokens": used,
            "target_tokens": req.target_tokens,
            "remove_indexes": [],
            "tokens_after": used,
            "trimmed_messages": [m["index"] for m in _messages],
        }

    # Greedily remove oldest non-system messages until we fit.
    remove_indexes = []
    freed = 0
    for m in _messages:
        if m.get("category") == "system":
            continue
        remove_indexes.append(m["index"])
        freed += m["tokens"]
        if used - freed <= req.target_tokens:
            break

    tokens_after = used - freed
    kept = [m for m in _messages if m["index"] not in set(remove_indexes)]

    # Attempt to write state_trimmed.json next to the loaded file.
    trimmed_path = None
    loaded_path = _state.get("_loaded_path")
    if loaded_path:
        try:
            p = Path(loaded_path)
            out = p.parent / "state_trimmed.json"
            _validate_path(str(out))  # guard: only write within allowed dirs
            trimmed_raw = {**_state}
            trimmed_raw.pop("_loaded_path", None)
            keep_raw_msgs = [
                _state["messages"][m["index"]] for m in kept
            ]
            trimmed_raw["messages"] = keep_raw_msgs
            out.write_text(json.dumps(trimmed_raw, ensure_ascii=False, indent=2))
            trimmed_path = str(out)
            audit_log.info("trim_to_fit wrote=%s", out)
        except Exception:
            pass

    return {
        "already_fits": False,
        "used_tokens": used,
        "target_tokens": req.target_tokens,
        "remove_indexes": remove_indexes,
        "remove_count": len(remove_indexes),
        "tokens_after": tokens_after,
        "pct_after": round(100 * tokens_after / _state.get("context_window_tokens", 128_000), 2),
        "trimmed_path": trimmed_path,
        "trimmed_messages": [m["index"] for m in kept],
    }


# ---------------------------------------------------------------------------
# Message retry planner — suggest cheaper rewrites of high-token messages
# ---------------------------------------------------------------------------
#
# These are *lossless-ish* mechanical rewrites (no model call): each takes a
# message's text and returns a cheaper variant, or None when it doesn't apply /
# wouldn't help. The planner re-tokenizes each variant with the loaded model's
# tokenizer so the savings shown are real counts, not estimates. The transforms
# are deliberately conservative — they shrink representation (whitespace, JSON
# indentation, repeated lines, embedded blobs) rather than meaning, except for
# ``truncate-middle`` which is explicitly lossy and labelled as such.

_BLANK_RUN_RE = re.compile(r"[ \t]{2,}")
_DATA_URI_RE = re.compile(r"data:[\w.+/-]+;base64,[A-Za-z0-9+/=\n]+")
_BLOB_RE = re.compile(r"[A-Za-z0-9+/]{200,}={0,2}")


def _rw_compact_json(text: str):
    """Minify pretty-printed JSON (a common shape for verbose tool results)."""
    s = text.strip()
    if not (s.startswith("{") or s.startswith("[")):
        return None
    try:
        obj = json.loads(s)
    except (json.JSONDecodeError, ValueError):
        return None
    compact = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    return compact if compact != s else None


def _rw_strip_blobs(text: str):
    """Replace embedded data: URIs and long base64 runs with a short marker."""
    new = _DATA_URI_RE.sub("[base64 data URI elided]", text)
    new = _BLOB_RE.sub("[long blob elided]", new)
    return new if new != text else None


def _rw_dedupe_lines(text: str):
    """Drop consecutive duplicate lines (repetitive logs / tool output)."""
    out: list[str] = []
    prev = None
    removed = 0
    for ln in text.split("\n"):
        if ln == prev and ln.strip():
            removed += 1
            continue
        out.append(ln)
        prev = ln
    return "\n".join(out) if removed else None


def _rw_collapse_whitespace(text: str):
    """Trim trailing whitespace and collapse runs of blank lines / spaces."""
    out: list[str] = []
    blanks = 0
    for ln in text.split("\n"):
        ln = ln.rstrip()
        if not ln:
            blanks += 1
            if blanks > 1:
                continue
        else:
            blanks = 0
        out.append(ln)
    collapsed = _BLANK_RUN_RE.sub(" ", "\n".join(out))
    return collapsed if collapsed != text else None


def _rw_truncate_middle(text: str, head: int = 800, tail: int = 400):
    """Lossy: keep the head and tail of a very long message, elide the middle."""
    if len(text) <= head + tail + 200:
        return None
    elided = len(text) - head - tail
    return (
        text[:head].rstrip()
        + f"\n\n… [{elided:,} characters elided — see original message] …\n\n"
        + text[-tail:].lstrip()
    )


# id -> (label, description, fn, lossy). Order matters: the "combined" pipeline
# applies them top-to-bottom, and the per-strategy list is rendered in this order.
_REWRITE_STRATEGIES = [
    ("compact-json", "Minify JSON",
     "Re-serialize pretty-printed JSON without indentation or spacing.",
     _rw_compact_json, False),
    ("strip-blobs", "Strip embedded blobs",
     "Replace base64 data URIs and long opaque blobs with a short marker.",
     _rw_strip_blobs, False),
    ("dedupe-lines", "Drop duplicate lines",
     "Remove consecutive repeated lines (common in logs and tool dumps).",
     _rw_dedupe_lines, False),
    ("collapse-whitespace", "Collapse whitespace",
     "Trim trailing spaces and collapse blank-line and space runs.",
     _rw_collapse_whitespace, False),
    ("truncate-middle", "Keep head + tail",
     "Lossy — replace the middle of a long message with an elision marker.",
     _rw_truncate_middle, True),
]


def _suggest_rewrites(text: str, tok: "Tokenizer", before: int) -> tuple[list[dict], dict | None]:
    """Apply every rewrite strategy to ``text`` and report the ones that help.

    Returns ``(suggestions, best)``. Each suggestion carries real before/after
    token counts (re-tokenized with ``tok``). A synthetic ``combined`` suggestion
    chains the lossless strategies (and finally the lossy truncation) so the user
    can see the maximum realistic savings in one click. ``best`` is the single
    suggestion with the largest saving (or None when nothing applies).
    """
    suggestions: list[dict] = []
    for sid, label, desc, fn, lossy in _REWRITE_STRATEGIES:
        rewritten = fn(text)
        if rewritten is None or rewritten == text:
            continue
        after = count_tokens(rewritten, tok)
        if after >= before:
            continue  # no actual win for this tokenizer
        suggestions.append({
            "id": sid,
            "label": label,
            "description": desc,
            "lossy": lossy,
            "tokens_after": after,
            "saved_tokens": before - after,
            "saved_pct": round(100 * (before - after) / before, 1) if before else 0,
            "sample": rewritten[:200],
        })

    # Combined pipeline: chain all strategies so savings compound. Built only when
    # more than one strategy fired, and only kept if it beats the best single one.
    chained = text
    chained_lossy = False
    for _sid, _label, _desc, fn, lossy in _REWRITE_STRATEGIES:
        out = fn(chained)
        if out is not None and out != chained:
            chained = out
            chained_lossy = chained_lossy or lossy
    if chained != text and len(suggestions) > 1:
        after = count_tokens(chained, tok)
        if after < before:
            suggestions.append({
                "id": "combined",
                "label": "Combined (all of the above)",
                "description": "Apply every applicable rewrite in sequence.",
                "lossy": chained_lossy,
                "tokens_after": after,
                "saved_tokens": before - after,
                "saved_pct": round(100 * (before - after) / before, 1) if before else 0,
                "sample": chained[:200],
            })

    best = max(suggestions, key=lambda s: s["saved_tokens"], default=None)
    return suggestions, best


class RetryPlannerRequest(BaseModel):
    """Options for the message retry planner.

    ``min_tokens`` floors which messages are worth analysing; ``top_n`` caps how
    many of the heaviest qualifying messages are returned (the planner always
    inspects the most expensive first).
    """
    top_n: int = 10
    min_tokens: int = 150


@app.post("/api/retry_planner")
@limiter.limit(RATE_LIMIT_HEAVY)
def retry_planner(request: Request, req: RetryPlannerRequest,
                  session: "Session" = Depends(get_session),
                  _auth: None = Depends(_verify_api_key)):
    """Suggest cheaper mechanical rewrites for the loaded run's heaviest messages.

    Walks the most expensive messages (those at/above ``min_tokens``, heaviest
    first, capped at ``top_n``) and, for each, returns the rewrite strategies that
    would actually shrink it under the loaded model's tokenizer — with real
    before/after token counts. Aggregates the best-per-message saving into a
    projected window usage so the UI can show "rewrite these N to reclaim ~X
    tokens" without an LLM call.
    """
    _state, _messages, _tok = session.state, session.messages, session.tok
    if not _messages:
        raise HTTPException(400, "No state loaded")

    window = _state.get("context_window_tokens", 128_000)
    used = sum(m["tokens"] for m in _messages)

    min_tokens = max(0, req.min_tokens)
    top_n = max(1, req.top_n)
    # Heaviest qualifying messages first — that's where rewrites pay off most.
    candidates = sorted(
        (m for m in _messages if m["tokens"] >= min_tokens),
        key=lambda m: m["tokens"],
        reverse=True,
    )[:top_n]

    results = []
    total_best_saved = 0
    for m in candidates:
        suggestions, best = _suggest_rewrites(m["text"], _tok, m["tokens"])
        if not suggestions:
            continue
        total_best_saved += best["saved_tokens"]
        results.append({
            "index": m["index"],
            "role": m["role"],
            "category": m["category"],
            "tool_name": m.get("tool_name"),
            "tokens": m["tokens"],
            "preview": m["preview"],
            "suggestions": suggestions,
            "best_id": best["id"],
            "best_saved_tokens": best["saved_tokens"],
        })

    projected = used - total_best_saved
    return {
        "context_window_tokens": window,
        "used_tokens": used,
        "pct_used": round(100 * used / window, 2) if window else 0,
        "min_tokens": min_tokens,
        "top_n": top_n,
        "analyzed_count": len(candidates),
        "rewritable_count": len(results),
        "total_saved_tokens": total_best_saved,
        "projected_used_tokens": projected,
        "projected_pct_used": round(100 * projected / window, 2) if window else 0,
        "tokenizer": _tok.name,
        "tokenizer_approximate": _tok.approximate,
        "messages": results,
    }


def _sse(payload: dict) -> str:
    """Frame one JSON object as a Server-Sent Events `data:` message."""
    return f"data: {json.dumps(payload)}\n\n"


@app.get("/api/watch/stream")
async def watch_stream(path: str, session: str = "default", interval_ms: int = 500, _auth: None = Depends(_verify_api_key)):
    """Stream live context-window stats for a state.json as it's written.

    Polls ``path`` every ``interval_ms`` (default 500ms) and emits an SSE event
    only when the file's mtime changes, so an idle file is cheap. Event shapes
    (each is a JSON object on a `data:` line):

    - ``{type: "update", seq, mtime, used_tokens, free_tokens, pct_used,
       totals_by_category, messages, model, context_window_tokens, tokenizer,
       tokenizer_approximate, emitted_at}`` — a fresh snapshot after a write.
    - ``{type: "waiting", path}`` — the file doesn't exist yet.
    - ``{type: "error", detail}`` — JSON/schema error; polling continues so the
       stream recovers once the next valid write lands.
    - ``{type: "heartbeat", t}`` — sent on an unchanged poll to keep the
       connection (and any intervening proxy) alive.

    Per-session state (`_watch_sessions[session]`) carries a monotonic ``seq`` so
    a tab can tell a genuinely new frame from a reconnect replay.
    """
    target = _validate_path(path)
    interval = max(interval_ms, 50) / 1000
    sess = _watch_sessions.setdefault(session, {"seq": 0, "last_mtime": None})

    async def gen():
        last_mtime = None
        while True:
            try:
                if not target.is_file():
                    yield _sse({"type": "waiting", "path": str(target)})
                else:
                    mtime = target.stat().st_mtime
                    if mtime != last_mtime:
                        last_mtime = mtime
                        sess["last_mtime"] = mtime
                        try:
                            raw = json.loads(target.read_text())
                            summary, _full, _tokr = _build_summary(
                                raw, sess.setdefault("prev_tokens", {}))
                            sess["seq"] += 1
                            yield _sse({
                                "type": "update",
                                "seq": sess["seq"],
                                "mtime": mtime,
                                "emitted_at": time.time(),
                                **summary,
                            })
                        except json.JSONDecodeError as e:
                            # A partial/mid-write read can land here; the next poll
                            # (after os.replace completes) recovers cleanly.
                            yield _sse({"type": "error", "detail": f"Invalid JSON: {e}"})
                        except HTTPException as e:
                            yield _sse({"type": "error", "detail": str(e.detail)})
                    else:
                        yield _sse({"type": "heartbeat", "t": time.time()})
            except Exception as e:  # never let a transient FS error kill the stream
                yield _sse({"type": "error", "detail": str(e)})
            await asyncio.sleep(interval)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            # Disable proxy buffering (nginx and Vite's dev proxy) so events flush
            # immediately rather than being held back into chunks.
            "X-Accel-Buffering": "no",
        },
    )


def _watch_event(target: Path, sess: dict, last_mtime, force: bool) -> tuple[dict, object]:
    """Compute one watch event for ``target``, mirroring the SSE poll logic.

    Returns ``(event, new_last_mtime)``. ``event`` is one of the same
    ``update``/``waiting``/``error``/``heartbeat`` shapes the SSE stream emits, so
    a client can share its frame-handling across both transports. ``force`` makes
    it re-read and emit a fresh ``update`` even when the mtime is unchanged (used
    by the WebSocket ``refresh`` command); on a normal unchanged poll it returns a
    ``heartbeat`` instead. Kept pure (no I/O beyond reading ``target``) so it's
    easy to unit-test and reuse.
    """
    if not target.is_file():
        return {"type": "waiting", "path": str(target)}, last_mtime
    try:
        mtime = target.stat().st_mtime
    except OSError as e:
        return {"type": "error", "detail": str(e)}, last_mtime
    if mtime == last_mtime and not force:
        return {"type": "heartbeat", "t": time.time()}, last_mtime
    try:
        raw = json.loads(target.read_text())
        summary, _full, _tokr = _build_summary(raw, sess.setdefault("prev_tokens", {}))
    except json.JSONDecodeError as e:
        # A partial/mid-write read can land here; the next poll recovers.
        return {"type": "error", "detail": f"Invalid JSON: {e}"}, last_mtime
    except HTTPException as e:
        return {"type": "error", "detail": str(e.detail)}, last_mtime
    sess["seq"] += 1
    sess["last_mtime"] = mtime
    return {
        "type": "update",
        "seq": sess["seq"],
        "mtime": mtime,
        "emitted_at": time.time(),
        **summary,
    }, mtime


@app.websocket("/api/watch/ws")
async def watch_ws(websocket: WebSocket):
    """WebSocket twin of `/api/watch/stream` — live context stats, bidirectional.

    Emits the same JSON frame shapes the SSE watcher does
    (``update``/``waiting``/``error``/``heartbeat``), polling the watched file's
    mtime and pushing a fresh ``update`` only when it changes. Being a WebSocket,
    the client can also *send* control messages back over the same connection
    (each a JSON object on a text frame):

    - ``{cmd: "refresh"}`` — force an immediate re-read + ``update`` even if the
      file's mtime hasn't changed.
    - ``{cmd: "set_interval", interval_ms: N}`` — change the poll cadence live
      (floored at 50ms) without reconnecting.
    - ``{cmd: "set_path", path: "/..."}`` — point the watcher at a different file
      mid-stream (and force an immediate read of it).

    Connection params (query string): ``path``, ``session`` (per-tab ``seq``
    bookkeeping, shared with the SSE watcher), ``interval_ms`` (default 500),
    ``token`` (API key for authentication when API_KEY is set).
    """
    # WebSocket auth: check token query param since headers aren't standard for WS.
    params = websocket.query_params
    if API_KEY:
        ws_token = params.get("token", "")
        if ws_token != API_KEY:
            await websocket.close(code=4003, reason="Invalid API key")
            return
    await websocket.accept()
    session = params.get("session", "default")
    try:
        interval_ms = int(params.get("interval_ms", 500) or 500)
    except ValueError:
        interval_ms = 500
    init_path = params.get("path", "").strip()
    if init_path:
        try:
            _validate_path(init_path)
        except HTTPException:
            await websocket.send_json({"type": "error", "detail": "Path not within allowed directories"})
            await websocket.close()
            return
    ctrl = {
        "path": init_path,
        "interval": max(interval_ms, 50) / 1000,
        "force": False,
        "closed": False,
    }
    sess = _watch_sessions.setdefault(session, {"seq": 0, "last_mtime": None})

    async def receiver():
        """Apply client control messages until the socket closes."""
        try:
            while True:
                raw = await websocket.receive_text()
                try:
                    cmd = json.loads(raw)
                except (json.JSONDecodeError, TypeError):
                    continue
                action = cmd.get("cmd") if isinstance(cmd, dict) else None
                if action == "refresh":
                    ctrl["force"] = True
                elif action == "set_interval":
                    try:
                        ctrl["interval"] = max(int(cmd["interval_ms"]), 50) / 1000
                    except (KeyError, TypeError, ValueError):
                        pass
                elif action == "set_path":
                    new_path = str(cmd.get("path", "")).strip()
                    try:
                        _validate_path(new_path)
                        ctrl["path"] = new_path
                        ctrl["force"] = True
                    except HTTPException:
                        pass  # silently reject invalid paths
        except WebSocketDisconnect:
            ctrl["closed"] = True

    recv_task = asyncio.create_task(receiver())
    last_mtime = None
    last_path = None
    try:
        while not ctrl["closed"]:
            path = ctrl["path"]
            if path != last_path:
                # A live set_path resets the mtime so the new file reads fresh.
                last_mtime = None
                last_path = path
            if not path:
                event = {"type": "waiting", "path": ""}
            else:
                try:
                    event, last_mtime = _watch_event(
                        _validate_path(path), sess, last_mtime, ctrl["force"]
                    )
                except Exception as e:  # never let a transient FS error kill the loop
                    event = {"type": "error", "detail": str(e)}
                ctrl["force"] = False
            await websocket.send_json(event)
            await asyncio.sleep(ctrl["interval"])
    except (WebSocketDisconnect, RuntimeError):
        # Client went away mid-send; fall through to cleanup.
        pass
    finally:
        ctrl["closed"] = True
        recv_task.cancel()


def _token_list(ids: "list | None", text: str, tok: "Tokenizer") -> list[dict]:
    """Render [{id, text}] chips from cached ids, or encode ``text`` if absent."""
    if not isinstance(ids, list):
        return tokenize(text, tok)
    return [{"id": i if isinstance(i, int) else -1,
             "text": tok.piece(i) if isinstance(i, int) else str(i)} for i in ids]


@app.get("/api/message/{index}")
def get_message(index: int, session: "Session" = Depends(get_session),
                _auth: None = Depends(_verify_api_key)):
    _messages = session.messages
    if not _messages:
        raise HTTPException(400, "No state loaded")
    if index < 0 or index >= len(_messages):
        raise HTTPException(404, f"No message at index {index}")
    msg = _messages[index]
    return {**msg, "token_list": _token_list(msg.get("ids"), msg["text"], session.tok)}


class RetokenizeRequest(BaseModel):
    """Re-tokenize one loaded message after an in-place text edit.

    ``new_text`` is the edited replacement for message ``index``'s text. The
    backend splices it against the message's existing token ids so only the
    changed span is re-encoded (see `partial_retokenize`), updates the session's
    token total + downstream start offsets, and returns the new per-token chips
    plus how much of the old encoding was reused.
    """
    index: int
    new_text: str


@app.post("/api/retokenize")
def retokenize_message(req: RetokenizeRequest,
                       session: "Session" = Depends(get_session),
                       _auth: None = Depends(_verify_api_key)):
    _messages = session.messages
    if not _messages:
        raise HTTPException(400, "No state loaded")
    if req.index < 0 or req.index >= len(_messages):
        raise HTTPException(404, f"No message at index {req.index}")

    tok = session.tok
    msg = _messages[req.index]
    old_text = msg.get("text", "")
    old_ids = msg.get("ids")
    if not isinstance(old_ids, list):
        old_ids = list(tok.encode(old_text))

    new_ids, stats = partial_retokenize(old_text, old_ids, req.new_text, tok)
    new_n = len(new_ids)
    old_n = msg.get("tokens", len(old_ids))

    # Update the edited message in place: text, ids, count, and previews.
    msg.update({
        "text": req.new_text, "ids": new_ids, "tokens": new_n,
        "delta": new_n, "preview": req.new_text[:200],
        "char_count": len(req.new_text), "estimated": True,
    })
    # Recompute running start offsets so every downstream message stays aligned.
    running = 0
    totals: dict[str, int] = {}
    for m in _messages:
        m["start"] = running
        running += m["tokens"]
        totals[m["category"]] = totals.get(m["category"], 0) + m["tokens"]
    # Keep the per-position snapshot in step so a later reload diffs against the
    # edit, not the pre-edit text.
    snap = session.prev_tokens.get(tok.name)
    if isinstance(snap, list) and req.index < len(snap):
        snap[req.index] = (req.new_text, new_ids)

    window = (session.state or {}).get("context_window_tokens", 128_000)
    return {
        "index": req.index,
        "tokens": new_n,
        "token_delta": new_n - old_n,
        "used_tokens": running,
        "free_tokens": max(window - running, 0),
        "pct_used": round(100 * running / window, 2) if window else 0,
        "totals_by_category": totals,
        "reused_tokens": stats["reused"],
        "retokenized_tokens": stats["retokenized"],
        "partial": not stats["fell_back"],
        "token_list": _token_list(new_ids, req.new_text, tok),
    }


# ---------------------------------------------------------------------------
# Compare two selected message ranges within the loaded conversation
# ---------------------------------------------------------------------------

class RangeCompareRequest(BaseModel):
    """Compare two spans of messages within the currently-loaded state.

    Each span is an inclusive ``[start, end]`` pair of message indices into the
    loaded conversation. Where ``/api/diff`` compares two whole runs and
    ``/api/branch_compare`` two forked continuations, this slices *one* loaded
    conversation into two arbitrary windows so the user can ask, e.g., "how does
    the cost of the planning phase compare to the execution phase?".
    """
    a_start: int
    a_end: int
    b_start: int
    b_end: int
    label_a: str = "Range A"
    label_b: str = "Range B"


def _range_stats(messages: list[dict], start: int, end: int, used: int, window: int) -> dict:
    """Token breakdown for the inclusive message span ``[start, end]``.

    Operates on the given session's ``messages`` (summary entries carry
    ``tokens``/``category``). ``used`` is the whole conversation's token total and
    ``window`` the context size, so each span can report its share of both.
    """
    span = messages[start:end + 1]
    totals: dict[str, int] = {}
    for m in span:
        totals[m["category"]] = totals.get(m["category"], 0) + m["tokens"]
    token_sum = sum(m["tokens"] for m in span)
    count = len(span)
    return {
        "start": start,
        "end": end,
        "message_count": count,
        "token_sum": token_sum,
        "avg_tokens": round(token_sum / count, 1) if count else 0,
        "pct_of_window": round(100 * token_sum / window, 2) if window else 0,
        "pct_of_used": round(100 * token_sum / used, 2) if used else 0,
        "totals_by_category": totals,
        "messages": [
            {
                "index": m["index"],
                "role": m["role"],
                "category": m["category"],
                "tool_name": m.get("tool_name"),
                "tokens": m["tokens"],
                "preview": m["preview"],
            }
            for m in span
        ],
    }


@app.post("/api/range_compare")
def range_compare(req: RangeCompareRequest,
                  session: "Session" = Depends(get_session),
                  _auth: None = Depends(_verify_api_key)):
    """Compare two selected spans of the loaded conversation side by side.

    Returns each span's per-category token totals, token sum, message count, and
    share of the window/total, plus a per-category delta (B − A) and the count of
    overlapping indices (so the UI can warn when the two spans intersect).
    """
    _state, _messages = session.state, session.messages
    if not _messages:
        raise HTTPException(400, "No state loaded")

    n = len(_messages)
    window = _state.get("context_window_tokens", 128_000)
    used = sum(m["tokens"] for m in _messages)

    def normalize(start: int, end: int) -> tuple[int, int]:
        # Tolerate inverted ranges (end < start) by swapping, then clamp into
        # bounds rather than 400-ing on a slightly-off slider — the panel drives
        # this on every drag.
        lo, hi = (start, end) if start <= end else (end, start)
        lo = max(0, min(lo, n - 1))
        hi = max(0, min(hi, n - 1))
        return lo, hi

    a_start, a_end = normalize(req.a_start, req.a_end)
    b_start, b_end = normalize(req.b_start, req.b_end)

    a = _range_stats(_messages, a_start, a_end, used, window)
    b = _range_stats(_messages, b_start, b_end, used, window)

    all_cats = sorted(set(a["totals_by_category"]) | set(b["totals_by_category"]))
    delta_by_category = {
        cat: b["totals_by_category"].get(cat, 0) - a["totals_by_category"].get(cat, 0)
        for cat in all_cats
    }
    overlap = len(
        set(range(a_start, a_end + 1)) & set(range(b_start, b_end + 1))
    )
    return {
        "context_window_tokens": window,
        "used_tokens": used,
        "total_messages": n,
        "a": {**a, "label": req.label_a},
        "b": {**b, "label": req.label_b},
        "delta_by_category": delta_by_category,
        "token_delta": b["token_sum"] - a["token_sum"],
        "message_count_delta": b["message_count"] - a["message_count"],
        "overlap_count": overlap,
    }


# ---------------------------------------------------------------------------
# Diff two state.json files side by side
# ---------------------------------------------------------------------------

class DiffRequest(BaseModel):
    path_a: str | None = None
    path_b: str | None = None
    content_a: str | None = None
    content_b: str | None = None
    label_a: str = "A"
    label_b: str = "B"


def _system_prompt_text(raw: dict) -> str:
    """The concatenated content of every system message in a state file.

    Most runs carry a single system message, but multi-part system prompts (a
    base persona + appended tool instructions, say) are joined in order with a
    blank line so the diff sees one coherent block.
    """
    parts = [
        m.get("content", "") or ""
        for m in (raw.get("messages") or [])
        if isinstance(m, dict) and m.get("role") == "system"
    ]
    return "\n\n".join(p for p in parts if p)


# Split into words *and* the whitespace between them so the reassembled diff is
# byte-for-byte the original text — whitespace-only changes (a re-wrap) still
# show up, and rendering can just concatenate segment texts.
_WORD_RE = re.compile(r"\S+|\s+")


def _system_prompt_diff(text_a: str, text_b: str, tok: "Tokenizer") -> dict:
    """Word-level diff of two system prompts plus the token cost of the change.

    Returns ``segments`` — an ordered list of ``{type, text, tokens}`` where
    ``type`` is ``equal`` | ``insert`` | ``delete`` — so the UI can render an
    inline highlighted diff. ``tokens`` on insert/delete segments is that span's
    standalone token count (its contribution to context cost); equal segments
    carry 0 to keep the payload light. Also returns each side's total system-
    prompt token count and the added/removed/net token deltas, so the cost of
    every added instruction is auditable.

    ``tok`` is the tokenizer resolved for side B's model — the one whose budget a
    newly-added instruction actually spends.
    """
    words_a = _WORD_RE.findall(text_a)
    words_b = _WORD_RE.findall(text_b)
    sm = difflib.SequenceMatcher(a=words_a, b=words_b, autojunk=False)

    segments: list[dict] = []
    added_tokens = 0
    removed_tokens = 0

    def _emit(kind: str, text: str) -> None:
        nonlocal added_tokens, removed_tokens
        if not text:
            return
        n = count_tokens(text, tok) if kind != "equal" else 0
        if kind == "insert":
            added_tokens += n
        elif kind == "delete":
            removed_tokens += n
        segments.append({"type": kind, "text": text, "tokens": n})

    for op, i1, i2, j1, j2 in sm.get_opcodes():
        if op == "equal":
            _emit("equal", "".join(words_a[i1:i2]))
        elif op == "delete":
            _emit("delete", "".join(words_a[i1:i2]))
        elif op == "insert":
            _emit("insert", "".join(words_b[j1:j2]))
        elif op == "replace":
            _emit("delete", "".join(words_a[i1:i2]))
            _emit("insert", "".join(words_b[j1:j2]))

    tokens_a = count_tokens(text_a, tok) if text_a else 0
    tokens_b = count_tokens(text_b, tok) if text_b else 0
    return {
        "segments": segments,
        "tokens_a": tokens_a,
        "tokens_b": tokens_b,
        "added_tokens": added_tokens,
        "removed_tokens": removed_tokens,
        "net_token_delta": tokens_b - tokens_a,
        "changed": text_a != text_b,
        "tokenizer": tok.name,
        "tokenizer_approximate": tok.approximate,
    }


def _diff_entry(side: str, summary: dict, i: int) -> dict:
    """Pull the presentation fields for one side's message out of its summary."""
    m = summary["messages"][i]
    return {
        f"index_{side}": m["index"],
        "role": m["role"],
        "category": m["category"],
        "tool_name": m.get("tool_name"),
        f"tokens_{side}": m["tokens"],
        "preview": m["preview"],
        f"estimated_{side}": m.get("estimated", False),
    }


def _message_diff(raw_a: dict, raw_b: dict, sum_a: dict, sum_b: dict) -> dict:
    """Align two runs message by message and report what changed and what it cost.

    Messages are matched on identity (role + content + tool calls), so a run that
    simply continued shows its shared prefix as ``equal`` and only the new turns
    as ``added`` — and a compaction shows the replaced turns as ``removed`` with
    the summary that replaced them as ``added``. A replaced pair whose roles match
    is reported as ``changed`` (with both token counts and the delta) rather than
    as an unrelated removal and addition, because that is what editing a prompt
    or a tool result actually looks like.

    ``by_category`` totals the added and removed tokens per category, so "what did
    compaction remove" is answerable in one glance rather than by subtracting two
    totals that happen to net out.
    """
    keys_a = [_msg_identity(m) for m in (raw_a.get("messages") or [])]
    keys_b = [_msg_identity(m) for m in (raw_b.get("messages") or [])]
    sm = difflib.SequenceMatcher(a=keys_a, b=keys_b, autojunk=False)

    entries: list[dict] = []
    by_cat: dict[str, dict[str, int]] = {}
    counts = {"equal": 0, "added": 0, "removed": 0, "changed": 0}

    def bump(cat: str, field: str, n: int) -> None:
        slot = by_cat.setdefault(cat, {"added": 0, "removed": 0, "net": 0})
        slot[field] += n
        slot["net"] = slot["added"] - slot["removed"]

    def add(i: int) -> None:
        e = {"op": "added", "index_a": None, **_diff_entry("b", sum_b, i), "tokens_a": 0}
        e["delta"] = e["tokens_b"]
        entries.append(e)
        counts["added"] += 1
        bump(e["category"], "added", e["tokens_b"])

    def remove(i: int) -> None:
        e = {"op": "removed", "index_b": None, **_diff_entry("a", sum_a, i), "tokens_b": 0}
        e["delta"] = -e["tokens_a"]
        entries.append(e)
        counts["removed"] += 1
        bump(e["category"], "removed", e["tokens_a"])

    def change(i: int, j: int) -> None:
        ea = _diff_entry("a", sum_a, i)
        eb = _diff_entry("b", sum_b, j)
        e = {"op": "changed", **ea, **eb}
        e["delta"] = eb["tokens_b"] - ea["tokens_a"]
        e["preview_a"] = ea["preview"]
        e["preview"] = eb["preview"]
        entries.append(e)
        counts["changed"] += 1
        cat = eb["category"]
        if e["delta"] > 0:
            bump(cat, "added", e["delta"])
        elif e["delta"] < 0:
            bump(cat, "removed", -e["delta"])
        else:
            bump(cat, "added", 0)

    for op, i1, i2, j1, j2 in sm.get_opcodes():
        if op == "equal":
            for off in range(i2 - i1):
                ea = _diff_entry("a", sum_a, i1 + off)
                eb = _diff_entry("b", sum_b, j1 + off)
                entries.append({"op": "equal", **ea, **eb, "delta": 0})
                counts["equal"] += 1
        elif op == "insert":
            for j in range(j1, j2):
                add(j)
        elif op == "delete":
            for i in range(i1, i2):
                remove(i)
        else:  # replace — pair positionally, and call a same-role pair a change
            pairs = min(i2 - i1, j2 - j1)
            paired = 0
            for k in range(pairs):
                i, j = i1 + k, j1 + k
                if sum_a["messages"][i]["role"] == sum_b["messages"][j]["role"]:
                    change(i, j)
                    paired += 1
                else:
                    remove(i)
                    add(j)
            for i in range(i1 + pairs, i2):
                remove(i)
            for j in range(j1 + pairs, j2):
                add(j)

    return {
        "entries": entries,
        "counts": counts,
        "by_category": by_cat,
        "added_tokens": sum(c["added"] for c in by_cat.values()),
        "removed_tokens": sum(c["removed"] for c in by_cat.values()),
    }


@app.post("/api/diff")
@limiter.limit(RATE_LIMIT_HEAVY)
def diff_states(request: Request, req: DiffRequest, _auth: None = Depends(_verify_api_key)):
    """Compare two state.json files and return a side-by-side summary.

    Each side can be supplied either as a server-visible file path or as raw
    JSON text (uploaded from the browser). Returns per-category token totals
    for both runs, a per-category delta (B − A), and the full message list for
    each so the UI can render two stacked context bars.
    """
    def load_raw(path: str | None, content: str | None) -> dict:
        if content:
            try:
                return json.loads(content)
            except json.JSONDecodeError as e:
                raise HTTPException(400, f"Invalid JSON: {e}")
        if path:
            p = _validate_path(path)
            if not p.is_file():
                raise HTTPException(404, f"File not found: {p}")
            try:
                return json.loads(p.read_text())
            except json.JSONDecodeError as e:
                raise HTTPException(400, f"Invalid JSON in {p.name}: {e}")
        raise HTTPException(400, "Provide path_a/path_b or content_a/content_b")

    raw_a = load_raw(req.path_a, req.content_a)
    raw_b = load_raw(req.path_b, req.content_b)
    summary_a, _, _ = _build_summary(raw_a)
    summary_b, _, tok_b = _build_summary(raw_b)

    system_prompt_diff = _system_prompt_diff(
        _system_prompt_text(raw_a), _system_prompt_text(raw_b), tok_b
    )

    all_cats = sorted(
        set(summary_a["totals_by_category"]) | set(summary_b["totals_by_category"])
    )
    delta = {
        cat: summary_b["totals_by_category"].get(cat, 0)
             - summary_a["totals_by_category"].get(cat, 0)
        for cat in all_cats
    }
    return {
        "a": {**summary_a, "label": req.label_a},
        "b": {**summary_b, "label": req.label_b},
        "delta_by_category": delta,
        "used_delta": summary_b["used_tokens"] - summary_a["used_tokens"],
        "system_prompt_diff": system_prompt_diff,
        # Message-level alignment: what was added, removed, or changed, and what
        # each of those cost per category.
        "message_diff": _message_diff(raw_a, raw_b, summary_a, summary_b),
        # The window both bars should be drawn against, so "this run overflowed
        # and that one didn't" is visible as two bars on one scale rather than
        # two bars each normalized to its own width.
        "common_window_tokens": max(
            summary_a["context_window_tokens"], summary_b["context_window_tokens"]
        ),
    }


@app.get("/api/snapshots")
def get_snapshots(session: "Session" = Depends(get_session),
                  _auth: None = Depends(_verify_api_key)):
    """Summarize each snapshot in the loaded export, oldest first.

    An export may carry the message list as it stood at several points in the run
    (see ``snapshots`` in the schema). Summarizing each one lets the UI offer a
    scrubber, so an event that *removes* messages — a compaction — appears as a
    step down in the bar rather than something to be inferred from whatever
    survived. Each entry carries its own totals plus the deltas against the
    previous step, which is where compaction actually shows up.

    Returns ``{snapshots: [], count: 0}`` for an export with no snapshots; the UI
    then simply doesn't offer the scrubber.
    """
    raw = session.state or {}
    snaps = state_snapshots(raw)
    out: list[dict] = []
    prev: dict | None = None
    for i, snap in enumerate(snaps):
        synthetic = {
            "schema_version": state_schema_version(raw),
            "model": raw.get("model", ""),
            "context_window_tokens": state_window(raw),
            "messages": snap["messages"],
        }
        # Carry the export's own tokenizer metadata only when it actually set it,
        # so the synthetic state still satisfies the schema it is validated against.
        for key in ("tokenizer", "counts_exact"):
            if raw.get(key) is not None:
                synthetic[key] = raw[key]
        # Throwaway snapshot store: these are one-shot builds and must not
        # clobber the session's live partial-retokenization state.
        summary, _, _ = _build_summary(synthetic)
        entry = {
            "index": i,
            "label": snap.get("label") or f"Snapshot {i + 1}",
            "timestamp": snap.get("timestamp"),
            "event": snap.get("event") or "message",
            "used_tokens": summary["used_tokens"],
            "free_tokens": summary["free_tokens"],
            "pct_used": summary["pct_used"],
            "message_count": summary["message_count"],
            "totals_by_category": summary["totals_by_category"],
            "counts_exact": summary["counts_exact"],
            "messages": summary["messages"],
        }
        if prev is None:
            entry["used_delta"] = 0
            entry["message_delta"] = 0
            entry["delta_by_category"] = {}
        else:
            entry["used_delta"] = entry["used_tokens"] - prev["used_tokens"]
            entry["message_delta"] = entry["message_count"] - prev["message_count"]
            cats = set(entry["totals_by_category"]) | set(prev["totals_by_category"])
            entry["delta_by_category"] = {
                c: entry["totals_by_category"].get(c, 0) - prev["totals_by_category"].get(c, 0)
                for c in sorted(cats)
            }
        # A step that sheds tokens is a compaction whether or not the exporter
        # labelled it one; say so rather than making the user read the numbers.
        entry["is_compaction"] = (
            entry["event"] == "compaction" or entry["used_delta"] < 0
        )
        out.append(entry)
        prev = entry
    return {
        "count": len(out),
        "context_window_tokens": state_window(raw),
        "model": raw.get("model", "unknown"),
        "snapshots": out,
    }


# ---------------------------------------------------------------------------
# Branch comparison — two alternate continuations of the same conversation
# ---------------------------------------------------------------------------

class BranchCompareRequest(BaseModel):
    """Compare two alternate conversation branches.

    Each branch is a state.json supplied as a server path or uploaded JSON text
    (same convention as ``/api/diff``). The two branches are expected to share a
    common prefix (the history before they forked) and then diverge — this
    endpoint locates the fork point and reports how token usage differs from
    there on.
    """
    path_a: str | None = None
    path_b: str | None = None
    content_a: str | None = None
    content_b: str | None = None
    label_a: str = "Branch A"
    label_b: str = "Branch B"


def _msg_identity(msg: dict) -> str:
    """Stable identity for a raw message, used to align two branches.

    Two messages are "the same turn" when their role, content, and tool calls
    match — that's what makes a shared prefix shared. Positional fields the
    summary adds (index, start, …) are intentionally excluded.
    """
    return json.dumps(
        {
            "role": msg.get("role"),
            "content": msg.get("content"),
            "tool_calls": msg.get("tool_calls"),
            "tool_name": msg.get("tool_name"),
        },
        sort_keys=True,
        ensure_ascii=False,
    )


def _branch_tail_stats(messages: list[dict], start: int, window: int) -> dict:
    """Token stats for the divergent tail of a branch (messages[start:]).

    ``messages`` are summary entries (carry ``tokens``/``category``). Returns the
    tail's per-category totals, token sum, and its share of the window, plus the
    tail entries themselves so the UI can render each branch's divergent path.
    """
    tail = messages[start:]
    totals: dict[str, int] = {}
    for m in tail:
        totals[m["category"]] = totals.get(m["category"], 0) + m["tokens"]
    tail_tokens = sum(m["tokens"] for m in tail)
    return {
        "divergent_message_count": len(tail),
        "divergent_tokens": tail_tokens,
        "divergent_pct_of_window": round(100 * tail_tokens / window, 2) if window else 0,
        "totals_by_category": totals,
        "messages": tail,
    }


@app.post("/api/branch_compare")
@limiter.limit(RATE_LIMIT_HEAVY)
def branch_compare(request: Request, req: BranchCompareRequest, _auth: None = Depends(_verify_api_key)):
    """Compare two alternate conversation branches and locate where they diverge.

    Walks both branches from the start, matching messages by identity (role +
    content + tool calls), to find the shared prefix and the first message where
    they fork. Returns the shared-prefix token cost (paid by both branches), and
    for each branch the divergent tail's token usage broken down by category — so
    you can see which continuation costs more context, and exactly which turn the
    extra cost starts at.
    """
    def load_raw(path: str | None, content: str | None) -> dict:
        if content:
            try:
                return json.loads(content)
            except json.JSONDecodeError as e:
                raise HTTPException(400, f"Invalid JSON: {e}")
        if path:
            p = _validate_path(path)
            if not p.is_file():
                raise HTTPException(404, f"File not found: {p}")
            try:
                return json.loads(p.read_text())
            except json.JSONDecodeError as e:
                raise HTTPException(400, f"Invalid JSON in {p.name}: {e}")
        raise HTTPException(400, "Provide path_a/path_b or content_a/content_b")

    raw_a = load_raw(req.path_a, req.content_a)
    raw_b = load_raw(req.path_b, req.content_b)
    summary_a, full_a, _ = _build_summary(raw_a)
    summary_b, full_b, _ = _build_summary(raw_b)

    # Find the divergence point: the first index where the aligned messages stop
    # matching (or the end of the shorter branch). Everything before it is the
    # shared prefix both branches paid for.
    msgs_a = raw_a["messages"]
    msgs_b = raw_b["messages"]
    divergence = 0
    limit = min(len(msgs_a), len(msgs_b))
    while divergence < limit and _msg_identity(msgs_a[divergence]) == _msg_identity(msgs_b[divergence]):
        divergence += 1

    # Shared-prefix token cost. The prefix is identical, so either branch's
    # per-message counts give the same total under the same tokenizer; we use A's.
    shared_msgs = summary_a["messages"][:divergence]
    shared_totals: dict[str, int] = {}
    for m in shared_msgs:
        shared_totals[m["category"]] = shared_totals.get(m["category"], 0) + m["tokens"]
    shared_tokens = sum(m["tokens"] for m in shared_msgs)

    window = summary_a["context_window_tokens"]
    tail_a = _branch_tail_stats(summary_a["messages"], divergence, window)
    tail_b = _branch_tail_stats(summary_b["messages"], divergence, window)

    # Per-category delta of the divergent tails (B − A): where the branches'
    # extra context actually differs.
    all_cats = sorted(set(tail_a["totals_by_category"]) | set(tail_b["totals_by_category"]))
    divergent_delta = {
        cat: tail_b["totals_by_category"].get(cat, 0) - tail_a["totals_by_category"].get(cat, 0)
        for cat in all_cats
    }

    fully_shared = divergence == len(msgs_a) == len(msgs_b)
    return {
        "label_a": req.label_a,
        "label_b": req.label_b,
        "a": {
            "label": req.label_a,
            "model": summary_a["model"],
            "tokenizer": summary_a["tokenizer"],
            "tokenizer_approximate": summary_a["tokenizer_approximate"],
            "context_window_tokens": window,
            "used_tokens": summary_a["used_tokens"],
            "pct_used": summary_a["pct_used"],
            "message_count": len(msgs_a),
            **tail_a,
        },
        "b": {
            "label": req.label_b,
            "model": summary_b["model"],
            "tokenizer": summary_b["tokenizer"],
            "tokenizer_approximate": summary_b["tokenizer_approximate"],
            "context_window_tokens": window,
            "used_tokens": summary_b["used_tokens"],
            "pct_used": summary_b["pct_used"],
            "message_count": len(msgs_b),
            **tail_b,
        },
        "divergence_index": divergence,
        "shared_prefix_count": divergence,
        "shared_tokens": shared_tokens,
        "shared_pct_of_window": round(100 * shared_tokens / window, 2) if window else 0,
        "shared_totals_by_category": shared_totals,
        "shared_messages": shared_msgs,
        "fully_shared": fully_shared,
        "divergent_delta_by_category": divergent_delta,
        "divergent_token_delta": tail_b["divergent_tokens"] - tail_a["divergent_tokens"],
    }


# ---------------------------------------------------------------------------
# Multi-model comparison — same conversation, different models side by side
# ---------------------------------------------------------------------------

class CompareModelsRequest(BaseModel):
    """One conversation, compared across several models.

    Supply the conversation as a server path or uploaded JSON text (same as the
    other endpoints). ``models`` is the list of model names to compare; when
    omitted a default lineup spanning the tokenizer families is used. Each
    model's own published context window is used unless ``window_override`` is
    set, which pins every model to the same window so the comparison isolates
    tokenizer differences from window-size differences.
    """
    path: str | None = None
    content: str | None = None
    models: list[str] | None = None
    window_override: int | None = None
    # Model name to measure every other model against. When omitted (or not one
    # of the compared models) the most token-efficient model in the lineup is
    # used, so every delta is "how many more tokens this model spends on the same
    # text". Lets the UI answer e.g. "gpt-4 (cl100k) costs +12% vs gpt-4o (o200k)".
    baseline: str | None = None


def _summarize_for_model(messages: list[dict], model: str, window: int) -> dict:
    """Token breakdown of one already-validated message list under one model.

    Re-tokenizes the conversation with ``model``'s resolved tokenizer (counts are
    content-hash cached per tokenizer, so shared text across models isn't
    re-encoded) and sizes it against ``window``.
    """
    tok = resolve_tokenizer(model)
    totals: dict[str, int] = {}
    used = 0
    for msg in messages:
        n = count_tokens(message_text(msg), tok)
        cat = categorize(msg)
        totals[cat] = totals.get(cat, 0) + n
        used += n
    return {
        "model": model,
        "tokenizer": tok.name,
        "tokenizer_approximate": tok.approximate,
        "context_window_tokens": window,
        "used_tokens": used,
        "free_tokens": max(window - used, 0),
        "pct_used": round(100 * used / window, 2) if window else 0,
        "fits": used <= window,
        "overflow_tokens": max(used - window, 0),
        "totals_by_category": totals,
    }


@app.post("/api/compare_models")
@limiter.limit(RATE_LIMIT_HEAVY)
def compare_models(request: Request, req: CompareModelsRequest, _auth: None = Depends(_verify_api_key)):
    """Compare how one conversation occupies the context window across models.

    Unlike ``/api/diff`` (two different runs), this holds the conversation fixed
    and varies the model, so you can see how the same history tokenizes and fits
    under each candidate — e.g. fits comfortably in a 1M Gemini window but
    overflows an 8k gpt-4. Returns one summary per model plus the union of
    categories seen, ordered by token usage (lightest first).
    """
    if req.content:
        try:
            raw = json.loads(req.content)
        except json.JSONDecodeError as e:
            raise HTTPException(400, f"Invalid JSON: {e}")
    elif req.path:
        p = _validate_path(req.path)
        if not p.is_file():
            raise HTTPException(404, f"File not found: {p}")
        try:
            raw = json.loads(p.read_text())
        except json.JSONDecodeError as e:
            raise HTTPException(400, f"Invalid JSON in {p.name}: {e}")
    else:
        raise HTTPException(400, "Provide path or content")

    if not isinstance(raw, dict) or "messages" not in raw:
        raise HTTPException(400, "state.json must be a JSON object with a 'messages' key")
    validate_messages(raw["messages"])
    messages = raw["messages"]

    models = [m.strip() for m in (req.models or _DEFAULT_COMPARE_MODELS) if m and m.strip()]
    # De-duplicate while preserving order so a repeated name isn't computed twice.
    seen: set[str] = set()
    models = [m for m in models if not (m in seen or seen.add(m))]
    if not models:
        raise HTTPException(400, "No models to compare")

    results = [
        _summarize_for_model(
            messages,
            model,
            req.window_override if req.window_override else default_context_window(model),
        )
        for model in models
    ]
    results.sort(key=lambda r: r["used_tokens"])

    # Pick the baseline every model is measured against. Honour an explicit
    # request when it names one of the compared models; otherwise prefer the
    # lightest model with an *exact* tokenizer, so the denominator stays on a
    # trustworthy scale. Only when every model is approximate (no exact
    # tokenizer in the lineup) do we fall back to the overall lightest. This
    # avoids anchoring deltas on a Claude/Gemini count that cl100k undercounts.
    baseline = next((r for r in results if r["model"] == req.baseline), None)
    if baseline is None:
        baseline = next(
            (r for r in results if not r["tokenizer_approximate"]),
            results[0],
        )
    baseline_used = baseline["used_tokens"]
    for r in results:
        delta = r["used_tokens"] - baseline_used
        r["delta_vs_baseline"] = delta
        r["pct_vs_baseline"] = round(100 * delta / baseline_used, 1) if baseline_used else 0
        r["is_baseline"] = r["model"] == baseline["model"]
        # A delta is only directly comparable when this model and the baseline
        # share tokenizer fidelity. A delta that crosses the exact/approximate
        # boundary mixes scales (e.g. o200k-exact vs cl100k-approx) and must be
        # rendered as an estimate, not a fact.
        r["delta_comparable"] = r["tokenizer_approximate"] == baseline["tokenizer_approximate"]

    any_approx = any(r["tokenizer_approximate"] for r in results)
    any_exact = any(not r["tokenizer_approximate"] for r in results)
    categories = sorted({cat for r in results for cat in r["totals_by_category"]})
    return {
        "source_model": raw.get("model", "unknown"),
        "message_count": len(messages),
        "window_override": req.window_override,
        "baseline_model": baseline["model"],
        "baseline_used_tokens": baseline_used,
        # True when the lineup mixes exact and approximate tokenizers, so the
        # cross-fidelity deltas measure tokenizer accuracy as much as model
        # efficiency. The UI uses this to warn and to dash the affected rows.
        "comparison_mixes_approximate": any_approx and any_exact,
        "approximate_models": [r["model"] for r in results if r["tokenizer_approximate"]],
        "categories": categories,
        "models": results,
    }


# ---------------------------------------------------------------------------
# Markdown export — turn the loaded context window into a compact transcript
# ---------------------------------------------------------------------------

# Human-readable category labels, mirroring CATEGORY_META in the frontend's
# shared.js so the exported transcript reads the same as the on-screen legend.
_MD_CATEGORY_LABELS = {
    "system": "System prompt",
    "human": "Human",
    "ai": "AI response",
    "tool_call": "AI tool call",
    "tool_result": "Tool result",
    "summary": "Summary block",
    "other": "Other",
}


def _md_fence(text: str) -> str:
    """A backtick fence guaranteed longer than any run of backticks in ``text``.

    Keeps a message that itself contains code fences from prematurely closing the
    block it's quoted in.
    """
    longest = run = 0
    for ch in text:
        if ch == "`":
            run += 1
            longest = max(longest, run)
        else:
            run = 0
    return "`" * max(3, longest + 1)


def _truncate(text: str, max_chars: int | None) -> tuple[str, bool]:
    """Trim ``text`` to ``max_chars`` (None = no limit), flagging if it was cut."""
    if max_chars is None or len(text) <= max_chars:
        return text, False
    return text[:max_chars].rstrip() + " …", True


def _slug(text: str) -> str:
    """Filesystem-safe slug for the download filename."""
    keep = [c if c.isalnum() else "-" for c in (text or "").lower()]
    return "".join(keep).strip("-") or "model"


def _render_markdown(full_messages: list[dict], summary: dict,
                     max_chars: int | None = 1200) -> str:
    """Render a loaded context window as a compact markdown transcript.

    Leads with a stats block (model, tokenizer, window usage) and a per-category
    token table, then one section per message carrying its full text (fenced) and
    token count. ``max_chars`` truncates long messages so the transcript stays
    skimmable; pass ``None`` for the verbatim history.
    """
    used = summary["used_tokens"]
    window = summary["context_window_tokens"]
    lines: list[str] = ["# Context Window Transcript", ""]

    approx = "  _(approximate)_" if summary["tokenizer_approximate"] else ""
    lines.append(f"- **Model:** {summary['model']}")
    lines.append(f"- **Tokenizer:** {summary['tokenizer']}{approx}")
    lines.append(f"- **Context window:** {window:,} tokens")
    lines.append(f"- **Used:** {used:,} tokens ({summary['pct_used']}%)")
    lines.append(f"- **Free:** {summary['free_tokens']:,} tokens")
    lines.append(f"- **Messages:** {len(full_messages)}")
    if summary.get("timestamp"):
        lines.append(f"- **Source timestamp:** {summary['timestamp']}")
    if summary.get("tools"):
        lines.append(f"- **Tools:** {', '.join(summary['tools'])}")
    lines.append(f"- **Exported:** {datetime.now(timezone.utc).isoformat(timespec='seconds')}")
    lines.append("")

    totals = summary["totals_by_category"]
    if totals:
        lines += ["## Token usage by category", "",
                  "| Category | Tokens | % of used |", "| --- | ---: | ---: |"]
        for cat, n in sorted(totals.items(), key=lambda kv: kv[1], reverse=True):
            label = _MD_CATEGORY_LABELS.get(cat, cat)
            pct = round(100 * n / used, 1) if used else 0
            lines.append(f"| {label} | {n:,} | {pct}% |")
        lines.append("")

    lines += ["## Transcript", ""]
    truncated_any = False
    for m in full_messages:
        label = _MD_CATEGORY_LABELS.get(m["category"], m["category"])
        header = f"### {m['index'] + 1} · {label} · {m['tokens']:,} tokens"
        if m.get("tool_name"):
            header += f" · `{m['tool_name']}`"
        lines += [header, ""]
        text = (m["text"] or "").strip()
        if not text:
            lines += ["_(empty)_", ""]
            continue
        body, was_trunc = _truncate(text, max_chars)
        truncated_any = truncated_any or was_trunc
        fence = _md_fence(body)
        lines += [fence, body, fence, ""]

    if truncated_any:
        lines += [f"_Long messages truncated to {max_chars:,} characters for "
                  f"compactness._", ""]

    return "\n".join(lines).rstrip() + "\n"


class ExportMarkdownRequest(BaseModel):
    """Options for the markdown export of the currently-loaded state.

    ``max_chars_per_message`` truncates each message's text to keep the
    transcript compact; ``0`` or ``null`` exports the full text verbatim.
    """
    max_chars_per_message: int | None = 1200


@app.post("/api/export_markdown")
def export_markdown(req: ExportMarkdownRequest,
                    session: "Session" = Depends(get_session),
                    _auth: None = Depends(_verify_api_key)):
    """Export the loaded context window as a compact markdown transcript.

    Operates on whatever's currently loaded (via ``/api/load`` or the file
    upload). Returns the rendered markdown plus a suggested download filename.
    """
    if not session.messages:
        raise HTTPException(400, "No state loaded")
    summary, full_messages, _ = _build_summary(session.state)
    max_chars = req.max_chars_per_message or None  # 0 -> full text
    md = _render_markdown(full_messages, summary, max_chars=max_chars)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    filename = f"context-{_slug(summary['model'])}-{stamp}.md"
    return {"markdown": md, "filename": filename}


# ---------------------------------------------------------------------------
# Linear / Jira "File as bug" — prefilled issue-creation deep links
# ---------------------------------------------------------------------------

def _bug_title(m: dict, summary: dict) -> str:
    """Concise ticket summary line for one message."""
    role = m.get("role") or m.get("category") or "message"
    tool = f" {m['tool_name']}" if m.get("tool_name") else ""
    return (f"Runaway context: message #{m['index']} ({role}{tool}) — "
            f"{m['tokens']:,} tokens / {summary['model']}")


def _bug_body(m: dict, summary: dict, max_chars: int | None) -> str:
    """Markdown ticket body: the message text plus the token/fill stats that make
    a context regression actionable on a sprint board."""
    window = summary["context_window_tokens"]
    start = m.get("start", 0)
    fill_after = start + m["tokens"]
    pct_after = round(100 * fill_after / window, 2) if window else 0
    pct_msg = round(100 * m["tokens"] / window, 2) if window else 0
    approx = " _(approximate)_" if summary["tokenizer_approximate"] else ""
    est = " — token count estimated by the local tokenizer (not in the state file)" \
        if m.get("estimated") else ""

    lines = [
        "**Context-window regression filed from the Context Visualizer.**",
        "",
        f"- **Message:** #{m['index']} · {m.get('role') or '—'}"
        f" · {_MD_CATEGORY_LABELS.get(m['category'], m['category'])}"
        + (f" · `{m['tool_name']}`" if m.get("tool_name") else ""),
        f"- **Tokens in this message:** {m['tokens']:,} ({pct_msg}% of the window){est}",
        f"- **Context fill at this point:** {fill_after:,} / {window:,} tokens "
        f"({pct_after}% full after this message)",
        f"- **Total used:** {summary['used_tokens']:,} / {window:,} "
        f"({summary['pct_used']}%) across {summary['message_count']} messages",
        f"- **Model:** {summary['model']}",
        f"- **Tokenizer:** {summary['tokenizer']}{approx}",
    ]
    if summary.get("timestamp"):
        lines.append(f"- **Source timestamp:** {summary['timestamp']}")
    lines += ["", "### Message text", ""]

    text = (m.get("text") or "").strip()
    if not text:
        lines.append("_(empty)_")
    else:
        body, was_trunc = _truncate(text, max_chars)
        fence = _md_fence(body)
        lines += [fence, body, fence]
        if was_trunc:
            lines += ["", f"_Truncated to {max_chars:,} characters._"]
    return "\n".join(lines)


def _linear_url(title: str, body: str) -> str | None:
    """Prefilled Linear new-issue deep link, or None if Linear isn't configured.

    Linear's new-issue route accepts ``title`` and ``description`` query params.
    A full ``LINEAR_NEW_ISSUE_URL`` template (with its own path) overrides the
    workspace/team-derived default.
    """
    qs = urllib.parse.urlencode({"title": title, "description": body})
    if LINEAR_NEW_ISSUE_URL:
        base = LINEAR_NEW_ISSUE_URL
    elif LINEAR_WORKSPACE and LINEAR_TEAM:
        base = f"https://linear.app/{LINEAR_WORKSPACE}/team/{LINEAR_TEAM}/new"
    elif LINEAR_WORKSPACE:
        base = f"https://linear.app/{LINEAR_WORKSPACE}/new"
    else:
        return None
    sep = "&" if "?" in base else "?"
    return f"{base}{sep}{qs}"


def _jira_url(title: str, body: str) -> str | None:
    """Prefilled Jira new-issue deep link, or None if Jira isn't configured.

    Uses Jira's classic ``CreateIssueDetails!init.jspa`` prefill endpoint with
    ``summary`` and ``description``; ``JIRA_NEW_ISSUE_URL`` overrides the base.
    """
    if JIRA_NEW_ISSUE_URL:
        base = JIRA_NEW_ISSUE_URL
        params = {"summary": title, "description": body}
    elif JIRA_SITE and JIRA_PROJECT_ID:
        base = (f"https://{JIRA_SITE}.atlassian.net/secure/"
                "CreateIssueDetails!init.jspa")
        params = {"pid": JIRA_PROJECT_ID, "issuetype": JIRA_ISSUETYPE_ID,
                  "summary": title, "description": body}
    else:
        return None
    qs = urllib.parse.urlencode(params)
    sep = "&" if "?" in base else "?"
    return f"{base}{sep}{qs}"


class FileAsBugRequest(BaseModel):
    """Options for the "File as bug" ticket builder.

    ``index`` selects the message in the currently-loaded state.
    ``max_chars`` truncates the quoted message text so the deep-link URL stays
    within practical length limits; ``0``/``null`` quotes it verbatim.
    """
    index: int
    max_chars: int | None = 4000


@app.post("/api/file_as_bug")
def file_as_bug(req: FileAsBugRequest,
                session: "Session" = Depends(get_session),
                _auth: None = Depends(_verify_api_key)):
    """Build a prefilled Linear/Jira ticket for one message of the loaded state.

    Returns the ticket ``title`` and ``body`` (markdown) plus ready-to-open deep
    links for whichever trackers are configured (server-side env), so a runaway-
    context regression can be logged on a sprint board in one click. No tracker
    API tokens are involved — the links open the tracker's own create-issue form
    prefilled, and the user submits it in their authenticated session.
    """
    if not session.messages:
        raise HTTPException(400, "No state loaded")
    summary, full_messages, _ = _build_summary(session.state)
    if req.index < 0 or req.index >= len(full_messages):
        raise HTTPException(404, f"No message at index {req.index}")
    m = full_messages[req.index]
    max_chars = req.max_chars or None  # 0 -> verbatim

    title = _bug_title(m, summary)
    body = _bug_body(m, summary, max_chars)
    urls = {"linear": _linear_url(title, body), "jira": _jira_url(title, body)}
    return {
        "title": title,
        "body": body,
        "urls": {k: v for k, v in urls.items() if v},
        "configured": {"linear": urls["linear"] is not None,
                       "jira": urls["jira"] is not None},
    }


# ---------------------------------------------------------------------------
# CSV export — per-message stats as a downloadable spreadsheet
# ---------------------------------------------------------------------------

@app.get("/api/export_csv")
def export_csv(session: "Session" = Depends(get_session),
               _auth: None = Depends(_verify_api_key)):
    """Export the loaded context window as a CSV file.

    One row per message with columns: index, role, category, tool_name,
    tokens, cumulative_tokens, pct_of_used, char_count, preview (first 120
    chars).  Returns the CSV as a plain-text streaming response with an
    appropriate Content-Disposition header.
    """
    _state, _messages = session.state, session.messages
    if not _messages:
        raise HTTPException(400, "No state loaded")

    import csv, io
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow([
        "index", "role", "category", "tool_name",
        "tokens", "cumulative_tokens", "pct_of_used",
        "char_count", "preview",
    ])
    used = sum(m["tokens"] for m in _messages)
    cumulative = 0
    for m in _messages:
        cumulative += m["tokens"]
        pct = round(100 * m["tokens"] / used, 2) if used else 0
        writer.writerow([
            m["index"],
            m.get("role", ""),
            m.get("category", ""),
            m.get("tool_name", "") or "",
            m["tokens"],
            cumulative,
            pct,
            m.get("char_count", len(m.get("text", ""))),
            (m.get("preview") or m.get("text", ""))[:120].replace("\n", " "),
        ])

    csv_text = buf.getvalue()
    model = (_state.get("model") or "model").lower().replace(" ", "-")
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    filename = f"context-{_slug(model)}-{stamp}.csv"

    return StreamingResponse(
        iter([csv_text]),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------------------------------------------------------------------------
# GitHub Gist export — one-click share of the loaded context window
# ---------------------------------------------------------------------------

def _render_gist_summary(full_messages: list[dict], summary: dict) -> str:
    """Render a *sanitised* markdown summary that omits message bodies.

    Same stats block and per-category table as the full transcript, plus a
    per-message table of role/category/tokens — but no message ``text``, so a
    shared Gist never leaks conversation content (prompts, tool output, PII).
    This is the default Gist payload; ``mode="full"`` opts into the raw state.
    """
    used = summary["used_tokens"]
    window = summary["context_window_tokens"]
    approx = "  _(approximate)_" if summary["tokenizer_approximate"] else ""
    lines: list[str] = [
        "# Context Window Summary", "",
        f"- **Model:** {summary['model']}",
        f"- **Tokenizer:** {summary['tokenizer']}{approx}",
        f"- **Context window:** {window:,} tokens",
        f"- **Used:** {used:,} tokens ({summary['pct_used']}%)",
        f"- **Free:** {summary['free_tokens']:,} tokens",
        f"- **Messages:** {len(full_messages)}",
    ]
    if summary.get("timestamp"):
        lines.append(f"- **Source timestamp:** {summary['timestamp']}")
    if summary.get("tools"):
        lines.append(f"- **Tools:** {', '.join(summary['tools'])}")
    lines.append(f"- **Exported:** {datetime.now(timezone.utc).isoformat(timespec='seconds')}")
    lines += ["", "_Message bodies are omitted from this summary; only token "
              "statistics are shared._", ""]

    totals = summary["totals_by_category"]
    if totals:
        lines += ["## Token usage by category", "",
                  "| Category | Tokens | % of used |", "| --- | ---: | ---: |"]
        for cat, n in sorted(totals.items(), key=lambda kv: kv[1], reverse=True):
            label = _MD_CATEGORY_LABELS.get(cat, cat)
            pct = round(100 * n / used, 1) if used else 0
            lines.append(f"| {label} | {n:,} | {pct}% |")
        lines.append("")

    lines += ["## Messages", "",
              "| # | Role | Category | Tokens | % of used |",
              "| ---: | --- | --- | ---: | ---: |"]
    for m in full_messages:
        label = _MD_CATEGORY_LABELS.get(m["category"], m["category"])
        pct = round(100 * m["tokens"] / used, 1) if used else 0
        role = m.get("role") or ""
        lines.append(f"| {m['index'] + 1} | {role} | {label} | {m['tokens']:,} | {pct}% |")
    lines.append("")
    return "\n".join(lines).rstrip() + "\n"


class ExportGistRequest(BaseModel):
    """Options for the GitHub Gist export of the currently-loaded state.

    ``mode`` selects the payload: ``"summary"`` (default) shares a sanitised
    markdown summary with no message bodies; ``"full"`` uploads the raw
    state.json. ``public`` creates a public Gist (default secret/unlisted).
    """
    mode: str = "summary"
    public: bool = False
    description: str | None = None


@app.post("/api/export_gist")
@limiter.limit(RATE_LIMIT_HEAVY)
def export_gist(request: Request, req: ExportGistRequest,
                session: "Session" = Depends(get_session),
                _auth: None = Depends(_verify_api_key)):
    """Create a GitHub Gist from the loaded context window and return its URL.

    The GitHub token is read from the server environment (``GIST_TOKEN`` or
    ``GITHUB_TOKEN``) and never crosses the wire to the browser. Two payloads:
    ``mode="summary"`` (default) shares a sanitised, body-free markdown summary;
    ``mode="full"`` uploads the raw state.json. Returns ``{url, id, mode,
    public, filename}`` — the frontend copies ``url`` to the clipboard.
    """
    if not session.messages:
        raise HTTPException(400, "No state loaded")
    if not GIST_TOKEN:
        raise HTTPException(
            501,
            "Gist export is not configured: set the GIST_TOKEN (or GITHUB_TOKEN) "
            "environment variable to a GitHub token with the 'gist' scope.",
        )
    mode = (req.mode or "summary").lower()
    if mode not in ("summary", "full"):
        raise HTTPException(400, f"mode must be 'summary' or 'full', got {req.mode!r}")

    summary, full_messages, _ = _build_summary(session.state)
    model = summary.get("model", "model")
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    if mode == "full":
        raw = {k: v for k, v in session.state.items() if k != "_loaded_path"}
        content = json.dumps(raw, ensure_ascii=False, indent=2)
        filename = f"context-{_slug(model)}-{stamp}.json"
    else:
        content = _render_gist_summary(full_messages, summary)
        filename = f"context-{_slug(model)}-{stamp}.md"

    description = req.description or (
        f"Context window — {model} · {summary['used_tokens']:,}/"
        f"{summary['context_window_tokens']:,} tokens ({summary['pct_used']}%)"
    )
    payload = {
        "description": description,
        "public": bool(req.public),
        "files": {filename: {"content": content}},
    }

    import httpx
    try:
        resp = httpx.post(
            "https://api.github.com/gists",
            json=payload,
            headers={
                "Authorization": f"Bearer {GIST_TOKEN}",
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            },
            timeout=15.0,
        )
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Could not reach GitHub Gist API: {e}")
    if resp.status_code == 401:
        raise HTTPException(502, "GitHub rejected the token (401) — check GIST_TOKEN has the 'gist' scope.")
    if resp.status_code != 201:
        # Surface GitHub's message but not the token; cap length for the UI.
        detail = (resp.json().get("message") if resp.headers.get("content-type", "").startswith("application/json") else resp.text) or resp.reason_phrase
        raise HTTPException(502, f"GitHub Gist API error ({resp.status_code}): {str(detail)[:200]}")

    body = resp.json()
    url = body.get("html_url")
    audit_log.info("export_gist session=%s mode=%s public=%s id=%s",
                   session.id, mode, bool(req.public), body.get("id"))
    return {
        "url": url,
        "id": body.get("id"),
        "mode": mode,
        "public": bool(req.public),
        "filename": filename,
    }


# ---------------------------------------------------------------------------
# Notion page export — document an agent run in a shared workspace
# ---------------------------------------------------------------------------

def _nt(content: str) -> list[dict]:
    """Wrap plain text as a Notion rich_text array (capped at Notion's 2000-char
    per-rich-text limit)."""
    return [{"type": "text", "text": {"content": (content or "")[:2000]}}]


def _notion_summary_blocks(full_messages: list[dict], summary: dict,
                           max_rows: int = 90) -> list[dict]:
    """Build the Notion block list for an export page: a stats section and a
    per-message summary table (Role · Tokens · Preview).

    Notion caps a page-create ``children`` array at 100 blocks and a table at 100
    rows including the header, so ``max_rows`` is clamped accordingly.
    """
    used = summary["used_tokens"]
    window = summary["context_window_tokens"]
    approx = " (approximate)" if summary["tokenizer_approximate"] else ""

    def bullet(text: str) -> dict:
        return {"type": "bulleted_list_item",
                "bulleted_list_item": {"rich_text": _nt(text)}}

    blocks: list[dict] = [
        {"type": "heading_2", "heading_2": {"rich_text": _nt("Context window summary")}},
        bullet(f"Model: {summary['model']}"),
        bullet(f"Tokenizer: {summary['tokenizer']}{approx}"),
        bullet(f"Context window: {window:,} tokens"),
        bullet(f"Used: {used:,} tokens ({summary['pct_used']}%)"),
        bullet(f"Free: {summary['free_tokens']:,} tokens"),
        bullet(f"Messages: {len(full_messages)}"),
    ]
    if summary.get("tools"):
        blocks.append(bullet(f"Tools: {', '.join(summary['tools'])}"))
    if summary.get("timestamp"):
        blocks.append(bullet(f"Source timestamp: {summary['timestamp']}"))
    blocks.append(bullet(
        f"Exported: {datetime.now(timezone.utc).isoformat(timespec='seconds')}"))

    # Per-message summary table. Notion's table is capped at 100 rows total.
    cap = max(1, min(max_rows, 99))
    header = {"type": "table_row", "table_row": {"cells": [
        _nt("Role"), _nt("Tokens"), _nt("Preview")]}}
    rows = [header]
    for m in full_messages[:cap]:
        preview = " ".join((m.get("preview") or "").split()) or "—"
        role = m.get("role") or _MD_CATEGORY_LABELS.get(m.get("category"), m.get("category") or "")
        rows.append({"type": "table_row", "table_row": {"cells": [
            _nt(role), _nt(f"{m['tokens']:,}"), _nt(preview[:200])]}})

    blocks.append({"type": "heading_2",
                   "heading_2": {"rich_text": _nt("Messages")}})
    blocks.append({"type": "table", "table": {
        "table_width": 3, "has_column_header": True,
        "has_row_header": False, "children": rows}})
    if len(full_messages) > cap:
        blocks.append({"type": "paragraph", "paragraph": {"rich_text": _nt(
            f"… {len(full_messages) - cap} more messages omitted "
            f"(Notion tables are capped at {cap} rows).")}})
    return blocks


def _notion_upload_png(token: str, png_bytes: bytes, filename: str) -> str:
    """Upload a PNG to Notion via the File Upload API and return its
    ``file_upload`` id, ready to attach as an image block. Raises on failure."""
    import httpx
    headers = {"Authorization": f"Bearer {token}", "Notion-Version": NOTION_VERSION}
    create = httpx.post(
        "https://api.notion.com/v1/file_uploads",
        json={"filename": filename, "content_type": "image/png"},
        headers={**headers, "Content-Type": "application/json"},
        timeout=30.0,
    )
    create.raise_for_status()
    fu = create.json()
    send = httpx.post(
        fu["upload_url"],
        files={"file": (filename, png_bytes, "image/png")},
        headers=headers,
        timeout=60.0,
    )
    send.raise_for_status()
    return fu["id"]


class ExportNotionRequest(BaseModel):
    """Options for the Notion page export of the currently-loaded state.

    ``parent_page_id`` overrides the server's default parent page (the
    integration must be shared with it). ``title`` overrides the page title.
    ``image_png_base64`` is the rasterised context-bar screenshot (optionally a
    ``data:image/png;base64,`` data URL) the frontend produces; when present it
    is uploaded and embedded as an image block. ``max_rows`` caps the summary
    table.
    """
    parent_page_id: str | None = None
    title: str | None = None
    image_png_base64: str | None = None
    max_rows: int = 90


@app.post("/api/export_notion")
@limiter.limit(RATE_LIMIT_HEAVY)
def export_notion(request: Request, req: ExportNotionRequest,
                  session: "Session" = Depends(get_session),
                  _auth: None = Depends(_verify_api_key)):
    """Create a Notion page documenting the loaded context window and return its
    URL. Builds a stats section plus a Role/Tokens/Preview summary table, and —
    when a screenshot is supplied — embeds the context-bar image.

    The Notion token is read from the server environment (``NOTION_TOKEN`` or
    ``NOTION_API_KEY``) and never crosses the wire to the browser.
    """
    if not session.messages:
        raise HTTPException(400, "No state loaded")
    if not NOTION_TOKEN:
        raise HTTPException(
            501,
            "Notion export is not configured: set the NOTION_TOKEN (or "
            "NOTION_API_KEY) environment variable to a Notion integration token.",
        )
    parent_id = (req.parent_page_id or NOTION_PARENT_PAGE_ID or "").strip()
    if not parent_id:
        raise HTTPException(
            400,
            "No Notion parent page: pass parent_page_id or set the "
            "NOTION_PARENT_PAGE_ID environment variable to a page the "
            "integration can access.",
        )

    summary, full_messages, _ = _build_summary(session.state)
    model = summary.get("model", "model")
    title = req.title or (
        f"Context window — {model} · {summary['used_tokens']:,}/"
        f"{summary['context_window_tokens']:,} tokens ({summary['pct_used']}%)"
    )
    blocks = _notion_summary_blocks(full_messages, summary, max_rows=req.max_rows)

    # Optional context-bar screenshot, uploaded via Notion's File Upload API.
    # A failure here is non-fatal: we degrade to a note block so the page is
    # still created with the summary table.
    image_note: str | None = None
    if req.image_png_base64:
        import base64
        try:
            raw = req.image_png_base64.split(",", 1)[-1]  # tolerate a data: URL
            png_bytes = base64.b64decode(raw, validate=False)
            stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
            fu_id = _notion_upload_png(
                NOTION_TOKEN, png_bytes, f"context-{_slug(model)}-{stamp}.png")
            blocks.append({"type": "heading_2",
                           "heading_2": {"rich_text": _nt("Context bar")}})
            blocks.append({"type": "image", "image": {
                "type": "file_upload", "file_upload": {"id": fu_id}}})
        except Exception as e:  # noqa: BLE001 — surface but don't fail the export
            image_note = f"Context-bar screenshot could not be attached: {e}"
            blocks.append({"type": "paragraph",
                           "paragraph": {"rich_text": _nt(image_note)}})

    payload = {
        "parent": {"page_id": parent_id},
        "properties": {"title": {"title": _nt(title)}},
        "children": blocks[:100],
    }

    import httpx
    headers = {
        "Authorization": f"Bearer {NOTION_TOKEN}",
        "Notion-Version": NOTION_VERSION,
        "Content-Type": "application/json",
    }
    try:
        resp = httpx.post("https://api.notion.com/v1/pages",
                          json=payload, headers=headers, timeout=30.0)
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Could not reach the Notion API: {e}")
    if resp.status_code == 401:
        raise HTTPException(502, "Notion rejected the token (401) — check NOTION_TOKEN.")
    if resp.status_code not in (200, 201):
        detail = (resp.json().get("message")
                  if resp.headers.get("content-type", "").startswith("application/json")
                  else resp.text) or resp.reason_phrase
        raise HTTPException(502, f"Notion API error ({resp.status_code}): {str(detail)[:200]}")

    body = resp.json()
    url = body.get("url")
    audit_log.info("export_notion session=%s page=%s image=%s",
                   session.id, body.get("id"), bool(req.image_png_base64))
    return {
        "url": url,
        "id": body.get("id"),
        "title": title,
        "image_attached": req.image_png_base64 is not None and image_note is None,
        "image_note": image_note,
    }


# ---------------------------------------------------------------------------
# Slack export — POST a Block Kit "context health" card to an incoming webhook
# ---------------------------------------------------------------------------

class ExportSlackRequest(BaseModel):
    """Slack incoming-webhook target for the context-health share.

    ``webhook_url`` is the team's incoming-webhook URL; it lives in the
    browser's localStorage (never on the server) and is forwarded here so the
    POST is made server-side, sidestepping the CORS restrictions Slack's
    webhook host enforces on browser requests. ``top_n`` caps the heaviest-
    message bullets (default 3).
    """
    webhook_url: str
    top_n: int = 3


def _build_slack_blocks(summary: dict, full_messages: list[dict], top_n: int) -> dict:
    """Format the key context stats as a Slack Block Kit message payload.

    Shows the model, the window-fill percentage (with a severity emoji), and
    the ``top_n`` heaviest messages by token count. No message bodies are sent
    beyond a short, whitespace-collapsed preview so a transcript can be shared
    to a channel without leaking the full conversation.
    """
    model = summary.get("model", "unknown")
    pct = summary.get("pct_used", 0)
    used = summary.get("used_tokens", 0)
    window = summary.get("context_window_tokens", 0)
    # Match the frontend's severity bands (see pctSeverity in App.jsx).
    emoji = "🔴" if pct >= 90 else "🟠" if pct >= 70 else "🟢"

    heaviest = sorted(full_messages, key=lambda m: m.get("tokens", 0), reverse=True)[:max(1, top_n)]
    lines = []
    for rank, m in enumerate(heaviest, 1):
        role = m.get("role") or m.get("category") or "?"
        label = f"{role}/{m['tool_name']}" if m.get("tool_name") else role
        preview = " ".join((m.get("preview") or "").split())[:120] or "—"
        lines.append(
            f"*{rank}.* `#{m.get('index', '?')}` *{label}* — "
            f"{m.get('tokens', 0):,} tok\n    _{preview}_"
        )

    blocks = [
        {"type": "header",
         "text": {"type": "plain_text", "text": f"{emoji} Context health — {model}", "emoji": True}},
        {"type": "section", "fields": [
            {"type": "mrkdwn", "text": f"*Model*\n{model}"},
            {"type": "mrkdwn", "text": f"*Window fill*\n{pct}%"},
            {"type": "mrkdwn", "text": f"*Used*\n{used:,} tok"},
            {"type": "mrkdwn", "text": f"*Window*\n{window:,} tok"},
        ]},
        {"type": "section",
         "text": {"type": "mrkdwn", "text": f"*Top {len(heaviest)} heaviest messages*\n" + "\n".join(lines)}},
        {"type": "context", "elements": [
            {"type": "mrkdwn",
             "text": f"Context Visualizer · {summary.get('message_count', len(full_messages))} messages · "
                     f"shared {datetime.now(timezone.utc).isoformat(timespec='seconds')}"}]},
    ]
    # Fallback text for notifications / clients that don't render blocks.
    fallback = f"{emoji} {model}: context {pct}% full ({used:,}/{window:,} tok)"
    return {"text": fallback, "blocks": blocks}


@app.post("/api/export_slack")
@limiter.limit(RATE_LIMIT_HEAVY)
def export_slack(request: Request, req: ExportSlackRequest,
                 session: "Session" = Depends(get_session),
                 _auth: None = Depends(_verify_api_key)):
    """Forward a Block Kit context-health card to a Slack incoming webhook.

    The webhook URL is supplied by the browser (stored in its localStorage);
    we only accept ``https://hooks.slack.com/`` URLs and proxy the POST so the
    request succeeds despite Slack's webhook CORS policy. Returns ``{ok: True}``
    on Slack's ``ok`` response. The URL is never logged in full.
    """
    if not session.messages:
        raise HTTPException(400, "No state loaded")

    url = (req.webhook_url or "").strip()
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or parsed.netloc != "hooks.slack.com":
        raise HTTPException(
            400,
            "webhook_url must be a Slack incoming webhook "
            "(https://hooks.slack.com/services/...).",
        )

    summary, full_messages, _ = _build_summary(session.state)
    payload = _build_slack_blocks(summary, full_messages, req.top_n)

    import httpx
    try:
        resp = httpx.post(url, json=payload, timeout=15.0)
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Could not reach Slack: {e}")
    if resp.status_code != 200:
        # Slack returns a short plaintext reason (e.g. "no_service", "invalid_payload").
        raise HTTPException(502, f"Slack rejected the message ({resp.status_code}): {resp.text[:200]}")

    audit_log.info("export_slack session=%s path=%s pct=%s",
                   session.id, parsed.path, summary.get("pct_used"))
    return {"ok": True, "pct_used": summary.get("pct_used"), "model": summary.get("model")}


# ---------------------------------------------------------------------------
# Sibling run discovery — list loadable state files from partner projects
# ---------------------------------------------------------------------------

@app.get("/api/replay/{step}")
def replay_step(step: int, session: "Session" = Depends(get_session),
                _auth: None = Depends(_verify_api_key)):
    """Return a synthetic summary snapshot containing only ``messages[0..step]``.

    All tokenization is served from ``_MSG_CACHE`` / ``_TOKEN_COUNT_CACHE`` so
    stepping through a 1 000-message file is essentially free after the initial
    load.  The payload shape is identical to ``/api/load`` so the frontend can
    pass it straight to the same rendering components.

    Raises ``HTTPException`` 404 if no state is loaded, 400 if ``step`` is out
    of range.
    """
    _state, _messages, _tok = session.state, session.messages, session.tok
    if not _messages:
        raise HTTPException(404, "No state loaded — load a file first")
    n = len(_messages)
    if step < 0 or step >= n:
        raise HTTPException(400, f"step must be 0..{n - 1}")

    window = _state.get("context_window_tokens", 128_000)
    totals: dict[str, int] = {}
    running = 0
    summaries = []
    for msg in _messages[: step + 1]:
        cat = msg["category"]
        tok_count = msg["tokens"]
        totals[cat] = totals.get(cat, 0) + tok_count
        summaries.append({k: v for k, v in msg.items() if k != "text"})
        running += tok_count

    return {
        "model": _state.get("model", "unknown"),
        "timestamp": _state.get("timestamp"),
        "tools": _state.get("tools", []),
        "context_window_tokens": window,
        "used_tokens": running,
        "free_tokens": max(window - running, 0),
        "pct_used": round(100 * running / window, 2) if window else 0,
        "totals_by_category": totals,
        "tokenizer": _tok.name,
        "tokenizer_approximate": _tok.approximate,
        "messages": summaries,
        "replay_step": step,
        "replay_total": n,
    }


# ---------------------------------------------------------------------------
# Annotation sidecar — sticky notes on message segments, persisted to disk
# ---------------------------------------------------------------------------
# Notes are stored in a JSON sidecar file alongside the state.json so multiple
# reviewers sharing the same filesystem see the same annotations. The sidecar
# path is derived automatically: state.json → state.annotations.json.

def _sidecar_path(state_path: Path) -> Path:
    return state_path.parent / (state_path.stem + ".annotations.json")


class AnnotationNote(BaseModel):
    path: str           # abs path to the state.json
    message_index: int
    text: str           # empty string = delete this note


def _read_sidecar(sidecar: Path) -> dict:
    if not sidecar.is_file():
        return {}
    try:
        data = json.loads(sidecar.read_text())
        return data.get("notes", {}) if isinstance(data, dict) else {}
    except (json.JSONDecodeError, OSError):
        return {}


def _write_sidecar(sidecar: Path, notes: dict, state_path: Path) -> None:
    payload = {
        "notes": notes,
        "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "state_path": str(state_path),
    }
    fd, tmp_path = tempfile.mkstemp(dir=sidecar.parent, suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        os.replace(tmp_path, sidecar)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


@app.get("/api/annotations")
def get_annotations(path: str, _auth: None = Depends(_verify_api_key)):
    """Return all annotation notes for a state.json (reads sidecar file).

    Returns ``{notes: {<index>: <text>}, updated_at, sidecar_path}``.
    ``notes`` is empty when no sidecar exists yet.
    """
    state_path = _validate_path(path)
    sidecar = _sidecar_path(state_path)
    notes = _read_sidecar(sidecar)
    updated_at = None
    if sidecar.is_file():
        try:
            raw = json.loads(sidecar.read_text())
            updated_at = raw.get("updated_at") if isinstance(raw, dict) else None
        except (json.JSONDecodeError, OSError):
            pass
    return {"notes": notes, "updated_at": updated_at, "sidecar_path": str(sidecar)}


@app.put("/api/annotations")
def upsert_annotation(req: AnnotationNote, _auth: None = Depends(_verify_api_key)):
    """Upsert (or delete) one annotation note in the sidecar file.

    An empty ``text`` removes the note for that message index. The sidecar is
    written atomically (temp + os.replace) so concurrent reads never see a
    partial file.
    """
    state_path = _validate_path(req.path)
    sidecar = _sidecar_path(state_path)
    _validate_path(str(sidecar))  # confirm sidecar is also within allowed dirs

    notes = _read_sidecar(sidecar)
    key = str(req.message_index)
    if req.text.strip():
        notes[key] = req.text.strip()
    else:
        notes.pop(key, None)

    _write_sidecar(sidecar, notes, state_path)
    audit_log.info("annotation upsert path=%s index=%d", state_path, req.message_index)

    # Return the updated sidecar timestamp.
    try:
        updated_at = json.loads(sidecar.read_text()).get("updated_at")
    except (json.JSONDecodeError, OSError):
        updated_at = None
    return {"notes": notes, "updated_at": updated_at, "sidecar_path": str(sidecar)}


@app.get("/api/sibling_runs")
def list_sibling_runs(_auth: None = Depends(_verify_api_key)):
    """Scan sibling project directories for loadable state.json files.

    Returns only files that parse as valid JSON objects with a ``messages``
    key (i.e. already in Context Visualizer format). Caps at 20 files per
    directory to keep the response fast.

    This reads the server's own filesystem and reports the names of files in
    other projects, so it is gated on the same ``CV_ALLOW_LOCAL_PATHS`` switch as
    the path loader — otherwise a default deployment would still leak a directory
    listing — and each candidate directory must itself sit inside the configured
    root. With the feature off it simply returns nothing, which is what the UI
    already renders as "no sibling runs".
    """
    files: list[dict] = []
    if not ALLOW_LOCAL_PATHS:
        return {"files": [], "count": 0, "local_paths_enabled": False}
    for dir_path, pattern in _SIBLING_SCAN:
        if not dir_path.is_dir():
            continue
        try:
            _validate_path(str(dir_path))
        except HTTPException:
            continue  # outside the configured root -- don't even list it
        candidates = sorted(dir_path.glob(pattern), key=lambda p: p.stat().st_mtime, reverse=True)
        for f in candidates[:20]:
            if f.name.startswith("."):
                continue
            try:
                raw = json.loads(f.read_text())
            except Exception:
                continue
            if not isinstance(raw, dict) or "messages" not in raw:
                continue
            files.append({
                "path": str(f),
                "name": f.name,
                "dir": f.parent.name,
                "model": raw.get("model", "unknown"),
                "message_count": len(raw["messages"]),
                "timestamp": raw.get("timestamp"),
            })
    return {"files": files}


# ---------------------------------------------------------------------------
# Prometheus metrics — scrape context stats into Grafana without custom
# instrumentation (e.g. running the visualizer as a sidecar).
# ---------------------------------------------------------------------------

# Content type Prometheus expects for the text exposition format (v0.0.4).
_PROM_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8"


def _prom_escape(value: str) -> str:
    """Escape a Prometheus label value: backslash, double-quote, newline."""
    return (
        str(value)
        .replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\n", "\\n")
    )


def _prom_labels(pairs: list[tuple[str, str]]) -> str:
    """Render ``{k="v",...}`` for a list of label name/value pairs."""
    if not pairs:
        return ""
    inner = ",".join(f'{k}="{_prom_escape(v)}"' for k, v in pairs)
    return "{" + inner + "}"


def _render_prometheus() -> str:
    """Render context stats for every loaded session in Prometheus text format.

    One time series per (loaded) session, labelled by ``session`` and ``model``:

    - ``context_window_total_tokens`` — tokens currently occupying the window.
    - ``context_window_size_tokens`` — the model's published window size.
    - ``context_window_fill_pct`` — percent of the window used (0–100).
    - ``context_window_messages{role=...}`` — message count per role/category.

    Plus a process-wide ``context_window_active_sessions`` gauge. Sessions with
    no state loaded are skipped (they have no numbers worth a series), so a fresh
    server with only the empty default session emits just the session gauge.
    """
    lines: list[str] = []

    def metric(name: str, help_text: str, samples: list[tuple[str, float]]) -> None:
        lines.append(f"# HELP {name} {help_text}")
        lines.append(f"# TYPE {name} gauge")
        for labels, value in samples:
            # Render ints without a trailing ".0" for readability.
            v = int(value) if isinstance(value, float) and value.is_integer() else value
            lines.append(f"{name}{labels} {v}")

    total_samples: list[tuple[str, float]] = []
    size_samples: list[tuple[str, float]] = []
    fill_samples: list[tuple[str, float]] = []
    role_samples: list[tuple[str, float]] = []

    for sess in _SESSIONS.values():
        if not sess.messages:
            continue
        model = sess.state.get("model", "unknown") or "unknown"
        base = [("session", sess.id), ("model", model)]
        labels = _prom_labels(base)

        used = sum(m["tokens"] for m in sess.messages)
        window = sess.state.get("context_window_tokens", 128_000) or 0
        fill = round(100 * used / window, 2) if window else 0

        total_samples.append((labels, used))
        size_samples.append((labels, window))
        fill_samples.append((labels, fill))

        by_role: dict[str, int] = {}
        for m in sess.messages:
            role = m.get("category") or m.get("role") or "other"
            by_role[role] = by_role.get(role, 0) + 1
        for role, count in sorted(by_role.items()):
            role_samples.append((_prom_labels(base + [("role", role)]), count))

    metric(
        "context_window_total_tokens",
        "Total tokens currently occupying the context window.",
        total_samples,
    )
    metric(
        "context_window_size_tokens",
        "Published context-window size for the loaded model, in tokens.",
        size_samples,
    )
    metric(
        "context_window_fill_pct",
        "Percent of the context window currently used (0-100).",
        fill_samples,
    )
    metric(
        "context_window_messages",
        "Number of messages in the loaded context window, by role/category.",
        role_samples,
    )
    metric(
        "context_window_active_sessions",
        "Number of active sessions tracked by the server.",
        [("", len(_SESSIONS))],
    )
    return "\n".join(lines) + "\n"


@app.get("/metrics")
def metrics():
    """Expose context stats in Prometheus text format for scraping.

    Unauthenticated by design (like ``/api/health``) so a Prometheus sidecar can
    scrape it without juggling the app's API key. Aggregates over every loaded
    session, so a single visualizer instance shared by several tabs reports a
    series per conversation. See `_render_prometheus` for the exposed metrics.
    """
    return PlainTextResponse(_render_prometheus(), media_type=_PROM_CONTENT_TYPE)


if __name__ == "__main__":
    # Bind to loopback by default: a tool that reads local files and holds a
    # user's transcripts has no business being LAN-reachable unless someone
    # deliberately says so (HOST=0.0.0.0).
    import uvicorn

    uvicorn.run(
        app,
        host=os.environ.get("HOST", "127.0.0.1"),
        port=int(os.environ.get("PORT", "8000")),
    )
