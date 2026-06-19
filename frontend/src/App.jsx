import { useState, useRef, useEffect } from 'react'
import { fmt } from './shared'
import ContextBar from './components/ContextBar'
import MessageTimeline from './components/MessageTimeline'
import MessageDetail from './components/MessageDetail'
import CompactionPanel from './components/CompactionPanel'
import CompactionPreview from './components/CompactionPreview'
import LiveMonitor from './components/LiveMonitor'
import DiffView from './components/DiffView'
import ModelCompare from './components/ModelCompare'

const RECENTS_KEY = 'cv_recent_paths'
const RECENTS_MAX = 8

function loadRecents() {
  try {
    const raw = localStorage.getItem(RECENTS_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return Array.isArray(arr) ? arr.filter((p) => typeof p === 'string') : []
  } catch {
    return []
  }
}

export default function App() {
  const [path, setPath] = useState('')
  const [state, setState] = useState(null)
  const [error, setError] = useState(null)
  const [selected, setSelected] = useState(null) // message summary
  const [detail, setDetail] = useState(null) // full message + token_list
  const [showTokens, setShowTokens] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadProgress, setLoadProgress] = useState(null) // {processed,total} while streaming
  const [keepLastN, setKeepLastN] = useState(4)
  const [thresholdPct, setThresholdPct] = useState(80)
  const [compaction, setCompaction] = useState(null)
  const [preview, setPreview] = useState(null)
  const [recents, setRecents] = useState(loadRecents)
  const [tab, setTab] = useState('analyzer') // 'analyzer' | 'live' | 'diff' | 'models'
  const [siblingRuns, setSiblingRuns] = useState(null) // null = not loaded yet
  const [siblingLoading, setSiblingLoading] = useState(false)
  const inputRef = useRef(null)
  const fileRef = useRef(null)

  // Cmd/Ctrl+L focuses the load-path input for faster repeated analysis.
  useEffect(() => {
    function onKeyDown(e) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'l') {
        e.preventDefault()
        inputRef.current?.focus()
        inputRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Left/Right arrows step the drill-down selection through the context-bar
  // segments without clicking. Only active on the Analyzer tab with a loaded
  // state, and ignored while typing in a form field.
  useEffect(() => {
    if (tab !== 'analyzer' || !state?.messages?.length) return
    function onArrow(e) {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const tag = e.target?.tagName
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return
      const msgs = state.messages
      const cur = selected ? msgs.findIndex((m) => m.index === selected.index) : -1
      let next
      if (cur === -1) {
        // No selection yet: Right starts at the first block, Left at the last.
        next = e.key === 'ArrowRight' ? 0 : msgs.length - 1
      } else {
        next = e.key === 'ArrowRight' ? cur + 1 : cur - 1
        if (next < 0 || next >= msgs.length) return // stop at the ends
      }
      e.preventDefault()
      select(msgs[next])
    }
    window.addEventListener('keydown', onArrow)
    return () => window.removeEventListener('keydown', onArrow)
  }, [tab, state, selected])

  // Keep the compaction preview in sync with the loaded state and the
  // keep-last-N / threshold controls. Only runs once a load has fully committed
  // (guarded on !loading so streaming partial frames don't query stale backend
  // state), debounced so dragging the sliders doesn't spam the endpoint.
  useEffect(() => {
    if (!state || loading) {
      setPreview(null)
      return
    }
    const ctrl = new AbortController()
    const t = setTimeout(async () => {
      try {
        const res = await fetch('/api/compaction_preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keep_last_n: keepLastN, threshold_pct: thresholdPct }),
          signal: ctrl.signal,
        })
        const data = await res.json()
        if (res.ok) setPreview(data)
      } catch {
        // aborted or transient — leave the previous preview in place
      }
    }, 150)
    return () => {
      clearTimeout(t)
      ctrl.abort()
    }
  }, [state, loading, keepLastN, thresholdPct])

  function rememberRecent(p) {
    setRecents((prev) => {
      const next = [p, ...prev.filter((x) => x !== p)].slice(0, RECENTS_MAX)
      try {
        localStorage.setItem(RECENTS_KEY, JSON.stringify(next))
      } catch {
        // ignore storage failures (private mode, quota, etc.)
      }
      return next
    })
  }

  // Reset the inspection view before a (re)load; shared by both entry points.
  function beginLoad() {
    setLoading(true)
    setError(null)
    setSelected(null)
    setDetail(null)
    setShowTokens(false)
    setLoadProgress(null)
  }

  function applyLoaded(data) {
    setState(data)
    setCompaction(null)
  }

  async function load(p) {
    beginLoad()
    try {
      const res = await fetch('/api/load', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      applyLoaded(data)
      rememberRecent(p)
    } catch (e) {
      setError(e.message)
      setState(null)
    } finally {
      setLoading(false)
    }
  }

  // Progressive load: stream the server-side parse+tokenize over SSE so a large
  // state.json fills the context bar as it's processed instead of blocking on a
  // single big response. Falls back to the blocking `load` if SSE never yields a
  // usable frame (proxy/transport issue). The matching `/api/load_stream`
  // endpoint commits the same singleton state `/api/load` does, so per-token
  // drill-down works once the stream completes.
  function loadStream(p) {
    beginLoad()
    let partial = null
    let done = false // set on complete/error so onerror knows not to re-load
    const es = new EventSource(`/api/load_stream?path=${encodeURIComponent(p)}`)

    es.onmessage = (e) => {
      let ev
      try {
        ev = JSON.parse(e.data)
      } catch {
        return
      }
      if (ev.type === 'start') {
        partial = {
          model: ev.model,
          timestamp: ev.timestamp,
          tools: ev.tools,
          context_window_tokens: ev.context_window_tokens,
          used_tokens: 0,
          free_tokens: ev.context_window_tokens,
          pct_used: 0,
          totals_by_category: {},
          tokenizer: ev.tokenizer,
          tokenizer_approximate: ev.tokenizer_approximate,
          messages: [],
        }
        setState(partial)
        setCompaction(null)
        setLoadProgress({ processed: 0, total: ev.total_messages })
      } else if (ev.type === 'progress' && partial) {
        const w = partial.context_window_tokens || 0
        partial = {
          ...partial,
          used_tokens: ev.used_tokens,
          free_tokens: Math.max(w - ev.used_tokens, 0),
          pct_used: w ? Math.round((10000 * ev.used_tokens) / w) / 100 : 0,
          totals_by_category: ev.totals_by_category,
          messages: [...partial.messages, ...ev.messages],
        }
        setState(partial)
        setLoadProgress({ processed: ev.processed, total: ev.total })
      } else if (ev.type === 'complete') {
        done = true
        es.close()
        const { type, ...summary } = ev
        applyLoaded(summary)
        setLoadProgress(null)
        setLoading(false)
        rememberRecent(p)
      } else if (ev.type === 'error') {
        done = true
        es.close()
        setError(ev.detail)
        setState(null)
        setLoadProgress(null)
        setLoading(false)
      }
    }

    es.onerror = () => {
      es.close()
      if (done) return
      // Stream broke before completing — fall back to the blocking loader so the
      // user still gets a result.
      load(p)
    }
  }

  // File-upload alternative to typing an absolute path: read the file in the
  // browser and POST its text to /api/load_content (no server-visible path).
  async function loadFile(file) {
    if (!file) return
    beginLoad()
    try {
      const text = await file.text()
      const res = await fetch('/api/load_content', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, filename: file.name }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      applyLoaded(data)
      setPath(file.name)
    } catch (e) {
      setError(e.message)
      setState(null)
    } finally {
      setLoading(false)
    }
  }

  // Freeze handoff from the Live Monitor: switch to the Analyzer and load the
  // watched file server-side so per-token drill-down works on the pinned frame.
  function freezeFromLive(p) {
    setTab('analyzer')
    if (p) {
      setPath(p)
      loadStream(p)
    }
  }

  async function loadSiblingRuns() {
    setSiblingLoading(true)
    try {
      const res = await fetch('/api/sibling_runs')
      const data = await res.json()
      setSiblingRuns(data.files ?? [])
    } catch {
      setSiblingRuns([])
    } finally {
      setSiblingLoading(false)
    }
  }

  // One-click export: ask the backend to render the loaded context window as a
  // markdown transcript, then trigger a browser download of the returned text.
  async function exportMarkdown() {
    try {
      const res = await fetch('/api/export_markdown', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      const blob = new Blob([data.markdown], { type: 'text/markdown' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = data.filename || 'context-window.md'
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch (e) {
      setError(e.message)
    }
  }

  async function runCompaction(keep, threshold) {
    try {
      const res = await fetch('/api/compact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keep_last_n: keep, threshold_pct: threshold }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      setCompaction(data)
    } catch (e) {
      setError(e.message)
    }
  }

  async function select(msg) {
    setSelected(msg)
    setShowTokens(false)
    setDetail(null)
    try {
      const res = await fetch(`/api/message/${msg.index}`)
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      setDetail(data)
    } catch (e) {
      setError(e.message)
    }
  }

  const window_ = state?.context_window_tokens ?? 0

  return (
    <div className="app">
      <header>
        <h1>Context Visualizer</h1>
        <p className="sub">Agent Context (LangGraph + Ollama) — load a state.json exported by cv_export.py</p>
      </header>

      <nav className="tabs">
        <button
          type="button"
          className={`tab ${tab === 'analyzer' ? 'active' : ''}`}
          onClick={() => setTab('analyzer')}
        >
          Analyzer
        </button>
        <button
          type="button"
          className={`tab ${tab === 'live' ? 'active' : ''}`}
          onClick={() => setTab('live')}
        >
          Live Monitor
        </button>
        <button
          type="button"
          className={`tab ${tab === 'diff' ? 'active' : ''}`}
          onClick={() => setTab('diff')}
        >
          Diff
        </button>
        <button
          type="button"
          className={`tab ${tab === 'models' ? 'active' : ''}`}
          onClick={() => setTab('models')}
        >
          Models
        </button>
      </nav>

      {tab === 'live' && <LiveMonitor onFreeze={freezeFromLive} />}

      {tab === 'diff' && <DiffView />}

      {tab === 'models' && <ModelCompare />}

      {tab === 'analyzer' && (
        <>
          <form
            className="loader"
            onSubmit={(e) => {
              e.preventDefault()
              if (path.trim()) loadStream(path.trim())
            }}
          >
            <input
              ref={inputRef}
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder="/absolute/path/to/state.json"
            />
            {recents.length > 0 && (
              <select
                className="recents"
                value=""
                onChange={(e) => {
                  const p = e.target.value
                  if (p) {
                    setPath(p)
                    loadStream(p)
                  }
                }}
                title="Recently loaded files"
              >
                <option value="">Recent…</option>
                {recents.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            )}
            <button type="submit" disabled={loading}>
              {loading ? 'Loading…' : 'Load'}
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => fileRef.current?.click()}
              disabled={loading}
            >
              Upload file…
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0]
                loadFile(file)
                e.target.value = '' // allow re-selecting the same file
              }}
            />
            <button
              type="button"
              className="ghost"
              onClick={() => {
                const p = '/home/john/fable5/context_window/sample_state.json'
                setPath(p)
                loadStream(p)
              }}
            >
              Load sample
            </button>
          </form>
          <p className="loader-hint">
            Tip: press <kbd>{navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'}</kbd>+<kbd>L</kbd>{' '}
            to jump to the path field, or <strong>Upload file…</strong> to pick a state.json from disk.
          </p>

          {loadProgress && loadProgress.total > 0 && (
            <div className="load-progress" role="progressbar"
                 aria-valuemin={0} aria-valuemax={loadProgress.total}
                 aria-valuenow={loadProgress.processed}>
              <div className="load-progress-track">
                <div
                  className="load-progress-fill"
                  style={{ width: `${Math.round((100 * loadProgress.processed) / loadProgress.total)}%` }}
                />
              </div>
              <span className="load-progress-label">
                Tokenizing {fmt(loadProgress.processed)} / {fmt(loadProgress.total)} messages…
              </span>
            </div>
          )}

          <div className="sibling-runs">
            <button
              type="button"
              className="ghost sibling-scan-btn"
              onClick={loadSiblingRuns}
              disabled={siblingLoading}
            >
              {siblingLoading ? 'Scanning…' : '🔍 Browse sibling runs'}
            </button>
            {siblingRuns !== null && siblingRuns.length === 0 && (
              <span className="sibling-empty">No loadable state files found in sibling projects.</span>
            )}
            {siblingRuns !== null && siblingRuns.length > 0 && (
              <select
                className="recents sibling-select"
                value=""
                onChange={(e) => {
                  const p = e.target.value
                  if (p) { setPath(p); loadStream(p) }
                }}
              >
                <option value="">— pick a run to load —</option>
                {siblingRuns.map((f) => (
                  <option key={f.path} value={f.path}>
                    [{f.dir}] {f.name} · {f.model} · {f.message_count} msgs
                  </option>
                ))}
              </select>
            )}
          </div>

          {error && <div className="error">{error}</div>}

          {state && (
            <>
              <section className="meta">
                <div>
                  <span className="k">Model</span> {state.model}
                </div>
                <div>
                  <span className="k">Window</span> {fmt(window_)} tokens
                </div>
                <div>
                  <span className="k">Used</span> {fmt(state.used_tokens)} ({state.pct_used}%)
                </div>
                <div>
                  <span className="k">Free</span> {fmt(state.free_tokens)}
                </div>
                <div>
                  <span className="k">Tokenizer</span>{' '}
                  <span className={state.tokenizer_approximate ? 'approx' : ''}>
                    {state.tokenizer}
                  </span>
                  {state.tokenizer_approximate && <span className="approx-tag">approx</span>}
                </div>
                {state.tools?.length > 0 && (
                  <div>
                    <span className="k">Tools</span> {state.tools.join(', ')}
                  </div>
                )}
                <button
                  type="button"
                  className="ghost export-btn"
                  onClick={exportMarkdown}
                  title="Download this context window as a markdown transcript"
                >
                  ⬇ Export Markdown
                </button>
              </section>

              <ContextBar state={state} selected={selected} onSelect={select} />

              <CompactionPreview preview={preview} />

              <CompactionPanel
                state={state}
                keepLastN={keepLastN}
                thresholdPct={thresholdPct}
                compaction={compaction}
                onKeepLastN={setKeepLastN}
                onThresholdPct={setThresholdPct}
                onSimulate={runCompaction}
              />

              <MessageTimeline messages={state.messages} selected={selected} onSelect={select} />

              {selected && (
                <MessageDetail
                  selected={selected}
                  detail={detail}
                  showTokens={showTokens}
                  onToggleTokens={setShowTokens}
                />
              )}
            </>
          )}
        </>
      )}
    </div>
  )
}
