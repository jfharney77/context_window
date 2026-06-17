import { useState, useRef, useEffect } from 'react'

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

const CATEGORY_META = {
  system: { label: 'System prompt', color: '#8b5cf6' },
  human: { label: 'Human turns', color: '#3b82f6' },
  ai: { label: 'AI responses', color: '#10b981' },
  tool_call: { label: 'AI tool calls', color: '#f59e0b' },
  tool_result: { label: 'Tool results', color: '#ef4444' },
  other: { label: 'Other', color: '#6b7280' },
  summary: { label: 'Summary block', color: '#ec4899' },
  free: { label: 'Free space', color: '#1f2937' },
}

const TOKEN_COLORS = ['#1d3a5f', '#3a1d5f', '#1d5f3a', '#5f3a1d', '#5f1d3a']

function fmt(n) {
  return n?.toLocaleString() ?? '?'
}

export default function App() {
  const [path, setPath] = useState('')
  const [state, setState] = useState(null)
  const [error, setError] = useState(null)
  const [selected, setSelected] = useState(null) // message summary
  const [detail, setDetail] = useState(null) // full message + token_list
  const [showTokens, setShowTokens] = useState(false)
  const [loading, setLoading] = useState(false)
  const [keepLastN, setKeepLastN] = useState(4)
  const [thresholdPct, setThresholdPct] = useState(80)
  const [compaction, setCompaction] = useState(null)
  const [recents, setRecents] = useState(loadRecents)
  const inputRef = useRef(null)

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

  async function load(p) {
    setLoading(true)
    setError(null)
    setSelected(null)
    setDetail(null)
    setShowTokens(false)
    try {
      const res = await fetch('/api/load', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      setState(data)
      setCompaction(null)
      rememberRecent(p)
    } catch (e) {
      setError(e.message)
      setState(null)
    } finally {
      setLoading(false)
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

      <form
        className="loader"
        onSubmit={(e) => {
          e.preventDefault()
          if (path.trim()) load(path.trim())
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
                load(p)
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
          onClick={() => {
            const p = '/home/john/fable5/context_window/sample_state.json'
            setPath(p)
            load(p)
          }}
        >
          Load sample
        </button>
      </form>
      <p className="loader-hint">
        Tip: press <kbd>{navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'}</kbd>+<kbd>L</kbd>{' '}
        to jump to the path field.
      </p>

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
            </div>
            {state.tools?.length > 0 && (
              <div>
                <span className="k">Tools</span> {state.tools.join(', ')}
              </div>
            )}
          </section>

          <section className="bar-section">
            <h2>Context window layout</h2>
            <p className="hint">
              Each block is one message, in the order it sits in the context. Width = token share.
              Click a block to drill down.
            </p>
            <div className="bar">
              {state.messages.map((m) => (
                <div
                  key={m.index}
                  className={`seg ${selected?.index === m.index ? 'active' : ''}`}
                  style={{
                    width: `${(100 * m.tokens) / window_}%`,
                    background: CATEGORY_META[m.category].color,
                  }}
                  title={`#${m.index} ${m.role}${m.tool_name ? ` (${m.tool_name})` : ''} — ${fmt(m.tokens)} tokens\n${m.preview}`}
                  onClick={() => select(m)}
                />
              ))}
              <div
                className="seg free"
                style={{
                  width: `${(100 * state.free_tokens) / window_}%`,
                  background: CATEGORY_META.free.color,
                }}
                title={`Free space — ${fmt(state.free_tokens)} tokens`}
              />
            </div>

            <div className="legend">
              {Object.entries(CATEGORY_META).map(([cat, meta]) => {
                const total =
                  cat === 'free' ? state.free_tokens : state.totals_by_category[cat]
                if (!total) return null
                return (
                  <span key={cat} className="legend-item">
                    <span className="swatch" style={{ background: meta.color }} />
                    {meta.label}: {fmt(total)}
                  </span>
                )
              })}
            </div>
          </section>

          <section className="compaction">
            <h2>Compaction preview — what a refresh reclaims</h2>
            <p className="hint">
              Simulate a context refresh: keep the system prompt and the last N messages,
              collapse the older middle into one summary block.
            </p>
            <div className="controls">
              <label>
                Keep last <strong>{keepLastN}</strong> messages
                <input
                  type="range"
                  min="0"
                  max={state.messages.length}
                  value={keepLastN}
                  onChange={(e) => setKeepLastN(Number(e.target.value))}
                />
              </label>
              <label>
                Compact at <strong>{thresholdPct}%</strong> full
                <input
                  type="range"
                  min="10"
                  max="100"
                  value={thresholdPct}
                  onChange={(e) => setThresholdPct(Number(e.target.value))}
                />
              </label>
              <button type="button" onClick={() => runCompaction(keepLastN, thresholdPct)}>
                Simulate refresh
              </button>
            </div>

            {compaction && (
              <>
                <div className={`compact-status ${compaction.triggered ? 'hot' : ''}`}>
                  {compaction.triggered
                    ? `Window is ${compaction.before.pct_used}% full — over the ${compaction.threshold_pct}% threshold, a refresh would trigger.`
                    : `Window is ${compaction.before.pct_used}% full — under the ${compaction.threshold_pct}% threshold. Preview shown anyway.`}
                </div>

                <div className="ba-row">
                  <span className="ba-label">Before</span>
                  <div className="bar small">
                    {state.messages.map((m) => (
                      <div
                        key={m.index}
                        className="seg"
                        style={{
                          width: `${(100 * m.tokens) / window_}%`,
                          background: CATEGORY_META[m.category].color,
                        }}
                        title={`#${m.index} ${m.role} — ${fmt(m.tokens)} tokens`}
                      />
                    ))}
                    <div
                      className="seg free"
                      style={{ width: `${(100 * state.free_tokens) / window_}%`, background: CATEGORY_META.free.color }}
                    />
                  </div>
                  <span className="ba-num">{compaction.before.pct_used}%</span>
                </div>

                <div className="ba-row">
                  <span className="ba-label">After</span>
                  <div className="bar small">
                    {compaction.after_messages.map((m, i) => (
                      <div
                        key={i}
                        className="seg"
                        style={{
                          width: `${(100 * m.tokens) / window_}%`,
                          background: CATEGORY_META[m.category].color,
                        }}
                        title={`${m.role}${m.index != null ? ` #${m.index}` : ''} — ${fmt(m.tokens)} tokens\n${m.preview}`}
                      />
                    ))}
                    <div
                      className="seg free"
                      style={{ width: `${(100 * compaction.after.free_tokens) / window_}%`, background: CATEGORY_META.free.color }}
                    />
                  </div>
                  <span className="ba-num">{compaction.after.pct_used}%</span>
                </div>

                <div className="savings">
                  <div>
                    <span className="big">{fmt(compaction.freed_tokens)}</span>
                    <span className="lbl">tokens freed</span>
                  </div>
                  <div>
                    <span className="big">{compaction.pct_reclaimed}%</span>
                    <span className="lbl">of window reclaimed</span>
                  </div>
                  <div>
                    <span className="big">{compaction.collapsed_message_count}</span>
                    <span className="lbl">messages collapsed → 1 summary (~{fmt(compaction.summary_tokens)} tok)</span>
                  </div>
                </div>
              </>
            )}
          </section>

          <section className="timeline">
            <h2>Messages</h2>
            {state.messages.map((m) => (
              <div
                key={m.index}
                className={`row ${selected?.index === m.index ? 'active' : ''}`}
                onClick={() => select(m)}
              >
                <span
                  className="swatch"
                  style={{ background: CATEGORY_META[m.category].color }}
                />
                <span className="row-role">
                  #{m.index} {m.role}
                  {m.tool_name ? ` · ${m.tool_name}` : ''}
                  {m.tool_calls?.length
                    ? ` → ${m.tool_calls.map((t) => t.name).join(', ')}`
                    : ''}
                </span>
                <span className="row-tokens">{fmt(m.tokens)} tok</span>
                <span className="row-preview">{m.preview}</span>
              </div>
            ))}
          </section>

          {selected && (
            <section className="detail">
              <h2>
                Message #{selected.index} — {selected.role}
                {selected.tool_name ? ` (${selected.tool_name})` : ''}
              </h2>
              <p className="hint">
                {fmt(selected.tokens)} tokens · {fmt(selected.char_count)} chars · occupies
                positions {fmt(selected.start)}–{fmt(selected.start + selected.tokens)} of the
                window
              </p>
              {detail ? (
                <>
                  <div className="toggle">
                    <button
                      className={!showTokens ? 'on' : ''}
                      onClick={() => setShowTokens(false)}
                    >
                      Text
                    </button>
                    <button
                      className={showTokens ? 'on' : ''}
                      onClick={() => setShowTokens(true)}
                    >
                      Tokens ({fmt(detail.token_list.length)})
                    </button>
                  </div>
                  {showTokens ? (
                    <div className="tokens">
                      {detail.token_list.map((t, i) => (
                        <span
                          key={i}
                          className="token"
                          style={{ background: TOKEN_COLORS[i % TOKEN_COLORS.length] }}
                          title={`token ${i} · id ${t.id}`}
                        >
                          {t.text.replace(/\n/g, '⏎').replace(/ /g, '·')}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <pre className="content">{detail.text}</pre>
                  )}
                </>
              ) : (
                <p>Loading…</p>
              )}
            </section>
          )}
        </>
      )}
    </div>
  )
}
