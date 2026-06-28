# Critique & Spec 3

## Criticism

**The path allowlist that's meant to contain file access defaults to the entire `fable5` workspace root, so the load endpoints are a cross-project file read: any JSON file in any sibling project — configs, reports, exported state with embedded data — is readable through the visualizer's `path` parameter. The traversal check is correct; the scope it enforces is the problem.**

The allowlist is seeded with the workspace root three levels up from the backend (`main.py:81-86`):

```python
_ALLOWED_PATHS: list[Path] = [
    Path(p).resolve()
    for p in os.environ.get(
        "ALLOWED_PATHS",
        str(Path(__file__).resolve().parent.parent.parent),  # fable5 root
    ).split(...)
]
```

`Path(__file__).parent.parent.parent` resolves to `/home/john/fable5` — the parent of *every* project, not just `context_window`. `_validate_path` then admits anything under that tree (`main.py:358-371`):

```python
target = Path(raw).expanduser().resolve()
for allowed in _ALLOWED_PATHS:
    try:
        target.relative_to(allowed)
        return target          # any path inside fable5/ passes
    except ValueError:
        continue
raise HTTPException(403, ...)
```

The resolve-then-`relative_to` logic correctly blocks `../` traversal *out* of the tree — but the tree is the whole workspace. The load/precheck endpoints feed user-supplied paths straight into it and read the file (`main.py:1275-1279`, `1330-1338`):

```python
path = _validate_path(req.path)
...
raw = json.loads(path.read_text())
```

So a request like `POST /api/load {"path": "/home/john/fable5/key_manager/report.json"}` — or any of the dozens of `.json` files across the sibling projects (`report.json`, `package-lock.json`, exported run state, cached LLM payloads) — is read and returned. The visualizer only needs to read its own sample states and whatever the user explicitly points it at *within this project*; granting it the entire workspace is far more authority than the feature requires.

Two things make this more than theoretical:

1. **Default-wide, not opt-in.** The broad scope is the out-of-the-box default, not something an operator chose by setting `ALLOWED_PATHS`. Most users never set the env var, so every deployment ships with workspace-wide read.
2. **Bound to all interfaces.** The README runs the backend on `0.0.0.0:8000` (the project's `scripts/`), so on a shared machine or LAN this is a remotely reachable read of any JSON under `~/fable5` by anyone who can hit the port — a cross-project information disclosure from a tool that only ever needed to read its own `state.json` files.

The defect is least-privilege: a guard that *looks* like a sandbox ("Path not within allowed directories") actually authorizes the whole workspace, so it reads as safe while being broad.

---

## Spec

### Goal

Restrict file reads to what the visualizer legitimately needs — its own project tree and any directory an operator *explicitly* opts into — so a default deployment cannot read sibling projects' files.

### Approach

Narrow the default allowlist to the `context_window` project directory (where its sample states live), keep `ALLOWED_PATHS` as the explicit opt-in for anything broader, and bind the dev server to localhost by default. No change to the (correct) traversal-checking logic.

### Specific Changes

**1. `main.py` — narrow the default.** Change the `ALLOWED_PATHS` default from the fable5 root to the project root (`Path(__file__).resolve().parent.parent` — the `context_window/` dir), so out of the box only this project's files (its `sample_state.json`, `logs/`, any user states placed here) are readable. Operators who need to load states from elsewhere set `ALLOWED_PATHS` explicitly.

**2. `main.py` — log the effective scope at startup.** Emit a clear startup line listing the resolved `_ALLOWED_PATHS`, so an operator who broadened it (or left it default) can see exactly what is readable.

**3. `scripts/` — bind to localhost by default.** Default the backend host to `127.0.0.1`; require an explicit flag/env (`HOST=0.0.0.0`) to expose it on all interfaces. A file-reading dev tool should not be LAN-reachable by accident.

**4. Docs.** Note in README/MANUAL that `ALLOWED_PATHS` controls which directories the loader may read and that the default is the project directory; broadening it grants read access to those trees.

### Acceptance Criteria

1. With no `ALLOWED_PATHS` set, `POST /api/load` for a path inside a sibling project (e.g. `../key_manager/report.json`) returns 403; a path inside `context_window/` (e.g. its `sample_state.json`) succeeds.
2. Setting `ALLOWED_PATHS=/home/john/fable5` restores the previous broad behavior (explicit opt-in still works).
3. Startup logs the resolved allowlist.
4. The dev server binds `127.0.0.1` unless `HOST=0.0.0.0` is set.
5. Existing tests that load sample state from within the project pass unchanged; a new test asserts a sibling-project path is rejected under the default allowlist.
