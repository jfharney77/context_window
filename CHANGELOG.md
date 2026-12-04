# Changelog

What has actually shipped. Open work is in [`ROADMAP.md`](ROADMAP.md).

Written by triaging `CRITIQUE_SPEC.md`, `CRITIQUE_SPEC_2.md`, `CRITIQUE_SPEC_3.md`,
`IMPROVEMENTS.md`, `MULTI_VIEWER_SPEC.md` and `SECURITY_AUDIT_SPEC.md` entry by entry
against the code. Dates before 2026-09-11 are approximate: the source documents recorded
what was proposed, not when it landed, so earlier entries are grouped by theme rather than
by day.

---

## 2026-12-04

### Backend tests gate every deploy

- `.gitlab-ci.yml` gains a `test-backend` job that runs the whole pytest suite on Python 3.12
  in every pipeline. Both Railway deploys now wait for it, so a failing test stops the release.
- The job clears the app's own settings (`API_KEY`, `CV_LOCAL_ROOT` and the rest) before
  running, caches pip and the tokenizer downloads, and publishes a JUnit report.
- Spec: `specs/2026-12-04_1808_backend-tests-before-deploy.md`.

## 2026-09-11

### The `state.json` contract is versioned

The app's entire input is a format produced by the `/langgraph-cv` skill and consumed by at
least two projects, and nothing said which version a file was.

- `backend/schema/state-v1.json` is the contract, checked in.
- Both loader paths validate version and structure before tokenizing. A file declaring a
  version the viewer can't read is refused with a message naming both sides and which half
  to upgrade, rather than rendering a blank window.
- A file with no `schema_version` is read as v1, so every export written before this keeps
  loading.
- `backend/fixtures/` holds one file per supported version; the test suite loads each.
- `jsonschema` is an optional dependency — without it the structural checks that prevent a
  crashing parse still run.

### Local file reading is off by default

Previously the workflow was "paste an absolute path, click Load", and the backend read it.

- Uploading is now the primary and default path; the drop zone sits above the loader and
  works whether or not path loading is available.
- Server-side path loading requires `CV_ALLOW_LOCAL_PATHS=1`, with `CV_LOCAL_ROOT` naming
  the one directory it may read (`ALLOWED_PATHS` kept as the legacy name). **The default
  configuration cannot read any file off the filesystem.**
- Paths are resolved through symlinks before checking, so `..` traversal, an absolute path
  elsewhere, a symlink inside the root pointing out, a symlinked subdirectory, and a
  sibling directory sharing a name prefix are all refused.
- `/api/health` reports the capability, so the UI hides the path box and the sibling-run
  browser instead of offering controls that can only `403`.
- The sibling-run scan follows the same switch and is confined to the same root — it
  reports other projects' filenames, so it had no business running when path loading is
  off.
- `python main.py` binds `127.0.0.1` by default, matching `scripts/start_backend.sh`.

### Measured tokens are distinguishable from estimated ones

The window bar's widths are only as trustworthy as its counts, and the UI didn't admit
which was which.

- `cv_export.py` resolves the model's own tokenizer (transformers, then tiktoken, then a
  whitespace estimate), stamps an exact `token_count` on every message, and records
  `tokenizer` and `counts_exact` in the file.
- `counts_exact` is carried through to the UI. It is false if any message was estimated
  locally *or* the exporter said its own counts were approximate.
- Estimated blocks are hatched with a dashed outline in the main bar and the diff
  mini-bars, with a tooltip saying why, and the legend gains a measured/estimated key. A
  badge above the bar states which kind of numbers you are looking at.
- The window size is read from the export, falling back to the per-model table only when
  the file doesn't say.

### Two runs can be compared properly

- `/api/diff` returns `message_diff`: the two runs aligned turn by turn on message
  identity, each classified added / removed / changed / unchanged with both sides' token
  counts and a signed delta, plus added/removed/net totals per category. A replaced pair
  with matching roles is one `changed` row, not an unrelated removal and addition.
- `/api/diff` returns `common_window_tokens`, and both bars are drawn against it — so two
  runs on different models are directly comparable, and a run with a smaller window shows
  the remainder as out-of-bounds rather than as free space it doesn't have.
- New `/api/snapshots` summarizes each snapshot an export carries, with deltas against the
  previous step, flagging any step that sheds tokens as a compaction.
- New snapshot scrubber renders a thumbnail per step, a slider, and the selected step's
  per-category delta — so compaction is an event you watch happen rather than one you infer
  from the survivors.

### Documentation consolidated

Five spec/critique documents triaged into this file and `ROADMAP.md`; `MANUAL.md` and
`README.md` updated for everything above; `POWERPOINT_SPEC.md`, `build_deck.py` and the
built deck moved under `deck/`. Deletions are staged in `DEFERRED_ACTIONS.md`.

---

## Earlier — security hardening

