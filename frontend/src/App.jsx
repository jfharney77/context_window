import { useState } from 'react'

const CATEGORY_META = {
  system: { label: 'System prompt', color: '#8b5cf6' },
  human: { label: 'Human turns', color: '#3b82f6' },
  ai: { label: 'AI responses', color: '#10b981' },
  tool_call: { label: 'AI tool calls', color: '#f59e0b' },
  tool_result: { label: 'Tool results', color: '#ef4444' },
  other: { label: 'Other', color: '#6b7280' },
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
    } catch (e) {
      setError(e.message)
      setState(null)
    } finally {
      setLoading(false)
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
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="/absolute/path/to/state.json"
        />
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
              <span className="k">Tokenizer</span> {state.tokenizer}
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
