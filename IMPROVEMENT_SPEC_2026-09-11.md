# Improvement Spec — context_window
**Date:** 2026-09-11

Context Visualizer: reads the `state.json` written by `cv_export.py` (the `/langgraph-cv`
skill) and renders a LangGraph agent's context window — layout bar, per-category token
legend, message timeline, token inspection. FastAPI backend (one `main.py`), React/Vite
frontend, GitLab CI. Consumed by DT-EdgeComputing spec 10.

## 1. Version the `state.json` contract

**Problem.** This app's entire input is a file format produced by a skill in a different
place (`~/.claude/skills/langgraph-cv/`) and consumed by at least two projects. There is no
schema and no version field, so a skill update can break every consumer silently.

**Do.**
- Add `schema_version` to the export and a JSON Schema in `backend/schema/state-v1.json`.
- Validate on load; on mismatch show a specific message ("exported by langgraph-cv v1, this
  viewer expects v2 — upgrade the skill") rather than a blank render.
- Check in fixture files for every supported version under `backend/fixtures/` and test
  loading each.

**Done when.** Loading an old export gives an actionable message, and the skill and viewer
can be upgraded independently.

## 2. Stop trusting a user-supplied absolute path

**Problem.** The workflow is "paste the absolute path to a `state.json`, click Load" — the
backend then reads an arbitrary path off the filesystem. Locally that is merely sloppy;
the moment this is exposed on a LAN or deployed (there is a GitLab CI pipeline) it is a
file-read primitive.

**Do.**
- Add file upload as the primary path (drag a `state.json` onto the page), keeping local
  path loading behind an explicit `CV_ALLOW_LOCAL_PATHS=1` with a configured root directory.
- When enabled, resolve and confine paths to that root, and refuse symlinks that escape it.
- Bind to `127.0.0.1` by default.

**Done when.** The default configuration cannot read a file outside its allowed root.

## 3. Make token counts real, per model

**Problem.** The window bar is drawn against a fixed window (e.g. 32,768 for qwen2.5) and
block widths are proportional to token counts. If those counts are estimates, every visual
claim the app makes is approximate in a way the UI doesn't admit — and this app's whole job
is to be precise about context.

**Do.**
- Have the exporter record the tokenizer used and the exact per-message token counts from
  the model's own tokenizer; fall back to an estimate only when unavailable.
- Carry a `counts_exact: bool` through to the UI and mark estimated bars visually (hatched)
  with a tooltip.
- Read the window size from the export rather than hardcoding it per model.

**Done when.** A viewer can tell at a glance whether they're looking at measured or
estimated tokens.

## 4. Support comparing two runs

**Problem.** The interesting questions are differential — "what did compaction remove",
"why did this run overflow and that one didn't", "what changed when I added the tool". A
single-state viewer can't answer any of them, and the multi-viewer intent already exists as
`MULTI_VIEWER_SPEC.md` without being built.

**Do.**
- Load two `state.json` files side by side with aligned window bars on a common scale.
- Add a message-level diff: added, removed, changed, with token deltas per category.
- Add a timeline scrubber when an export contains multiple snapshots, so compaction is
  visible as an event rather than inferred.

**Done when.** Two runs can be opened together and the token delta per category is one glance.

## 5. Consolidate the three critique specs and the improvements file

**Problem.** `CRITIQUE_SPEC.md`, `_2`, `_3`, `IMPROVEMENTS.md`, `MULTI_VIEWER_SPEC.md`,
`POWERPOINT_SPEC.md`, and `MANUAL.md` sit at the root of a project whose backend is a single
`main.py`. The documentation outweighs the code and none of it says what shipped.

**Do.**
- Triage all four critique/improvement documents into done/dropped/open.
- Keep `MANUAL.md` (user-facing), one `ROADMAP.md` (open items, including the multi-viewer
  work above), and one `CHANGELOG.md`. Delete the rest.
- Move `POWERPOINT_SPEC.md` and `build_deck.py` under `deck/`.

**Done when.** The root holds README, MANUAL, ROADMAP, CHANGELOG, and code.