From `SECURITY_AUDIT_SPEC.md`. Nine of its ten findings shipped; CSP headers (its #9, LOW)
did not and are in the roadmap.

- **Path traversal (#1)** — `_validate_path()` resolves and confines every user-supplied
  path; later narrowed from the workspace root to the project directory, and now gated off
  by default (above).
- **Arbitrary file write (#2)** — `/api/trim_to_fit`'s `state_trimmed.json` write goes
  through the same guard, as does the annotations sidecar.
- **No authentication (#3)** — optional `API_KEY`; when set, `Authorization: Bearer` is
  required on every endpoint. Unset means local dev mode.
- **No rate limiting (#4)** — `slowapi`, with `RATE_LIMIT_DEFAULT` / `RATE_LIMIT_HEAVY`.
  Degrades to a no-op stub if the package is absent.
- **CORS not configurable (#5)** — `CORS_ORIGINS` env var.
- **WebSocket had no auth (#6)** — `/api/watch/ws` validates the key from a query
  parameter, since WebSockets can't carry the header.
- **Unbounded payload (#7)** — `/api/load_content` capped at `MAX_CONTENT_SIZE` (50 MB).
- **Sibling scan disclosure (#8)** — auth-gated, and now off unless local paths are on.
- **Audit logging (#10)** — loads, compactions and exports are logged; a separate
  `context_window.load` logger warns when a load fell back to estimation.

## Earlier — correctness

- **Unified load paths** (`CRITIQUE_SPEC`) — `_build_summary_streaming` was a 110-line
  reimplementation of `_build_summary` that silently dropped per-message token ids, the
  `partial_retokenize` optimization, and the `prev_tokens` snapshot, for the path every
  normal session used. Both now drive one generator, `_build_summary_gen`.
- **Tokenizer-fair model comparison** (`CRITIQUE_SPEC_2`) — `/api/compare_models` ranked
  models across tokenizers of different fidelity, so "most efficient model" could be an
  artifact of cl100k undercounting Claude. The baseline now prefers an exact-tokenizer
  model, the response carries `comparison_mixes_approximate` and `approximate_models`, and
  each row carries `delta_comparable`; the UI renders cross-fidelity deltas as estimates.
  Its one remaining item (provider `count_tokens` APIs) is in the roadmap.
- **Narrowed file-read scope** (`CRITIQUE_SPEC_3`) — the allowlist defaulted to the whole
  `fable5` workspace, making the loader a cross-project file read. Narrowed to the project
  directory, scope logged at startup, dev server bound to loopback.
- **Partial retokenization** — an edited message re-encodes only the changed span against
  the previous encoding, with the reuse reported in the summary.
- **Per-session snapshots** — the partial-retokenization store lives on the session, so one
  client's reload can't skew another's stats.
- **Test isolation** — the shared `_MSG_CACHE` let one test warm the cache for another;
  the fixture now clears the process-global caches and the default session per test.

## Earlier — multi-viewer workspace

`MULTI_VIEWER_SPEC.md`, built. The backend was already multi-session; the frontend was
single-session by construction.

- `makeApi(sessionId)` replaced the global `fetch` monkeypatch, so every panel carries its
  own `X-Session-Id` and no component reads a global session id.
- `Workspace.jsx` holds 1..N `Viewer` panels with add/remove, grid / columns / tabs layout,
  per-panel labels defaulting to the model name, and `sessionStorage` persistence across
  reload.
- Closing a panel frees its server session; an evicted session is transparently recreated
  and its source re-loaded.

Its "Future work" items are in the roadmap.

## Earlier — features

From `IMPROVEMENTS.md`, all shipped:

- **Loading** — streaming load over SSE with a progress bar, raw-content upload,
  drag-and-drop, large-file size pre-check with a parse-time estimate, recents, sibling-run
  discovery.
- **Compaction** — simulate a refresh, before/after preview, trim-to-fit, retry planner
  with cheaper rewrites for heavy messages.
- **Comparison** — range compare (two spans of one run), file diff with a word-level
  system-prompt diff, branch compare with fork-point detection, multi-model compare.
- **Live** — file-watch Live Monitor over SSE and WebSocket with poll-cadence control, and
  conversation replay.
- **Views** — timestamp timeline, token velocity, token-density heatmap with an absolute
  scale, timeline scrubber, tool-call graph, collapsible tool-call groups, saved filter
  presets.
- **Annotation** — sticky notes with a server-side sidecar, per-message bookmarks.
- **Export** — Markdown, CSV, PNG/SVG (dark variant, copy, 1×/2×/4×), GitHub Gist, Notion,
  Slack, prefilled Linear/Jira tickets.
- **Tokenizers** — per-model resolution via transformers/tiktoken, an approximate badge
  when neither is exact, and a tunable whitespace fallback multiplier.
- **Presentation** — light/dark/system theming, a percent-used colour cue, a category
  tooltip legend, a WCAG 2.1 pass with a self-report panel.
- **Operations** — session create/list/delete/ping, `/api/health`, Prometheus `/metrics`.
