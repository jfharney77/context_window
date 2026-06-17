# Improvements: state.json schema validation + tests

## Summary

`POST /api/load` previously checked only for a top-level `messages` key and then
processed each entry blindly. Malformed input crashed mid-parse with an opaque
500:

- a non-dict entry (e.g. a bare string) → `AttributeError` on `msg.get(...)`
- a non-string `content` (e.g. an object/number) → tokenizer `encode()` blew up
- a non-list `tool_calls` (e.g. a string) → iterating it then `tc.get(...)` failed

### What changed (`backend/main.py`)

- Added a Pydantic `MessageModel` describing the fields the loader actually
  reads (`role`, `content`, `tool_calls`, `tool_name`). `extra='allow'` keeps
  any other exporter-written fields (`id`, `name`, metadata, …) so well-formed
  messages are never rejected. Pydantic's lax mode still refuses to coerce an
  int/dict into `content`, which is exactly the bad shape we want to catch.
- Added `validate_messages()`, which runs a validation pass and raises a clear
  **per-message 400** (e.g. `message[1] is invalid: content: Input should be a
  valid string`). Non-dict entries and a non-list `messages` get their own
  explicit 400s.
- `load_state` calls `validate_messages(raw["messages"])` **before** mutating any
  global state, so loading a malformed file leaves the previously-loaded state
  intact instead of half-overwriting it.

Existing behavior for valid states is unchanged — the parse loop, tokenizer
resolution, categorization, and response shape are all untouched.

## Tests (`backend/test_main.py`)

A pytest suite driving the app through FastAPI's `TestClient`:

- **empty messages** load cleanly (zero tokens, empty totals)
- **missing `context_window_tokens`** defaults to 128k
- **tiktoken-unavailable whitespace fallback**: `main._enc` monkeypatched to
  `None` (cache cleared) → tokenizer reports `whitespace`, is flagged
  approximate, and counts `str.split()` words
- per-message validation 400s: non-dict entry, non-list `tool_calls`,
  non-string `content`, correct index reporting on a later bad message, and a
  non-list `messages` value
- a valid message carrying `tool_calls` + extra fields still loads and is
  categorized as `tool_call`

## How to run the tests

From the repo root:

```bash
cd backend
.venv/bin/python -m pip install -r requirements-dev.txt   # pytest (+ httpx, already present)
.venv/bin/python -m pytest -v
```

(`requirements-dev.txt` was added for the test-only deps; the server itself
needs no new dependencies.)

---

# Improvements: faster repeated loading (keyboard shortcut + recent files)

## Summary

Two frontend-only UX additions (`frontend/src/App.jsx`, `frontend/src/styles.css`)
that speed up loading and re-inspecting `state.json` files. The backend and the
existing load/compaction/detail flows are untouched.

### 1. Keyboard shortcut — `Cmd/Ctrl+L`

A global `keydown` listener focuses (and selects) the load-path input so you can
immediately type or paste a new path without reaching for the mouse. A small hint
under the loader row shows the platform-appropriate key (`⌘`+`L` on Mac,
`Ctrl`+`L` elsewhere). The listener is cleaned up on unmount.

### 2. Recent-files dropdown

Successfully loaded paths are persisted to `localStorage` under the
`cv_recent_paths` key:

- most-recent first, de-duplicated, capped at 8 entries
- a "Recent…" `<select>` appears next to the input (only when the list is
  non-empty); choosing an entry sets the path and loads it in one step
- only paths that load without error are remembered (added on the success branch
  of `load`)
- storage reads/writes are wrapped in `try/catch` so private mode or quota errors
  degrade gracefully instead of breaking the app

## How to use

- Press **`Cmd/Ctrl+L`** to jump to the path field, then type/paste and hit Enter
  (or click **Load**).
- After loading at least one file, use the **Recent…** dropdown beside the input
  to reopen a previously inspected file. The list survives page reloads.
- To clear the history, clear the `cv_recent_paths` entry in your browser's
  localStorage.
