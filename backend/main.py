"""Context Visualizer backend.

Loads a LangGraph state.json (written by cv_export.py) and serves a
token-level breakdown of the context window.
"""

import json
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

try:
    import tiktoken
    _enc = tiktoken.get_encoding("cl100k_base")
except Exception:  # tiktoken missing or no network for BPE download
    _enc = None

app = FastAPI(title="Context Visualizer")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# Last loaded state, kept in memory for drill-down requests.
_state: dict = {}
_messages: list[dict] = []


class LoadRequest(BaseModel):
    path: str


def tokenize(text: str) -> list[dict]:
    """Return [{id, text}] for each token. Falls back to whitespace split."""
    if _enc is not None:
        ids = _enc.encode(text)
        return [{"id": i, "text": _enc.decode([i])} for i in ids]
    return [{"id": -1, "text": w} for w in text.split()]


def count_tokens(text: str) -> int:
    if _enc is not None:
        return len(_enc.encode(text))
    return len(text.split())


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


@app.post("/api/load")
def load_state(req: LoadRequest):
    global _state, _messages
    path = Path(req.path).expanduser()
    if not path.is_file():
        raise HTTPException(404, f"File not found: {path}")
    try:
        raw = json.loads(path.read_text())
    except json.JSONDecodeError as e:
        raise HTTPException(400, f"Invalid JSON: {e}")
    if "messages" not in raw:
        raise HTTPException(400, "state.json has no 'messages' key")

    _state = raw
    _messages = []
    summaries = []
    totals: dict[str, int] = {}
    running = 0

    for i, msg in enumerate(raw["messages"]):
        text = message_text(msg)
        n = count_tokens(text)
        cat = categorize(msg)
        totals[cat] = totals.get(cat, 0) + n
        entry = {
            "index": i,
            "role": msg.get("role"),
            "category": cat,
            "tool_name": msg.get("tool_name"),
            "tool_calls": msg.get("tool_calls"),
            "tokens": n,
            "start": running,
            "preview": text[:200],
            "char_count": len(text),
        }
        running += n
        _messages.append({**entry, "text": text})
        summaries.append(entry)

    window = raw.get("context_window_tokens", 128_000)
    return {
        "model": raw.get("model", "unknown"),
        "timestamp": raw.get("timestamp"),
        "tools": raw.get("tools", []),
        "context_window_tokens": window,
        "used_tokens": running,
        "free_tokens": max(window - running, 0),
        "pct_used": round(100 * running / window, 2) if window else 0,
        "totals_by_category": totals,
        "tokenizer": "cl100k_base" if _enc else "whitespace (tiktoken unavailable)",
        "messages": summaries,
    }


@app.get("/api/message/{index}")
def get_message(index: int):
    if not _messages:
        raise HTTPException(400, "No state loaded")
    if index < 0 or index >= len(_messages):
        raise HTTPException(404, f"No message at index {index}")
    msg = _messages[index]
    return {**msg, "token_list": tokenize(msg["text"])}
