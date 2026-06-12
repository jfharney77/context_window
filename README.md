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

Note: token counts use cl100k_base as a close approximation; local models (qwen,
llama) use their own tokenizers, so exact counts may differ by a few percent.
