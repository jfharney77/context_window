# Context Visualizer

Visualize the context window of a homegrown LangGraph agent: what's stuffed into it,
how it's divided, and the actual tokens inside any piece of it.

Reads the `state.json` written by `cv_export.py` (see the `/langgraph-cv` skill, which
instruments any LangGraph agent to export it).

## Docs

- [`MANUAL.md`](MANUAL.md) — how to use every view and endpoint.
- [`ROADMAP.md`](ROADMAP.md) — what is still open.
- [`CHANGELOG.md`](CHANGELOG.md) — what has shipped.
- [`deck/`](deck/) — the explainer slide deck and its build script.

## Run

```bash
# backend (port 8000, loopback)
cd backend && .venv/bin/uvicorn main:app --port 8000

# frontend (port 5173)
cd frontend && npm run dev
```

Open http://localhost:5173 and **drop a `state.json` onto the page** (or click to browse).
The file is read in your browser and posted to the backend, which never touches a path you
name — see [File access scope](#file-access-scope) if you want the server to open local
files instead.

## What you see

- **Context window layout** — one bar representing the full window (e.g. 32,768 tokens
  for qwen2.5). Each block is one message in context order, width proportional to its
  token count, colored by kind: system prompt, human turns, AI responses, AI tool
  calls, tool results, and remaining free space.
- **Legend** — token totals per category, plus used/free/% used.
- **Messages timeline** — every message with role, tool name, token count, preview.
- **Drill-down** — click any block or row to open the message; toggle between the raw
  **Text** and the actual **Tokens** (cl100k_base BPE via tiktoken), each token shown
  as a chip with its token id on hover (`·` = space, `⏎` = newline).

## Multiple viewers

The Analyzer tab is a **workspace of independent viewer panels** — click **＋ Add
viewer** to open as many as you like, each bound to its own backend session so you
can inspect different agents' `state.json` files side by side. Switch the layout
between **Grid / Columns / Tabs**, rename a panel inline, and close panels with ✕.
The arrangement (panels, labels, and path sources) is restored on reload; uploaded
files restore to an empty loader since their contents aren't persisted.

Each panel keeps its session alive with a periodic ping and transparently reloads
its source if the server evicted the session. The server caps concurrent sessions
via `SESSION_MAX` (default 64) and idle-evicts after `SESSION_TTL_SECONDS`
(default 2h); raise `SESSION_MAX` if you routinely open many panels across tabs.

## state.json format

```json
{
  "schema_version": 1,
  "model": "qwen2.5",
  "context_window_tokens": 32768,
  "tokenizer": "transformers:Qwen/Qwen2.5-7B-Instruct",
  "counts_exact": true,
  "messages": [
    {"role": "system", "content": "...", "token_count": 41},
    {"role": "human", "content": "...", "token_count": 12},
    {"role": "ai", "content": "...", "tool_calls": [{"name": "web_search", "args": {}}], "token_count": 30},
    {"role": "tool", "tool_name": "web_search", "content": "...", "token_count": 812}
  ]
}
```

The contract is versioned and checked in at `backend/schema/state-v1.json`, with one
fixture per supported version under `backend/fixtures/`. `cv_export.py` writes the
current version; the viewer refuses a version it can't read with a message saying which
half to upgrade, and reads a file with no `schema_version` as v1 so older exports keep
working.

`token_count` is the exporter's exact count from the model's own tokenizer;
`counts_exact` says whether every count in the file is measured. Messages without a
count are estimated by the viewer and drawn **hatched**, so measured and estimated
tokens are never confused. `context_window_tokens` is read from the file rather than
hardcoded per model.

An export may also carry `snapshots` — the message list as it stood at several points in
the run — which turns on the snapshot scrubber, so a compaction shows up as an event
instead of being inferred from whatever survived.

## API

- `POST /api/load {"path": "/abs/path/state.json"}` → window stats, per-message token
  counts and positions, totals by category
- `GET /api/message/{index}` → full text + token list `[{id, text}]`
- `POST /api/compact {"keep_last_n": 4, "threshold_pct": 80}` → simulate a context
  refresh: keep the system prompt + last N messages, collapse the older middle into one
  summary block (sized `summary_ratio` of what it replaces). Returns before/after window
  stats, tokens freed, and the post-compaction message list.
- `POST /api/export_gist {"mode": "summary"|"full", "public": false}` → create a
  GitHub Gist from the loaded state and return its `url` (see **Share via Gist**)

## Share via Gist

The **🔗 Share via Gist** button (next to the export buttons) uploads the loaded
context window to a GitHub Gist and copies the resulting URL to your clipboard — no
manual file upload. By default it shares a *sanitised summary* (window stats and a
per-message token table, **with message bodies omitted**) so conversation content
never leaks; `POST /api/export_gist {"mode": "full"}` uploads the raw `state.json`
instead.

The GitHub token is read **server-side only** from the `GIST_TOKEN` (or
`GITHUB_TOKEN`) environment variable — it never reaches the browser. Create a token
with the `gist` scope and start the backend with it set:

```bash
GIST_TOKEN=ghp_xxx .venv/bin/uvicorn main:app --port 8000
```

Gists are created secret (unlisted) by default; pass `{"public": true}` for a public
one. Without a token configured the endpoint returns `501` and the button reports
that it's not set up.

## File access scope

**By default the backend does not read files off its own filesystem at all.** Drop a
`state.json` onto the page (or use the file picker) and the browser uploads it — the
server never touches a path you name. That is the primary and default path, and it means
a default deployment has no file-read primitive to abuse.

Loading by server-side path is opt-in:

- Set `CV_ALLOW_LOCAL_PATHS=1` to enable it, and `CV_LOCAL_ROOT` to the single directory
  the loader may read (comma-separated for more than one; `ALLOWED_PATHS` is accepted as
  the legacy name). The default root is the `context_window/` project directory.
- Every path is resolved through symlinks before it is checked, so `..` traversal, an
  absolute path elsewhere, and a symlink inside the root pointing outside it are all
  rejected with `403`.
- The effective configuration is logged at startup, and `GET /api/health` reports it so
  the UI hides the path box when the feature is off.

The backend binds `127.0.0.1` by default (both `scripts/start_backend.sh` and
`python main.py`); set `HOST=0.0.0.0` only when you deliberately want it on the LAN.

## Compaction preview

After loading a state, the **Compaction preview** panel simulates what a context
refresh reclaims. Set how many trailing messages to keep and the "compact at N% full"
threshold, then **Simulate refresh** to see before/after window bars side by side, the
tokens freed, the % of window reclaimed, and how many messages collapse into the single
synthetic summary block. The system prompt and the trailing N messages are always kept
verbatim; everything between them is replaced by the summary.

## Tokenizers

Token counts use the tokenizer that matches the loaded state's `model`:

- **Open-weight** (Qwen, Llama, Mistral) — exact, via the model's own Hugging Face
  tokenizer (downloaded and cached on first use; needs `transformers`, which is in
  `requirements.txt`).
- **OpenAI** (GPT-4o / o-series → `o200k_base`, GPT-4 / 3.5 → `cl100k_base`) — exact,
  via the public local `tiktoken` encoding.
- **Claude, Gemini, or unknown** — there is *no* public local tokenizer, so counts
  fall back to a `cl100k_base` approximation. This is flagged in the UI (the
  tokenizer name turns amber and says "approximate") because it can be off by 10%+
  for Claude. For exact Claude/Gemini counts, use those providers' `count_tokens`
  APIs.

If `transformers` isn't installed or the tokenizer can't be fetched (offline, gated
repo), open-weight models degrade gracefully to the labelled approximation.
