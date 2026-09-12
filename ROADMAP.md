# Roadmap

What is still open. Everything that shipped is in [`CHANGELOG.md`](CHANGELOG.md); how to
use what shipped is in [`MANUAL.md`](MANUAL.md).

This file replaces `CRITIQUE_SPEC.md`, `CRITIQUE_SPEC_2.md`, `CRITIQUE_SPEC_3.md`,
`IMPROVEMENTS.md`, `MULTI_VIEWER_SPEC.md` and `SECURITY_AUDIT_SPEC.md`, all of which were
triaged item by item. Of the 57 entries in `IMPROVEMENTS.md`, 50 had already shipped and 5
were duplicate re-logs of earlier entries; the rest are below.

---

## Now

### Finish the producer half of the versioned export

The viewer reads `schema_version`, `token_count`, `tokenizer`, `counts_exact` and
`snapshots`, and this project's `cv_export.py` writes all of them. The `/langgraph-cv`
skill at `~/.claude/skills/langgraph-cv/` still hands users an older inline copy of
`export_state`, so a freshly instrumented agent produces a legacy file with every count
estimated. Details and the exact change in
[`DEFERRED_ACTIONS.md`](DEFERRED_ACTIONS.md) §4.

### Emit snapshots from the exporter

`export_state_incremental` appends messages but never appends a snapshot, so the snapshot
scrubber only lights up for exports that build the array by hand. Give the incremental
exporter an opt-in "snapshot on every write" (or "snapshot when the message list shrinks",
which is the case that matters) so a live run records its own compactions.

### Keyboard navigation between message blocks

`ContextBar`'s own hint text promises <kbd>←</kbd>/<kbd>→</kbd> stepping between blocks and
nothing implements it — the handler covers <kbd>Enter</kbd>, <kbd>Space</kbd> and
<kbd>F2</kbd> only. Either implement the stepping or stop advertising it. From
`IMPROVEMENTS.md` ("[UX] Keyboard navigation between message blocks").

### Load shortcut

<kbd>Cmd/Ctrl+L</kbd> to focus the loader. The recents dropdown (`cv_recent_paths`) exists;
no key handler does. From `IMPROVEMENTS.md` ("faster repeated loading").

---

## Next

### Exact counts for Claude and Gemini

`resolve_tokenizer` falls back to cl100k for models with no public local tokenizer, and
cl100k undercounts Claude. `/api/compare_models` already refuses to hide this — it picks an
exact-tokenizer baseline, sets `comparison_mixes_approximate`, and marks cross-fidelity
deltas `delta_comparable: false` — but the honest fix is a real count. Item 5 of
`CRITIQUE_SPEC_2`, never done: when `ANTHROPIC_API_KEY` (or a Gemini key) is configured,
let `_summarize_for_model` call the provider's `count_tokens` API, cached by content hash,
and flip `tokenizer_approximate` to `False`. Strictly opt-in and offline-safe.

### Content-Security-Policy headers

The only finding from `SECURITY_AUDIT_SPEC.md` that never shipped (its #9, LOW). The
frontend sets no CSP, so an XSS bug would have no browser-level mitigation. Add the header
via FastAPI middleware or the reverse proxy that fronts a deployment.

### Multi-viewer follow-ups

The workspace shipped (N panels, per-panel sessions, grid/columns/tabs, persistence). The
"Future work" section of `MULTI_VIEWER_SPEC.md` did not:

- **Linked viewers** — opt-in synchronized scrubbing/replay across panels showing the same
  run at different steps.
- **Workspace sharing** — export/import a workspace definition (panels + sources) so a
  layout can be reproduced or handed to someone else.
- **Drag-to-reorder** panels, and saved layout presets.
- **"Compare selected panels"** — feed two open panels' loaded states straight into
  `/api/diff` without re-picking the files. Now that `/api/diff` returns a message-level
  diff and a common scale, this is mostly a wiring job.

---

## Later

### Finer-grained leftovers

Items whose parent feature shipped but whose last sub-bullet did not:

- **Notion export** does not handle Notion's 100-block-per-request limit; a very large
  conversation is truncated at 99 message rows rather than paginated.
- **Prometheus metrics** expose per-category totals but no per-tool-call breakdown.
- **Sibling-run discovery** scans a hardcoded list of sibling projects (`_SIBLING_SCAN`).
  It is now gated behind `CV_ALLOW_LOCAL_PATHS` and confined to the configured root, which
  makes it safe, but the list should be configuration rather than code.

### Deprecate `_build_summary`

`CRITIQUE_SPEC` unified the streaming and blocking load paths into `_build_summary_gen` but
deliberately left `_build_summary` in place for the one-shot callers (watch, diff,
snapshots, model compare). That is two tokenization loops to keep in sync again — the same
hazard the critique was about, at a smaller scale. Fold the one-shot callers onto the
generator and delete it.

---

## Documentation

`DEFERRED_ACTIONS.md` lists the file deletions this consolidation implies, each staged as a
command with what to check first. Once they are run, the root holds `README.md`,
`MANUAL.md`, `ROADMAP.md`, `CHANGELOG.md`, and code.
