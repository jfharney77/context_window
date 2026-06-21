# Security Audit Spec — context_window

Comprehensive security vulnerability assessment of the context_window backend, with prioritized mitigations.

---

## HIGH Severity

### 1. Arbitrary File Read via Path Endpoints
- **Location**: `backend/main.py` — `/api/load`, `/api/load_stream`, `/api/watch/stream`, `/api/watch/ws`, `/api/diff`, `/api/branch_compare`, `/api/compare_models`
- **Risk**: User-supplied `path` is passed to `Path(req.path).expanduser()` with no restriction. An attacker can read any file on the filesystem (e.g. `/etc/passwd`, `~/.ssh/id_rsa`, `~/.bashrc`).
- **Mitigation**: Create a `_validate_path()` helper that resolves the path and verifies it falls within an `ALLOWED_PATHS` directory allowlist. Reject symlinks that escape the allowed tree.

### 2. Arbitrary File Write via `/api/trim_to_fit`
- **Location**: `backend/main.py:870`
- **Risk**: Writes `state_trimmed.json` next to the loaded file. If the loaded path was outside the project tree (e.g. `/etc/`), the write goes there too.
- **Mitigation**: Apply the same `_validate_path()` guard to the write location. Only write within allowed paths.

### 3. No Authentication / Authorization
- **Location**: `backend/main.py` — all endpoints
- **Risk**: Anyone with network access can load server-side files, watch live state, export data, and trigger CPU-intensive tokenization.
- **Mitigation**: Add optional `API_KEY` env var. When set, require `Authorization: Bearer <key>` on all endpoints. When unset, allow open access (local dev mode).

### 4. No Rate Limiting
- **Location**: All endpoints
- **Risk**: CPU-intensive endpoints (`/api/load`, `/api/compact`, `/api/compare_models`, `/api/retry_planner`) can be flooded to exhaust CPU.
- **Mitigation**: Add `slowapi` middleware with configurable per-endpoint rate limits.

---

## MEDIUM Severity

### 5. CORS Not Configurable
- **Location**: `backend/main.py:183-192`
- **Risk**: Hardcoded to `localhost:5173/5174`. Production deployments require different origins but can't change them without code edits.
- **Mitigation**: Add `CORS_ORIGINS` env var (default: current 4 localhost origins).

### 6. WebSocket Has No Auth
- **Location**: `backend/main.py:1233` — `/api/watch/ws`
- **Risk**: WebSocket endpoint accepts connections from any client with no authentication.
- **Mitigation**: Validate API key from query parameter on WebSocket connect.

### 7. Unbounded JSON Payload on `/api/load_content`
- **Location**: `backend/main.py:565`
- **Risk**: The `text` field can be arbitrarily large. A multi-GB string could OOM the server.
- **Mitigation**: Cap `len(req.text)` to a configurable `MAX_CONTENT_SIZE` (default 50 MB).

### 8. Sibling Scan Information Disclosure
- **Location**: `backend/main.py:2021` — `/api/sibling_runs`
- **Risk**: Exposes project structure and file names from sibling directories.
- **Mitigation**: Only scan within `ALLOWED_PATHS`. Auth-gate the endpoint.

---

## LOW Severity

### 9. No Content-Security-Policy Headers
- **Location**: Frontend
- **Risk**: Without CSP headers, XSS vulnerabilities have no browser-level mitigation.
- **Mitigation**: Add CSP headers via reverse proxy or FastAPI middleware.

### 10. No Audit Logging
- **Location**: All mutation endpoints
- **Risk**: No record of what files were loaded, by whom, or when.
- **Mitigation**: Log file loads, compactions, and exports with timestamp and client info.

---

## Implementation Priority

| Priority | Items | Effort |
|----------|-------|--------|
| **P0 — Do first** | #1 Path traversal, #2 File write guard, #3 API key auth, #4 Rate limiting | ~2 hours |
| **P1 — Soon** | #5 CORS config, #6 WS auth, #7 Payload cap | ~1 hour |
| **P2 — Backlog** | #8 Sibling scan, #9 CSP, #10 Audit logging | ~1 hour |

---

## Recommended New Dependencies

| Package | Purpose |
|---------|---------|
| `slowapi` | Rate limiting middleware for FastAPI |

## Quick-Start Hardening (env vars)

```bash
# Minimal production hardening
export API_KEY="your-secret-key-here"
export CORS_ORIGINS="https://your-domain.com"
export ALLOWED_PATHS="/home/john/fable5"
```
