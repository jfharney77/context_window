// Per-tab session identity for the multi-session backend.
//
// The backend keys each client's loaded state by an opaque session id (see
// `Session` in backend/main.py), so two browser tabs can visualize different
// state.json files without clobbering a shared singleton. We mint one id per
// tab and send it on every API call:
//
//   - regular fetch()  -> `X-Session-Id` request header (added by the patch
//                          installed in `installSessionFetch` below)
//   - EventSource / WS -> a `session` query param, since those transports can't
//                          set custom headers (use `withSession`)
//
// The id lives in sessionStorage, not localStorage, so each tab gets its own
// (sessionStorage is per-tab) and it survives an in-tab reload.

const STORAGE_KEY = 'cv_session_id'

function mintId() {
  try {
    if (crypto?.randomUUID) return crypto.randomUUID().replace(/-/g, '')
  } catch {}
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

export function getSessionId() {
  try {
    let id = sessionStorage.getItem(STORAGE_KEY)
    if (!id) {
      id = mintId()
      sessionStorage.setItem(STORAGE_KEY, id)
    }
    return id
  } catch {
    // Private-mode / storage-disabled fallback: a stable per-page-load id.
    if (!getSessionId._fallback) getSessionId._fallback = mintId()
    return getSessionId._fallback
  }
}

// Append the tab's session id as a query param to an API URL (for EventSource
// and WebSocket URLs, which can't carry the X-Session-Id header).
export function withSession(url) {
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}session=${encodeURIComponent(getSessionId())}`
}

// Monkeypatch window.fetch once so every same-origin /api/ request carries the
// X-Session-Id header without having to touch each scattered call site. Calls
// that pass their own X-Session-Id are left untouched.
export function installSessionFetch() {
  if (typeof window === 'undefined' || window.__cvSessionFetch) return
  const orig = window.fetch.bind(window)
  window.__cvSessionFetch = true
  window.fetch = (input, init = {}) => {
    let url = ''
    try {
      url = typeof input === 'string' ? input : input?.url || ''
    } catch {}
    // Only tag our own API; leave third-party requests alone.
    const isApi = url.startsWith('/api/') || url.includes('/api/')
    if (!isApi) return orig(input, init)
    const headers = new Headers(init.headers || (typeof input !== 'string' ? input.headers : undefined))
    if (!headers.has('X-Session-Id')) headers.set('X-Session-Id', getSessionId())
    return orig(input, { ...init, headers })
  }
}
