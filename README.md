# Context Visualizer

Visualize the context window of a homegrown LangGraph agent: what's stuffed into it,
how it's divided, and the actual tokens inside any piece of it.

Reads the `state.json` written by `cv_export.py` (see the `/langgraph-cv` skill, which
instruments any LangGraph agent to export it).

## Run

```bash
# backend (port 8000)
cd backend && .venv/bin/uvicorn main:app --port 8000

# frontend (port 5173)
cd frontend && npm run dev
```

Open http://localhost:5173, paste the absolute path to a `state.json`, click **Load**
(or click **Load sample** for the bundled researcher → analyst → writer run).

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
  "model": "qwen2.5",
  "context_window_tokens": 32768,
  "tools": ["web_search"],
  "messages": [
    {"role": "system", "content": "..."},
    {"role": "human", "content": "..."},
    {"role": "ai", "content": "...", "tool_calls": [{"name": "web_search", "args": {}}]},
    {"role": "tool", "tool_name": "web_search", "content": "..."}
  ]
}
```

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

`POST /api/load` reads a `state.json` from a server-side path. To keep that from
becoming an arbitrary file read, the loader only opens files inside the directories
named by the `ALLOWED_PATHS` environment variable.

- **Default:** the `context_window/` project directory — so out of the box only this
  project's own files (its `sample_state.json`, `logs/`, any states you drop in here)
  are readable. A path inside a sibling project is rejected with `403`.
- **Broadening it:** set `ALLOWED_PATHS` to a comma-separated list of directories to
  permit loading from elsewhere (e.g. `ALLOWED_PATHS=/home/john/fable5` restores
  workspace-wide read). Whatever trees you list become readable through the loader, so
  scope it to what you actually need.

The effective allowlist is logged at startup so you can see exactly what is readable.

The dev script (`scripts/start_backend.sh`) binds the backend to `127.0.0.1` by
default; set `HOST=0.0.0.0` only when you deliberately want it reachable on the LAN.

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
