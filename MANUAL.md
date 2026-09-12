# Context Visualizer — Instruction Manual

A tool for **seeing inside an LLM agent's context window**: what's loaded into it, how
it's divided by message and role, the exact tokens in any piece, and how it would change
under compaction, trimming, a different model, or a different run.

It reads the `state.json` written by `cv_export.py` (the `/langgraph-cv` skill
instruments any LangGraph agent to export one). The backend is FastAPI; the frontend is
React/Vite.

---

## 1. What it's for

When a homegrown agent misbehaves — runs out of context, gets expensive, or drifts — you
usually can't see *why*, because the context window is opaque. The Context Visualizer
turns a captured `state.json` into a visual, token-accurate, interactive picture so you
can answer:

- What is actually taking up the window? (system prompt vs. tool results vs. AI turns)
- How close am I to the limit, and what would a context refresh reclaim?
- Which messages are the heaviest, and how could I cut them?
- How would the same conversation fit a different model's window?
- Where did two runs / two branches diverge?

---

## 2. Quick start

```bash
# Backend (port 8000)
cd backend && .venv/bin/uvicorn main:app --port 8000

# Frontend (port 5173)
cd frontend && npm run dev
```

Or use the helper scripts:

```bash
scripts/start_all.sh     # starts backend + frontend
scripts/stop_all.sh      # stops both
```

Open **http://localhost:5173**, then:

- **Drop a `state.json` onto the page** (or click the drop zone to browse). This is the
  default and only path in a stock install — the browser reads the file and posts its
  contents, so the backend never opens a path you name.
- To load from a **server-side path** instead, start the backend with
  `CV_ALLOW_LOCAL_PATHS=1` (and `CV_LOCAL_ROOT` set to the directory holding your exports);
  the path box, the **Load sample** button for the bundled researcher → analyst → writer
  run (`sample_state.json`), and the sibling-run browser then appear. See §13.

---

## 3. The `state.json` format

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

- `model` selects the tokenizer (see §9).
- `context_window_tokens` sets the size of the window bar.
- `tools` is optional metadata; tool calls are read from each AI message's `tool_calls`.

---

## 4. Core views

### Context window layout
One horizontal bar representing the full window (e.g. 32,768 tokens). Each block is one
message in conversation order, width proportional to its token count, colored by kind:
system prompt, human turns, AI responses, AI tool calls, tool results, and the remaining
free space.

### Legend
Token totals per category, plus used / free / % used of the window.

### Messages timeline
Every message listed with role, tool name (if any), token count, and a text preview.

### Drill-down (Message Detail)
Click any block in the bar or any row in the timeline to open the full message. Toggle
between:
- **Text** — the raw message content.
- **Tokens** — the actual BPE tokens, each rendered as a chip with its token id on hover
  (`·` = space, `⏎` = newline). The tokenizer used matches the loaded model (§9).

---

## 5. Sessions

The tool is multi-session: you can load several states and switch between them.

- **New session** — `POST /api/session`
- **List sessions** — `GET /api/sessions`
- **Delete a session** — `DELETE /api/session/{sid}`

Each session holds its own loaded state, tokenizer, and annotations.

---

## 6. Compaction & trimming

These simulate ways to reclaim window space; none of them mutate your real agent — they
preview what *would* happen.

### Compaction preview / Simulate refresh
`POST /api/compact`, `POST /api/compaction_preview` — keep the system prompt + the last N
messages verbatim, collapse the older middle into a single synthetic summary block (sized
`summary_ratio` of what it replaces). Set **keep_last_n** and the **"compact at N% full"
threshold**, then see before/after window bars side by side, tokens freed, % of window
reclaimed, and how many messages collapse into the summary.

### Trim to fit
`POST /api/trim_to_fit` — computes the **minimal set of oldest non-system messages** to
remove so the conversation fits under a target. Answers "what's the least I can drop to
get under the limit?"

### Retry planner
`POST /api/retry_planner` — suggests cheaper **mechanical rewrites** for the run's heaviest
messages (e.g. trimming bulky tool results), so you can shrink the window without losing
meaning.

---

## 7. Comparison tools

- **Range compare** (`POST /api/range_compare`) — compare two selected spans of the *same*
  conversation side by side.
- **Diff** (`POST /api/diff`) — compare two `state.json` files side by side. Both window
  bars are drawn against a **common scale** (the larger of the two windows), so their
  lengths are directly comparable even across models; a run whose own window is smaller
  shows the remainder as out-of-bounds rather than as free space it doesn't have.
  Underneath, a **message diff** aligns the two runs turn by turn and marks each one
  added, removed, changed, or unchanged, with both sides' token counts and a signed
  delta — plus added/removed/net totals per category, which is how you answer "what did
  compaction actually remove".
- **Branch compare** (`POST /api/branch_compare`) — compare two alternate conversation
  branches and locate the message where they diverge.
