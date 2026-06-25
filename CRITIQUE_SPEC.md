# Context Visualizer — Critique & Spec

## Criticism

**The primary load path bypasses every performance optimization built into the codebase.**

`loadStream` in `App.jsx` (line 1052) is the default path for all UI-initiated loads. It drives
`/api/load_stream`, which calls `_build_summary_streaming` (backend `main.py` lines 945–1055).
That function is a 110-line reimplementation of `_build_summary` (lines 796–936) that silently
drops three inter-dependent features:

1. **Per-message token IDs are never stored.** `_build_summary` writes `"ids": ids` into every
   `full_messages` entry (line 903). `_build_summary_streaming` does not (line 1018: the `entry`
   dict has no `ids` key). When the `/api/retokenize` endpoint reads `msg.get("ids")` (line 2122)
   and gets `None`, it falls back to a full re-encode of the whole message — degrading the
   partial-splice optimization for every session loaded via the streaming path (i.e., every normal
   session).

2. **The `partial_retokenize` optimization never runs.** `_build_summary` calls
   `partial_retokenize` (line 861) so only the edited span of a changed message is re-encoded on
   repeat loads. `_build_summary_streaming` always calls `count_tokens` (line 997), which re-
   encodes every estimated message from scratch every time. `partial_retokenize`, `_piece_offsets`,
   `_RETOK_MARGIN`, and the incremental-diff stats (`partial_retokenized_messages`,
   `partial_reused_tokens`) in the summary payload are all dead code for the primary load path.

3. **`session.prev_tokens` is never updated.** `_build_summary` stores the per-position text+id
   snapshot in `snapshots` (line 906), enabling the next load of the same file to diff against it.
   `_build_summary_streaming` never touches `session.prev_tokens` (line 1051–1054), so the
   snapshot is always empty for streaming-loaded sessions. The live watcher (`/api/watch/stream`,
   which calls `_build_summary`) works correctly; the analyzer tab does not.

The duplication is also a maintenance hazard: there is no test or assertion that keeps the two
functions in sync. A fix or enhancement to `_build_summary` (e.g., a new summary field, a changed
schema, a tokenizer bug fix) requires a parallel update to `_build_summary_streaming` with no
compiler or linter to catch a miss. The divergence is already visible: the streaming `complete`
event is missing the `delta` field on messages and sets `"partial_retokenized_messages": 0`
unconditionally via the non-streaming summary shape.

---

## Spec

### Goal

Unify the two build paths into a single implementation so the streaming path gets the same
optimizations (`ids`, `partial_retokenize`, `prev_tokens`) as the non-streaming path, and so
there is only one place to maintain tokenization logic.

### Approach

Convert `_build_summary` into a generator (`_build_summary_gen`) that yields progress events as
it processes batches of messages, then emits a final `complete` event. The non-streaming
`_ingest_state` caller drives the generator to completion and discards the intermediate events;
`/api/load_stream` drives it the same way and emits each event as SSE. `_build_summary_streaming`
is deleted.

### Specific Changes

**1. `backend/main.py` — replace `_build_summary_streaming` with a generator form of `_build_summary`.**

```python
def _build_summary_gen(
    raw: dict,
    session: "Session",
    *,
    batch_size: int = _STREAM_BATCH,
) -> "Generator[dict, None, None]":
    """Validate + tokenize raw state.json, yielding SSE-style progress events.

    Yields:
      {type: "start", ...}          — metadata before any tokenizing
      {type: "progress", ...}       — one per batch of `batch_size` messages
      {type: "complete", ...}       — full summary; commits result to `session`

    Non-streaming callers drive this to StopIteration and use only the final
    "complete" event.  Streaming callers emit every event as SSE.
    """
    # Shared validation (unchanged from both existing functions)
    ...
    # Process messages with partial_retokenize + prev_tokens — identical to
    # current _build_summary body — and store ids on every full_messages entry.
    ...
    # Yield "start" before first message is processed.
    # Yield "progress" after each batch (assembles from current summaries/totals).
    # After all messages: commit session.state / session.messages / session.tok
    # and session.prev_tokens; yield "complete" with the full summary.
```

**2. `_ingest_state` — drive the generator to `complete` without emitting SSE.**

```python
def _ingest_state(raw, session: "Session") -> dict:
    for event in _build_summary_gen(raw, session):
        if event["type"] == "complete":
            _warn_missing_token_counts(event, source="load", session=session)
            return {k: v for k, v in event.items() if k != "type"}
```

**3. `/api/load_stream` — drive the generator and emit each event as SSE.**

```python
async def gen():
    ...
    try:
        for event in _build_summary_gen(raw, sess):
            yield _sse(event)
            await asyncio.sleep(0)
    except HTTPException as e:
        yield _sse({"type": "error", "detail": str(e.detail)})
```

**4. Delete `_build_summary_streaming`** (all of lines 945–1055).

**5. Keep `_build_summary`** (the non-generator form) for the live watcher and diff endpoints
that call it with a throwaway `snapshots={}`. Alternatively, refactor those callers to use the
generator form and delete `_build_summary` too — but that is a separate step.

### Acceptance Criteria

- The streaming and non-streaming load paths share a single tokenization loop.
- After a streaming load, `session.messages[i]["ids"]` is a list (not `None`) for estimated
  messages, so `/api/retokenize` uses partial-splice rather than full re-encode.
- After a streaming load followed by a second streaming load of a slightly-modified file,
  the `complete` event's `partial_retokenized_messages` is non-zero for changed messages.
- `session.prev_tokens` is populated after a streaming load.
- All existing API response shapes are preserved (the `complete` event payload is identical to the
  current `/api/load` response, including the `delta` field on messages).
- `_build_summary_streaming` no longer exists.
- The test suite in `backend/test_main.py` covers at least one round-trip through
  `/api/load_stream` followed by `/api/retokenize` on an edited message, asserting `"partial": true`.
