"""Export a LangGraph/agent run's message history as a Context Visualizer
``state.json``.

Two entry points:

- :func:`export_state` — write a complete snapshot in one shot (what you'd call
  at the end of a run, or whenever you just want a static file to inspect).
- :func:`export_state_incremental` — append message(s) to an existing
  ``state.json`` and rewrite it **atomically**, intended to be called once per
  new message during a *live* run. The backend's ``GET /api/watch/stream``
  endpoint polls the file and pushes each update to the Live Monitor tab, so the
  context window animates in real time as the agent works.

Both write atomically (temp file in the same directory + ``os.replace``) so a
reader never sees a half-written file — important for the live watcher, which
may poll mid-write.

Messages may be plain dicts already in the schema (``role``/``content``/
``tool_calls``/``tool_name``) or LangChain message objects (``SystemMessage``,
``HumanMessage``, ``AIMessage``, ``ToolMessage``); :func:`message_to_dict`
normalizes either form.
"""

from __future__ import annotations

import json
import os
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable

# Version of the state.json contract this exporter writes. The viewer checks it
# (backend/schema/state-v1.json) and refuses a file it can't read with a message
# naming which half to upgrade, so the skill and the viewer can move separately.
SCHEMA_VERSION = 1


def resolve_token_counter(model: str) -> tuple[Any, str, bool]:
    """Return ``(count_fn, tokenizer_name, exact)`` for ``model``.

    Prefers the model's *own* tokenizer, because that is the only count the
    viewer can draw a bar from and honestly call measured:

    1. ``transformers`` — the real tokenizer for open-weight models (Qwen,
       Llama, Mistral). Exact.
    2. ``tiktoken`` — exact for OpenAI models, and a decent stand-in otherwise
       (reported as approximate for anything that isn't a GPT/o-series name).
    3. A whitespace word count x1.3 — the last resort, always approximate.

    ``exact`` is what ends up in the file's ``counts_exact``, so a viewer can
    tell measured tokens from estimated ones at a glance.
    """
    m = (model or "").lower()
    hf_repos = [
        ("qwen2.5", "Qwen/Qwen2.5-7B-Instruct"),
        ("qwen", "Qwen/Qwen2.5-7B-Instruct"),
        ("llama-3", "meta-llama/Meta-Llama-3-8B-Instruct"),
        ("mistral", "mistralai/Mistral-7B-Instruct-v0.3"),
        ("mixtral", "mistralai/Mistral-7B-Instruct-v0.3"),
    ]
    for key, repo in hf_repos:
        if key in m:
            try:
                from transformers import AutoTokenizer  # type: ignore

                hf = AutoTokenizer.from_pretrained(repo)
                return (lambda t: len(hf.encode(t)), f"transformers:{repo}", True)
            except Exception:
                break  # not installed / offline / gated -> fall through
    try:
        import tiktoken  # type: ignore

        enc = tiktoken.get_encoding("cl100k_base")
        is_openai = any(k in m for k in ("gpt-", "gpt3", "gpt4", "o1", "o3", "o4-", "text-embedding"))
        return (lambda t: len(enc.encode(t)), "tiktoken:cl100k_base", bool(is_openai))
    except Exception:
        pass
    return (lambda t: int(len(t.split()) * 1.3), "whitespace-estimate", False)


def _message_text(msg: dict) -> str:
    """The text that actually occupies context: content + serialized tool calls.

    Mirrors the viewer's own ``message_text`` so the counts written here line up
    with what the viewer would have computed itself.
    """
    parts = [msg.get("content", "") or ""]
    for tc in msg.get("tool_calls") or []:
        parts.append(f"{tc.get('name', '')}({json.dumps(tc.get('args', {}))})")
    return "\n".join(p for p in parts if p)