- **Model compare** (`POST /api/compare_models`) — show how the *same* conversation
  occupies the context window across different models (different window sizes and
  tokenizers).

---

## 8. Live monitoring & replay

### Live watch
- **SSE**: `GET /api/watch/stream?path=...&interval_ms=500` — polls the file and emits an
  event only when its mtime changes (idle files are cheap).
- **WebSocket**: `GET /api/watch/ws` — same idea over a socket.

Use this to watch an agent's context grow in real time as it writes `state.json`.

### Replay
`GET /api/replay/{step}` returns a synthetic snapshot containing only `messages[0..step]`,
so you can scrub the conversation forward step by step and watch the window fill. Driven by
the **Replay controls** and **timeline scrubber** in the UI.

---

## 9. Tokenizers

Token counts use the tokenizer matching the loaded state's `model`:

- **Open-weight** (Qwen, Llama, Mistral) — exact, via the model's own Hugging Face
  tokenizer (downloaded and cached on first use; needs `transformers`).
- **OpenAI** (GPT-4o / o-series → `o200k_base`; GPT-4 / 3.5 → `cl100k_base`) — exact, via
  local `tiktoken`.
- **Claude, Gemini, or unknown** — no public local tokenizer exists, so counts fall back to
  a `cl100k_base` **approximation**. This is flagged in the UI (tokenizer name turns amber,
  "approximate") because it can be off by 10%+ for Claude. For exact counts, use those
  providers' `count_tokens` APIs.

`POST /api/retokenize` re-runs tokenization (e.g. after changing the model/tokenizer).

If `transformers` isn't installed or a tokenizer can't be fetched (offline, gated repo),
open-weight models degrade gracefully to the labelled approximation.

### Measured vs estimated counts

The app's job is to be precise about context, so it distinguishes counts it *measured*
from counts it *guessed*:

- A message that arrives with a `token_count` is **measured** — that is the exporter's
  count from the model's own tokenizer.
- A message without one is **estimated**: the viewer counts it with whatever tokenizer it
  could resolve for the model.

Estimated blocks are drawn hatched with a dashed outline, in the main bar and in the diff
mini-bars, and their tooltip says why. A badge above the bar states whether the whole
state is exact (`counts_exact`), and the legend gains a measured/estimated key whenever
it isn't. To get exact counts everywhere, re-export with a current `cv_export.py` — it
stamps every message and records which tokenizer it used.

### Fallback multiplier
When even the approximation isn't available, a whitespace words→tokens multiplier is used.
- `GET /api/settings/fallback_multiplier` — current value + bounds.
- `PUT /api/settings/fallback_multiplier` — tune it.

---

## 10. Annotations, bookmarks & sibling runs

- **Annotations** (`GET`/`PUT /api/annotations`) — attach notes to messages; persisted per
  session. Surfaced via the **Annotation panel**.
- **Bookmarks** — flag messages of interest via the **Bookmark panel**.
- **Sibling runs** (`GET /api/sibling_runs`) — scans sibling project directories for other
  loadable `state.json` files so you can quickly jump between related runs.

---

## 11. Visual analysis panels

### Snapshot scrubber
Appears only when the loaded export carries more than one snapshot (see §3). One
thumbnail bar per step plus a slider; selecting a step shows its window bar, its totals,
and the per-category delta against the previous step. A step that sheds tokens is flagged
as a compaction — so compaction is something you *see happen* rather than something you
infer from what survived.


In addition to the main bar, the UI offers:

- **Token density heatmap** — where tokens concentrate across the conversation.
- **Token velocity** — how fast the window fills over the run.
- **Tool-call graph** — the structure of tool calls and their results.
- **Timestamp timeline** — messages laid out over wall-clock time (when timestamps exist).
- **Role theme picker** — recolor categories.
- **Redactor panel** — hide/redact sensitive content before sharing/exporting.
- **Accessibility audit panel** — checks the rendered view for accessibility issues.

---

## 12. Exporting & sharing

- **Markdown** — `POST /api/export_markdown`
- **CSV** — `GET /api/export_csv` (per-message token table)
- **Image** — export the visualization as an image (**Export image**)
- **GitHub Gist** — `POST /api/export_gist` (see below)
- **Notion** — `POST /api/export_notion`
- **Slack** — `POST /api/export_slack`
- **File as bug** — `POST /api/file_as_bug` builds a prefilled **Linear/Jira** ticket for a
  specific message.

### Share via Gist (privacy note)
The **🔗 Share via Gist** button uploads the loaded context to a GitHub Gist and copies the
URL. By **default it shares a sanitised summary** (window stats + per-message token table,
**message bodies omitted**) so content never leaks; pass `{"mode": "full"}` to upload the
raw `state.json`.

The GitHub token is read **server-side only** from `GIST_TOKEN` (or `GITHUB_TOKEN`) — it
never reaches the browser. Create a token with the `gist` scope:

