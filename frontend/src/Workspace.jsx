import { useState, useRef, useEffect, useCallback, forwardRef, useImperativeHandle } from 'react'
import Viewer from './Viewer.jsx'

const WORKSPACE_KEY = 'cv_workspace'
const LAYOUTS = [
  ['grid', '▦ Grid'],
  ['columns', '▥ Columns'],
  ['tabs', '◳ Tabs'],
]

function mintSessionId() {
  try {
    if (crypto?.randomUUID) return crypto.randomUUID().replace(/-/g, '')
  } catch { /* fall through */ }
  return `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

function newViewer(source = null, label = '') {
  return { id: mintSessionId(), sessionId: mintSessionId(), label, source }
}

function loadWorkspace() {
  try {
    const raw = sessionStorage.getItem(WORKSPACE_KEY)
    if (raw) {
      const obj = JSON.parse(raw)
      if (Array.isArray(obj.viewers) && obj.viewers.length) {
        return {
          viewers: obj.viewers,
          layout: LAYOUTS.some(([l]) => l === obj.layout) ? obj.layout : 'grid',
          activeId: obj.activeId || obj.viewers[0].id,
        }
      }
    }
  } catch { /* ignore corrupt/absent state */ }
  const first = newViewer()
  return { viewers: [first], layout: 'grid', activeId: first.id }
}

// Holds 1..N independent Viewer panels, each bound to its own backend session,
// so several agents' context windows can be inspected side by side. Add/remove
// panels, switch layout, and the whole arrangement is restored on reload.
const Workspace = forwardRef(function Workspace(_props, ref) {
  const [{ viewers, layout, activeId }, setWs] = useState(loadWorkspace)

  // Persist the workspace (panels + their session ids, labels, path sources) so a
  // reload restores every panel. Upload sources keep only their filename — their
  // body isn't persisted — so they restore to an empty loader.
  useEffect(() => {
    try {
      sessionStorage.setItem(WORKSPACE_KEY, JSON.stringify({ viewers, layout, activeId }))
    } catch { /* private mode / quota — in-memory only */ }
  }, [viewers, layout, activeId])

  const addViewer = useCallback((source = null) => {
    const v = newViewer(source)
    setWs((ws) => ({ ...ws, viewers: [...ws.viewers, v], activeId: v.id }))
    return v.id
  }, [])

  const removeViewer = useCallback((id) => {
    setWs((ws) => {
      const target = ws.viewers.find((v) => v.id === id)
      if (target) {
        // Best-effort: free the server-side session. The default session can't be
        // deleted (it's cleared), and an already-evicted id 404s — both harmless.
        try {
          window.fetch(`/api/session/${encodeURIComponent(target.sessionId)}`, { method: 'DELETE' })
        } catch { /* ignore */ }
      }
      const remaining = ws.viewers.filter((v) => v.id !== id)
      const next = remaining.length ? remaining : [newViewer()]
      const activeStill = next.some((v) => v.id === ws.activeId)
      return { ...ws, viewers: next, activeId: activeStill ? ws.activeId : next[0].id }
    })
  }, [])

  const patchViewer = useCallback((id, partial) => {
    setWs((ws) => ({
      ...ws,
      viewers: ws.viewers.map((v) => (v.id === id ? { ...v, ...partial } : v)),
    }))
  }, [])

  const setActive = useCallback((id) => {
    setWs((ws) => (ws.activeId === id ? ws : { ...ws, activeId: id }))
  }, [])

  const setLayout = useCallback((l) => setWs((ws) => ({ ...ws, layout: l })), [])

  // Let the parent (e.g. the Live Monitor's "freeze" handoff) open a new panel
  // pointed at a path.
  useImperativeHandle(ref, () => ({
    addPathViewer: (path) => addViewer(path ? { type: 'path', path } : null),
  }), [addViewer])

  return (
    <div className="workspace">
      <div className="workspace-toolbar" role="toolbar" aria-label="Viewer workspace controls">
        <button type="button" className="primary ws-add-btn" onClick={() => addViewer()}>
          ＋ Add viewer
        </button>
        <span className="ws-count">{viewers.length} viewer{viewers.length !== 1 ? 's' : ''} open</span>
        <span className="ws-layout-group" role="group" aria-label="Layout">
          {LAYOUTS.map(([l, lbl]) => (
            <button
              key={l}
              type="button"
              className={`ghost ws-layout-btn${layout === l ? ' active' : ''}`}
              aria-pressed={layout === l}
              onClick={() => setLayout(l)}
            >
              {lbl}
            </button>
          ))}
        </span>
        {layout === 'tabs' && (
          <span className="ws-tabbar" role="tablist" aria-label="Open viewers">
            {viewers.map((v, i) => (
              <button
                key={v.id}
                type="button"
                role="tab"
                aria-selected={v.id === activeId}
                className={`ws-tab${v.id === activeId ? ' active' : ''}`}
                onClick={() => setActive(v.id)}
              >
                {v.label || `Viewer ${i + 1}`}
              </button>
            ))}
          </span>
        )}
      </div>

      <div className={`workspace-canvas layout-${layout}`}>
        {viewers.map((v, i) => (
          <div
            key={v.id}
            className="workspace-cell"
            hidden={layout === 'tabs' && v.id !== activeId}
          >
            <Viewer
              sessionId={v.sessionId}
              descriptor={v}
              index={i}
              isActive={v.id === activeId}
              onActivate={() => setActive(v.id)}
              onClose={() => removeViewer(v.id)}
              onPatch={(partial) => patchViewer(v.id, partial)}
            />
          </div>
        ))}
      </div>
    </div>
  )
})

export default Workspace
