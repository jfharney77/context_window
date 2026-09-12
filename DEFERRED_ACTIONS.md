# Deferred actions

Work the improvement spec calls for that was **not** performed here, because it is
irreversible from inside this session (deleting files, or editing something outside this
project). Everything below is staged, not done: the content that made each file worth
keeping has already been moved somewhere safe, so each deletion is now a one-line command
you can run after checking the note.

Nothing in this list has been executed. No file has been deleted, no history rewritten.

---

## 1. Delete the consolidated critique / improvement documents

**What:** remove `CRITIQUE_SPEC.md`, `CRITIQUE_SPEC_2.md`, `CRITIQUE_SPEC_3.md`,
`IMPROVEMENTS.md`, and `MULTI_VIEWER_SPEC.md` from the project root.

**Why the spec wants it:** improvement 5 — "the documentation outweighs the code and none
of it says what shipped". The root should hold `README.md`, `MANUAL.md`, `ROADMAP.md`,
`CHANGELOG.md`, and code.

**Check first:**
- `CHANGELOG.md` and `ROADMAP.md` (written in this session) carry the triaged content of
  all five. Read them and confirm nothing you still need is missing — in particular that
  every OPEN item you care about from `IMPROVEMENTS.md` made it into `ROADMAP.md`.
- `IMPROVEMENTS.md` is ~173 KB of design notes. Its *reasoning* is not reproduced in the
  roadmap, only its conclusions. If you may want that reasoning later, keep the file in
  git history — it is committed, so `git show <commit>:IMPROVEMENTS.md` retrieves it after
  deletion. Verify that before deleting: `git log --oneline -- IMPROVEMENTS.md`.
- `grep -rn "CRITIQUE_SPEC\|IMPROVEMENTS.md\|MULTI_VIEWER_SPEC" --include='*.md' --include='*.py' --include='*.jsx' .`
  and fix any surviving cross-reference first.

**Commands:**
```bash
cd /home/john/fable5/context_window
git rm CRITIQUE_SPEC.md CRITIQUE_SPEC_2.md CRITIQUE_SPEC_3.md IMPROVEMENTS.md MULTI_VIEWER_SPEC.md
git commit -m "Remove critique specs superseded by ROADMAP.md and CHANGELOG.md"
```

---

## 2. Delete `SECURITY_AUDIT_SPEC.md`

**What:** remove `SECURITY_AUDIT_SPEC.md` from the project root.

**Why the spec wants it:** same clause — the "Done when" lists only README, MANUAL,
ROADMAP, CHANGELOG, and code at the root.

**Check first:** all ten of its findings are triaged in `CHANGELOG.md` (nine shipped) and
`ROADMAP.md` (CSP headers, still open). Confirm you agree with that triage before
deleting; it is the only place the audit's conclusions now live outside git history.

**Commands:**
```bash
cd /home/john/fable5/context_window
git rm SECURITY_AUDIT_SPEC.md
git commit -m "Remove security audit spec; findings triaged into CHANGELOG and ROADMAP"
```

---

## 3. Delete or relocate `GITHUB_DEPLOYMENT.md`

**What:** `GITHUB_DEPLOYMENT.md` is operational runbook content, not a spec. It is *not*
superseded by the roadmap or the changelog, so deleting it loses real information.

**Why it is listed:** the "Done when" clause names only README, MANUAL, ROADMAP, CHANGELOG
and code at the root, so it has to move somewhere.

**Recommended:** move it under `docs/` rather than delete it.

**Check first:** confirm the GitHub Pages / GHCR steps it describes are still accurate
against `.gitlab-ci.yml` before you rely on it either way.

**Commands:**
```bash
cd /home/john/fable5/context_window
mkdir -p docs && git mv GITHUB_DEPLOYMENT.md docs/GITHUB_DEPLOYMENT.md
git commit -m "Move deployment runbook under docs/"
```

---

## 4. Update the `/langgraph-cv` skill to write the versioned export

**What:** the skill at `~/.claude/skills/langgraph-cv/SKILL.md` is outside this project and
was deliberately not modified. Its `export_state` template still writes the pre-versioning
shape, so an agent instrumented by the current skill produces a file this viewer loads as
a **legacy v1** export with every token count estimated.

**Why the spec wants it:** improvements 1 and 3 — the skill is the producer half of the
contract, and exact counts have to come from the exporter.

**What the skill needs to change**, in the `export_state` code block the skill tells you to
write into `cv_export.py`:

1. Add `"schema_version": 1` to the state dict.
2. Resolve the model's own tokenizer and stamp `token_count` on every message; record the
   tokenizer's name as `"tokenizer"` and whether it is exact as `"counts_exact"`.
3. Optionally append to `"snapshots"` on each incremental write, so the viewer's snapshot
   scrubber can show compaction as an event.

The reference implementation for all three already exists in this project's
[`cv_export.py`](cv_export.py) — `SCHEMA_VERSION`, `resolve_token_counter()`,
`annotate_token_counts()`, and `_build_state()`. The simplest fix is to have the skill tell
users to copy this project's `cv_export.py` rather than re-inline an older copy of it.

**Check first:** other projects consume this skill (DT-EdgeComputing spec 10 is named in
the improvement spec). The change is backward-compatible in both directions — this viewer
reads an unversioned file as v1, and the new fields are additive — but confirm no consumer
rejects unknown keys.

**Commands:** none staged. This is an edit to a file outside this project and needs your
sign-off:
```bash
$EDITOR ~/.claude/skills/langgraph-cv/SKILL.md
# then re-export from an instrumented agent and confirm:
#   python -c "import json; d=json.load(open('state.json')); print(d['schema_version'], d['counts_exact'])"
```

---

## 5. Not deferred — done in place

For the record, so you don't go looking for them:

- `POWERPOINT_SPEC.md` and `build_deck.py` were **moved** to `deck/` with `git mv`, not
  deleted. `context_visualizer_deck.pptx` moved with them.
- `ROADMAP.md` and `CHANGELOG.md` were **written**, with the triaged content of all five
  critique/improvement documents.