```bash
GIST_TOKEN=ghp_xxx .venv/bin/uvicorn main:app --port 8000
```

Gists are secret (unlisted) by default; pass `{"public": true}` for a public one. Without a
token the endpoint returns `501` and the button reports it's not set up.

> Many export targets (Notion, Slack, Gist) need their own credentials configured
> server-side; if a target isn't configured the endpoint reports that it's unavailable.

---

## 13. Settings, health & operations

- `GET /api/health` — liveness.
- `GET /api/precheck` and `GET /api/settings/size_precheck` — large-file warning threshold
  and parse-time calibration, so very large `state.json` files warn before loading.
- `GET /metrics` — Prometheus metrics for the backend.
- CI is configured in `.gitlab-ci.yml`; backend tests live in `backend/test_main.py`.

### File access scope (`CV_ALLOW_LOCAL_PATHS`, `CV_LOCAL_ROOT`)

The default way to load a state is to **upload it**: drop a `state.json` onto the page or
use the file picker, and the browser posts its contents to `/api/load_content`. The
server reads nothing off its own filesystem, so there is no path to point anywhere.

Asking the server to open a path is opt-in, because that is a file-read primitive as soon
as anyone but you can reach the port:

- `CV_ALLOW_LOCAL_PATHS=1` enables it. Unset (the default), `/api/load`,
  `/api/load_stream`, `/api/precheck`, `/api/diff` and the watchers all refuse a path with
  `403` and tell you to upload instead, and the UI hides the path box entirely.
- `CV_LOCAL_ROOT` is the directory the loader may read when enabled (comma-separated for
  several; `ALLOWED_PATHS` is the legacy name for the same setting). It defaults to the
  `context_window/` project directory.
- Paths are resolved through symlinks before they are checked, so `..` traversal, an
  absolute path elsewhere, a symlink inside the root pointing out, and a symlinked
  subdirectory are all rejected.

The effective configuration is logged at startup and reported by `GET /api/health`. The
backend binds `127.0.0.1` by default; set `HOST=0.0.0.0` to expose it on the LAN
deliberately.

---

## 14. API reference (summary)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/health` | Liveness |
| GET/PUT | `/api/settings/fallback_multiplier` | Whitespace fallback multiplier |
| GET | `/api/settings/size_precheck` | Large-file warning threshold |
| GET | `/api/precheck` | Pre-load size/parse check |
| POST | `/api/session` | Create session |
| GET | `/api/sessions` | List sessions |
| DELETE | `/api/session/{sid}` | Delete session |
| POST | `/api/load` | Load state by file path |
| POST | `/api/load_content` | Load state by raw JSON |
| GET | `/api/load_stream` | Streamed load |
| POST | `/api/compact` | Simulate compaction |
| POST | `/api/compaction_preview` | Before/after compaction preview |
| POST | `/api/trim_to_fit` | Minimal messages to drop to fit |
| POST | `/api/retry_planner` | Cheaper rewrites for heavy messages |
| GET | `/api/watch/stream` | Live SSE of window stats |
| WS | `/api/watch/ws` | Live WebSocket of window stats |
| GET | `/api/message/{index}` | Full text + token list |
| POST | `/api/retokenize` | Re-tokenize loaded state |
| POST | `/api/range_compare` | Compare two spans of one run |
| POST | `/api/diff` | Compare two state files |
| POST | `/api/branch_compare` | Find branch divergence |
| POST | `/api/compare_models` | Same convo across models |
| POST | `/api/export_markdown` | Export Markdown |
| GET | `/api/export_csv` | Export CSV |
| POST | `/api/export_gist` | Share via GitHub Gist |
| POST | `/api/export_notion` | Export to Notion |
| POST | `/api/export_slack` | Export to Slack |
| POST | `/api/file_as_bug` | Prefilled Linear/Jira ticket |
| GET | `/api/snapshots` | Per-snapshot summaries + step deltas |
| GET | `/api/replay/{step}` | Snapshot of messages[0..step] |
| GET/PUT | `/api/annotations` | Read/write annotations |
| GET | `/api/sibling_runs` | Discover related state.json files |
| GET | `/metrics` | Prometheus metrics |

---

## 15. Typical workflows

**Debug "context overflow":** Load the run → read the layout bar and legend to see what
dominates → open the heaviest blocks → run **Trim to fit** or **Compaction preview** to see
what reclaims enough space → use **Retry planner** for rewrite suggestions.

**Pick a model:** Load the run → **Model compare** to see whether it fits each candidate's
window and how token counts shift.

**Investigate a regression:** Load both runs → **Diff** (or **Branch compare**) to find
where they diverge → annotate the culprit message → **File as bug**.

**Watch a live agent:** Point **Live watch** at the `state.json` your agent writes → see the
window fill in real time → **Replay** afterward to step through it.