def annotate_token_counts(messages: list[dict], count_fn: Any) -> None:
    """Stamp an exact ``token_count`` on every message that doesn't have one.

    In place. A message that already carries a provider-reported count (the
    authoritative number) keeps it — the viewer prefers those.
    """
    for msg in messages:
        existing = msg.get("token_count")
        if isinstance(existing, int) and not isinstance(existing, bool) and existing >= 0:
            continue
        try:
            msg["token_count"] = int(count_fn(_message_text(msg)))
        except Exception:
            msg.pop("token_count", None)  # leave it for the viewer to estimate


# LangChain role -> the role strings the visualizer's `categorize()` expects.
_LC_TYPE_TO_ROLE = {
    "system": "system",
    "human": "human",
    "ai": "ai",
    "tool": "tool",
    "function": "tool",
}


def message_to_dict(msg: Any) -> dict:
    """Normalize one message (dict or LangChain message object) to the schema.

    A dict is passed through (defensively copied); anything else is treated as a
    LangChain-style message and read via its ``type``/``content``/
    ``tool_calls``/``name`` attributes.
    """
    if isinstance(msg, dict):
        return dict(msg)

    role = _LC_TYPE_TO_ROLE.get(getattr(msg, "type", None), getattr(msg, "type", None))
    out: dict[str, Any] = {"role": role, "content": getattr(msg, "content", "") or ""}

    tool_calls = getattr(msg, "tool_calls", None)
    if tool_calls:
        # LangChain tool calls are dicts with name/args/id; keep name + args, the
        # two fields the visualizer renders and tokenizes.
        out["tool_calls"] = [
            {"name": tc.get("name", ""), "args": tc.get("args", {})}
            for tc in tool_calls
        ]
    # ToolMessage carries the originating tool's name; surface it as tool_name.
    name = getattr(msg, "name", None)
    if role == "tool" and name:
        out["tool_name"] = name
    return out


def _normalize_messages(messages: Iterable[Any]) -> list[dict]:
    return [message_to_dict(m) for m in messages]


