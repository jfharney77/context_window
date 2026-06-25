# Multi-Viewer: Multiple Context Windows for Different Agents

Let the user open **as many context-window viewers as they want on one screen**, each bound
to a different agent's `state.json` (a different session), side by side. Add, remove, and
arrange viewers freely; each loads, tokenizes, compacts, watches, and exports independently.

## Background

- The backend is **already multi-session**. Each client's loaded state is keyed by an opaque
  session id (`Session` in `backend/main.py`); `_resolve_session` *creates unknown ids on
  demand*, `POST /api/session` mints a server-issued one, `GET /api/sessions` lists them, and
  `DELETE /api/session/{sid}` frees one. Idle sessions are evicted (`_evict_idle_sessions`).
- Every stateful endpoint (`/api/load`, `/api/compact`, `/api/message/{i}`, `/api/watch/*`,
  exports, annotations, …) already operates on the caller's session, so **the server can host
  many concurrent viewers today with no new endpoints.**
- The blocker is the **frontend**, which is single-session by construction:
  - `frontend/src/session.js` mints **one** id per browser tab in `sessionStorage`
    (`getSessionId`) and `installSessionFetch` monkeypatches `window.fetch` to stamp **that
    one id** onto every `/api/` request as `X-Session-Id`.
  - `withSession(url)` appends **that one id** to EventSource/WebSocket URLs.
  - `App.jsx` renders a single viewer for that single session.

So the work is almost entirely a frontend refactor: go from "one global session per tab" to
"N independent viewers, each owning its own session id," and stop relying on a global
`fetch` patch to carry session identity.

## Goals

- A workspace that holds **1..N viewer panels**, each an independent Context Visualizer
  instance bound to its own session id.
- **Add viewer** (＋) and **Remove viewer** (✕) controls; nothing breaks the single-viewer
  experience when N = 1.
- Each panel independently: loads a state (path / content / sample), shows the window bar +
  timeline + drill-down, runs compaction/trim/replay, live-watches, and exports.
- A **layout** the user controls: grid / columns / tabbed (at minimum a responsive grid).
- Per-panel **label** (defaults to the agent's `model` or filename) so panels are
  distinguishable.
- Workspace **persists across reload** (panels + their session ids + labels + loaded source).

## Non-goals (this iteration)

- Cross-panel synchronized scrolling/linking (a follow-up; see Future work).
- A shared "compare all" aggregate view — the existing pairwise compare endpoints
  (`/api/diff`, `/api/compare_models`, `/api/branch_compare`) already cover comparison.
- Any change to the backend session model beyond what's noted in §"Backend".

## Frontend design

### 1. Replace global session identity with per-panel session ids

This is the core change. The global-`fetch`-monkeypatch approach cannot represent multiple
simultaneous sessions, because every request would carry the same id.

- Deprecate `installSessionFetch` (or keep it only as a legacy fallback for the default
  session). Introduce an explicit, session-scoped API client:
  - `makeApi(sessionId)` returning `{ get, post, put, del, sse(url), ws(url) }` that injects
    `X-Session-Id: sessionId` on fetches and uses `withSession(url, sessionId)` for
    EventSource/WebSocket.
  - Extend `withSession` to take an explicit id: `withSession(url, sessionId)`.
- Each viewer panel receives its own `api` instance; **no component reads a global session
  id anymore.** Audit `App.jsx` and `components/*` for direct `fetch('/api/…')` / `getSessionId()`
  / `withSession(...)` calls and route them through the panel's `api`.

### 2. Workspace + Viewer components

- **`Workspace`** (new top-level in `App.jsx`, or `frontend/src/Workspace.jsx`):
  - Holds `viewers: [{ id, sessionId, label, source, layoutSlot }]`.
  - Renders a toolbar: **＋ Add viewer**, layout switch (Grid / Columns / Tabs), and a
    "Close all"/"Reset" affordance.
  - Lays out child `Viewer`s responsively (CSS grid; 1 col on narrow screens).
- **`Viewer`** (extract today's single-instance UI out of `App.jsx`):
  - Props: `api` (session-scoped), `label`, `onClose`, `onRename`.
  - Owns all current panels for that session: load controls, `ContextBar`,
    `MessageTimeline`, `MessageDetail`, `CompactionPanel`/`CompactionPreview`, `TrimToFit`,
    `ReplayControls`, `LiveMonitor`, exports, annotations, etc. — everything in
    `components/` already works per-session once it's handed a session-scoped `api`.
  - A panel header showing the label + model + token usage summary + a ✕ close button.

### 3. Adding / removing viewers

- **Add**: `POST /api/session` to mint a fresh id (preferred over client-invented ids so the
  server has a real entry to evict), push a new `Viewer` with an empty state.
- **Remove**: `DELETE /api/session/{sid}` then drop the panel. Closing the **default**
  session clears rather than deletes it (existing backend behavior) — handle that response
  (`{deleted:false, cleared:true}`) gracefully.
- Guard against orphaned server sessions: on remove and on `beforeunload`, best-effort delete
  the panel's session.

### 4. Persistence

- Store the workspace (`viewers` array: session ids, labels, sources, layout) in
  `sessionStorage` (per-tab, matching today's model) under a new key, e.g. `cv_workspace`.
- On load, restore panels and **re-load each source** into its session (sessions themselves
  are server-side and may have been evicted, so re-issue `POST /api/session` if a stored id is
  unknown — detect via a 404/empty `GET /api/sessions` entry).

### 5. UX details

- New-panel default label: model name from the loaded state, else the filename, else
  "Viewer N".
- Show per-panel **% window used** in the header so panels are scannable at a glance.
- A subtle per-panel color/accent (reuse `RoleThemePicker` palette) to tell panels apart.
- Live-watch indicator per panel; multiple SSE/WS connections are fine (one per watching
  panel) — confirm the browser's per-origin connection limits aren't exceeded for large N
  (SSE caps ~6 per origin over HTTP/1.1; note this and prefer the WebSocket transport when
  many panels watch simultaneously).

## Backend

No new endpoints required. Two small hardening items:

- **Session capacity**: confirm `_SESSIONS` eviction and any max-session cap behave sanely
  when one tab holds many sessions; if there's a hard cap, make it configurable and document
  it (a user with 10 viewers needs ≥10 concurrent sessions).
- **Idle eviction vs. open panels**: an open-but-idle panel could be evicted by
  `_evict_idle_sessions`. Either (a) have the frontend send a lightweight keep-alive
  (e.g. periodic `GET /api/sessions` or a no-op) for panels that are open, or (b) on any
  request to an evicted id, the panel transparently re-creates the session and re-loads its
  source. Prefer (b) (robust, stateless) and document the recovery path.

## Testing

- **Backend** (`backend/test_main.py`): two different `X-Session-Id`s loading different states
  don't clobber each other; `/api/message`, `/api/compact`, exports return per-session
  results; deleting one session leaves the other intact; an evicted id transparently
  re-creates on next request.
- **Frontend**: adding N viewers issues N `POST /api/session`; each panel's requests carry its
  own `X-Session-Id`; loading different files into two panels shows different bars; closing a
  panel deletes its session and leaves siblings unaffected; reload restores the workspace.

## Future work

- **Linked viewers**: opt-in synchronized scrubbing/replay across panels for the same run at
  different steps.
- **Workspace sharing**: export/import a workspace definition (panels + sources) so a layout
  can be reproduced or shared.
- **Drag-to-reorder** panels and saved layout presets.
- A **"compare selected panels"** action that feeds two panels' loaded states straight into
  `/api/diff` or `/api/compare_models`.
