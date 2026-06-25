import { useState } from 'react'
import { CATEGORY_META, fmt } from '../shared'
import { useApi } from '../api.jsx'

// Message retry planner: asks the backend for cheaper *mechanical* rewrites of
// the loaded run's heaviest messages (minify JSON, strip embedded blobs, drop
// duplicate lines, collapse whitespace, head+tail truncation) and shows the real
// token savings per message — plus the projected window usage if every best
// rewrite were applied. ``pricePerKTok`` (from App) turns token savings into a
// dollar estimate when the model's input price is known. No LLM call involved.
export default function RetryPlanner({ state, pricePerKTok, onSelectMsg }) {
  const api = useApi()
  const [result, setResult] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [open, setOpen] = useState(false)
  // Per-message: which rewrite the user expanded to inspect (index -> suggestion id).
  const [expanded, setExpanded] = useState({})

  if (!state) return null

  async function run() {
    setLoading(true)
    setError(null)
    try {
      const res = await api.fetch('/api/retry_planner', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ top_n: 10, min_tokens: 150 }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      setResult(data)
      setOpen(true)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  const rate = pricePerKTok ? pricePerKTok(state.model) : null
  const dollars = (tokens) =>
    rate ? `~$${((tokens / 1000) * rate).toFixed(rate < 0.001 ? 6 : 4)}` : null

  return (
    <section className="retry-section">
      <h3 className="retry-title">♻️ Message retry planner</h3>
      <p className="retry-hint">
        Suggests cheaper, mostly-lossless rewrites of the heaviest messages
        (minify JSON, strip blobs, dedupe lines, collapse whitespace) with real
        token savings — no model call. Use it to decide which tool results are
        worth re-running or trimming before they fill the window.
      </p>

      <div className="retry-controls">
        <button type="button" className="primary" onClick={run} disabled={loading}>
          {loading ? 'Analyzing…' : result ? 'Re-analyze' : 'Plan cheaper rewrites'}
        </button>
        {result && (
          <button type="button" className="ghost" onClick={() => setOpen((v) => !v)}>
            {open ? 'Hide' : 'Show'} results
          </button>
        )}
      </div>

      {error && <div className="error" style={{ marginTop: 8 }}>{error}</div>}

      {result && open && (
        <div className="retry-result">
          {result.rewritable_count === 0 ? (
            <div className="retry-ok">
              ✅ No cheaper rewrites found among the{' '}
              {result.analyzed_count} heaviest message
              {result.analyzed_count === 1 ? '' : 's'} (≥ {fmt(result.min_tokens)} tokens).
              These messages are already compact.
            </div>
          ) : (
            <>
              <div className="retry-summary">
                Applying the best rewrite to each of{' '}
                <strong>{result.rewritable_count}</strong> message
                {result.rewritable_count === 1 ? '' : 's'} would reclaim{' '}
                <strong>{fmt(result.total_saved_tokens)}</strong> tokens
                {dollars(result.total_saved_tokens) && (
                  <span className="retry-dollars"> ({dollars(result.total_saved_tokens)})</span>
                )}{' '}
                — bringing usage from <strong>{fmt(result.used_tokens)}</strong> →{' '}
                <strong>{fmt(result.projected_used_tokens)}</strong> tokens (
                {result.pct_used}% → {result.projected_pct_used}%).
                {result.tokenizer_approximate && (
                  <span className="retry-approx"> · counts approximate ({result.tokenizer})</span>
                )}
              </div>

              <ul className="retry-list">
                {result.messages.map((m) => {
                  const meta = CATEGORY_META[m.category] || CATEGORY_META.other
                  const expandedId = expanded[m.index]
                  const shown = expandedId
                    ? m.suggestions.find((s) => s.id === expandedId)
                    : null
                  return (
                    <li key={m.index} className="retry-row">
                      <div className="retry-row-head">
                        <span className="retry-dot" style={{ background: meta.color }} />
                        <button
                          type="button"
                          className="retry-idx-btn"
                          onClick={() => onSelectMsg?.(m.index)}
                          title="Jump to this message"
                        >
                          #{m.index}
                        </button>
                        <span className="retry-cat">{meta.label}</span>
                        {m.tool_name && <span className="retry-tool">{m.tool_name}</span>}
                        <span className="retry-orig-tokens">{fmt(m.tokens)} tok</span>
                        <span className="retry-best">
                          best −{fmt(m.best_saved_tokens)} tok
                        </span>
                      </div>
                      <div className="retry-preview">{m.preview || '(empty)'}</div>
                      <div className="retry-suggestions">
                        {m.suggestions.map((s) => {
                          const isBest = s.id === m.best_id
                          const isOpen = expandedId === s.id
                          return (
                            <button
                              key={s.id}
                              type="button"
                              className={
                                'retry-chip' +
                                (isBest ? ' best' : '') +
                                (isOpen ? ' open' : '') +
                                (s.lossy ? ' lossy' : '')
                              }
                              title={s.description + (s.lossy ? ' (lossy)' : '')}
                              onClick={() =>
                                setExpanded((prev) => ({
                                  ...prev,
                                  [m.index]: isOpen ? undefined : s.id,
                                }))
                              }
                            >
                              {s.label} −{s.saved_pct}%
                              {s.lossy && <span className="retry-lossy-tag">lossy</span>}
                            </button>
                          )
                        })}
                      </div>
                      {shown && (
                        <div className="retry-sample">
                          <div className="retry-sample-meta">
                            {shown.description} · {fmt(m.tokens)} →{' '}
                            <strong>{fmt(shown.tokens_after)}</strong> tok (−{fmt(shown.saved_tokens)})
                            {dollars(shown.saved_tokens) && (
                              <span className="retry-dollars"> {dollars(shown.saved_tokens)}</span>
                            )}
                            {shown.lossy && <span className="retry-lossy-tag">lossy</span>}
                          </div>
                          <pre className="retry-sample-text">
                            {shown.sample + (shown.sample.length >= 200 ? ' …' : '')}
                          </pre>
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            </>
          )}
        </div>
      )}
    </section>
  )
}
