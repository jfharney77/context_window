# PowerPoint Spec — Context Visualizer

A spec for a slide deck that explains the Context Visualizer project.

## Goal & audience
~10 slides / ~8 min for engineers building LangGraph (or other) LLM agents who want to *see*
what's in their agent's context window. Show the problem, the tool, and how to instrument an agent.

## Build notes
16:9; build with **python-pptx** or hand-author. The sibling `slides2video` project can narrate the
`.pptx` into a video. Diagrams from `README.md`; screenshots from the running viewer.

## Slide outline
1. **Title** — "Context Visualizer — see what's in your agent's context window."
2. **The problem** — Agent context is an opaque blob: hard to tell what's stuffed in, how it's
   divided, and where tokens (and cost) go.
3. **What it is** — A web viewer that reads a `state.json` snapshot of an agent's context and shows
   the breakdown by segment, with exact token counts and drill-in to any piece.
4. **How instrumentation works** — `cv_export.py` (paired with the `/langgraph-cv` skill) writes
   `state.json` from any LangGraph agent; the viewer loads it.
5. **Architecture** — FastAPI backend (`backend/`, port 8000) serving the snapshot + tokenization;
   React/Vite frontend (`frontend/`, port 5173).
6. **Key views** — segment composition, per-segment token counts, raw-token drill-in; multi-viewer
   for comparing snapshots (see `MULTI_VIEWER_SPEC.md`).
7. **Why it matters** — debug context bloat, prompt-caching prefixes, and runaway token cost.
8. **Demo** — load `sample_state.json`; walk a real breakdown.
9. **Security / hardening** — note `SECURITY_AUDIT_SPEC.md`; local-only viewer.
10. **Closing** — how to run (backend uvicorn + frontend dev), link `MANUAL.md`.

## Assets to capture
A `state.json` segment-breakdown screenshot, the token drill-in panel, and the
instrumentation flow (agent → `cv_export.py` → `state.json` → viewer).