def _atomic_write_json(path: Path, obj: dict) -> None:
    """Write ``obj`` as JSON to ``path`` atomically.

    Writes to a temp file in the same directory (so ``os.replace`` is a same-
    filesystem rename) and replaces the target in one step. Readers therefore
    only ever see the old file or the fully-written new one — never a partial.
    """
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(obj, f, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        # Don't leave a stray temp file behind on failure.
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _build_state(
    messages: list[dict],
    *,
    model: str,
    context_window_tokens: int,
    tools: list[str] | None,
    timestamp: str | None,
    tokenizer: str = "",
    counts_exact: bool = False,
) -> dict:
    return {
        "schema_version": SCHEMA_VERSION,
        "model": model,
        "context_window_tokens": context_window_tokens,
        "timestamp": timestamp or datetime.now().isoformat(timespec="seconds"),
        "tools": list(tools or []),
        "tokenizer": tokenizer,
        "counts_exact": counts_exact,
        "messages": messages,
    }


def export_state(
    messages: Iterable[Any],
    path: str | os.PathLike = "state.json",
    *,
    model: str = "unknown",
    context_window_tokens: int = 128_000,
    tools: list[str] | None = None,
    timestamp: str | None = None,
    count_tokens: bool = True,
) -> dict:
    """Write a complete ``state.json`` snapshot, atomically. Returns the dict.

    With ``count_tokens`` (the default) every message is stamped with a
    ``token_count`` from the model's own tokenizer, and the file records which
    tokenizer produced them (``tokenizer``) and whether they are measured or
    estimated (``counts_exact``). That is what lets the viewer draw a bar it can
    honestly call exact. Pass ``count_tokens=False`` to skip the work and let the
    viewer estimate instead.
    """
    msgs = _normalize_messages(messages)
    tokenizer_name, exact = "", False
    if count_tokens:
        count_fn, tokenizer_name, exact = resolve_token_counter(model)
        annotate_token_counts(msgs, count_fn)
    state = _build_state(
        msgs,
        model=model,
        context_window_tokens=context_window_tokens,
        tools=tools,
        timestamp=timestamp,
        tokenizer=tokenizer_name,
        counts_exact=exact,
    )
    _atomic_write_json(Path(path), state)
    return state


def export_state_incremental(
    new_messages: Any | Iterable[Any],
    path: str | os.PathLike = "state.json",
    *,
    model: str | None = None,
    context_window_tokens: int | None = None,
    tools: list[str] | None = None,
    timestamp: str | None = None,
    count_tokens: bool = True,
) -> dict:
    """Append message(s) to an existing ``state.json`` and rewrite it atomically.

    Call this once per new message during a live run (e.g. from a LangGraph node
    or an ``on_message`` hook) so the Live Monitor watcher sees the window grow
    in real time. ``new_messages`` may be a single message or an iterable of
    them, each a dict or a LangChain message object.

    Metadata (``model``, ``context_window_tokens``, ``tools``) is only written
    when provided — typically on the first call, then omitted on subsequent
    appends. If the file doesn't exist yet it's created with sensible defaults
    (``model="unknown"``, 128k window). The ``timestamp`` is refreshed on every
    write so the UI can show "last updated". Returns the full state dict written.
    """
    path = Path(path)
    if path.exists():
        try:
            state = json.loads(path.read_text())
        except (json.JSONDecodeError, OSError):
            state = {}
    else:
        state = {}
    if not isinstance(state, dict):
        state = {}

    state.setdefault("messages", [])
    state["schema_version"] = SCHEMA_VERSION
    state.setdefault("model", model if model is not None else "unknown")
    state.setdefault(
        "context_window_tokens",
        context_window_tokens if context_window_tokens is not None else 128_000,
    )
    state.setdefault("tools", list(tools or []))

    # Allow callers to update metadata on any call (e.g. window size discovered
    # later); only overwrite when an explicit value is passed.
    if model is not None:
        state["model"] = model
    if context_window_tokens is not None:
        state["context_window_tokens"] = context_window_tokens
    if tools is not None:
        state["tools"] = list(tools)

    # Accept a single message or an iterable; a dict is itself iterable so guard
    # against treating one message as a list of its keys.
    if isinstance(new_messages, dict) or not isinstance(new_messages, Iterable):
        batch: Iterable[Any] = [new_messages]
    else:
        batch = new_messages
    new_msgs = _normalize_messages(batch)
    if count_tokens:
        # Resolve once per call; the tokenizer is cheap to reuse but not free to
        # build, and a live run calls this per message.
        count_fn, tokenizer_name, exact = resolve_token_counter(state["model"])
        annotate_token_counts(new_msgs, count_fn)
        state["tokenizer"] = tokenizer_name
        # One estimated append makes the whole file estimated.
        state["counts_exact"] = bool(state.get("counts_exact", True)) and exact
    else:
        state.setdefault("tokenizer", "")
        state["counts_exact"] = False
    state["messages"].extend(new_msgs)
    state["timestamp"] = timestamp or datetime.now().isoformat(timespec="seconds")

    _atomic_write_json(path, state)
    return state


if __name__ == "__main__":
    # Demo: simulate a live run that grows a state.json one message at a time, so
    # you can point the Live Monitor at it and watch the bar fill.
    #   python cv_export.py [out_path] [delay_seconds]
    import sys
    import time

    out = sys.argv[1] if len(sys.argv) > 1 else "live_state.json"
    delay = float(sys.argv[2]) if len(sys.argv) > 2 else 1.0

    export_state([], out, model="qwen2.5", context_window_tokens=32_768,
                 tools=["web_search", "calculator"])
    script = [
        {"role": "system", "content": "You are a helpful research assistant. " * 8},
        {"role": "human", "content": "Summarize the latest on small modular reactors. " * 4},
        {"role": "ai", "content": "Let me search for current information.",
         "tool_calls": [{"name": "web_search", "args": {"query": "SMR status 2026"}}]},
        {"role": "tool", "tool_name": "web_search", "content": "Results: " + ("finding. " * 60)},
        {"role": "ai", "content": "Based on the findings, here is a brief report. " * 20},
    ]
    for m in script:
        export_state_incremental(m, out)
        print(f"appended {m['role']} -> {out}")
        time.sleep(delay)
    print("done")
