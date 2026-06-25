import { useState, useEffect, useMemo } from 'react'
import { CATEGORY_META, fmt } from '../shared'
import { useApi } from '../api.jsx'

// Defined at module scope (not inside RangeCompare) so React keeps the same
// component identity across renders — otherwise the number inputs would remount
// and lose focus on every keystroke.
function RangeBar({ span, scale, onSelectMsg }) {
  return (
    <div className="rc-bar" title={`${fmt(span.token_sum)} tokens across ${span.message_count} messages`}>
      {span.messages.map((m) => (
        <div
          key={m.index}
          className="rc-seg"
          style={{
            width: `${(100 * m.tokens) / scale}%`,
            background: CATEGORY_META[m.category]?.color ?? '#6b7280',
          }}
          title={`#${m.index} ${m.role}${m.tool_name ? ` · ${m.tool_name}` : ''} — ${fmt(m.tokens)} tokens\n${m.preview}`}
          onClick={() => onSelectMsg?.(m.index)}
        />
      ))}
    </div>
  )
}

function RangePicker({ label, n, start, end, setStart, setEnd }) {
  const clamp = (v) => Math.max(0, Math.min(n - 1, Number(v)))
  return (
    <div className="rc-picker">
      <span className="rc-picker-label">{label}</span>
      <label className="rc-field">
        from #
        <input type="number" min={0} max={n - 1} value={start}
          onChange={(e) => setStart(clamp(e.target.value))} />
      </label>
      <label className="rc-field">
        to #
        <input type="number" min={0} max={n - 1} value={end}
          onChange={(e) => setEnd(clamp(e.target.value))} />
      </label>
      <input className="rc-slider" type="range" min={0} max={n - 1} value={start}
        onChange={(e) => setStart(Number(e.target.value))} />
      <input className="rc-slider" type="range" min={0} max={n - 1} value={end}
        onChange={(e) => setEnd(Number(e.target.value))} />
    </div>
  )
}

// Compare two selected spans of the *currently loaded* conversation. Each span
// is an inclusive [start, end] pair of message indices; the panel drives
// /api/range_compare on every change (debounced) and renders the two windows
// side by side with a per-category delta.
export default function RangeCompare({ state, onSelectMsg }) {
  const api = useApi()
  const n = state?.messages?.length ?? 0
  const mid = Math.floor(n / 2)

  // Default split: first half vs second half — a natural "early vs late" view.
  const [aStart, setAStart] = useState(0)
  const [aEnd, setAEnd] = useState(Math.max(0, mid - 1))
  const [bStart, setBStart] = useState(mid)
  const [bEnd, setBEnd] = useState(Math.max(0, n - 1))
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState(null)
  const [error, setError] = useState(null)

  // Re-seed the defaults whenever a different conversation is loaded.
  useEffect(() => {
    const m = Math.floor(n / 2)
    setAStart(0)
    setAEnd(Math.max(0, m - 1))
    setBStart(m)
    setBEnd(Math.max(0, n - 1))
    setResult(null)
  }, [n])

  // Debounced fetch so dragging the sliders doesn't spam the endpoint; aborts
  // the in-flight request when the inputs change again.
  useEffect(() => {
    if (!open || n === 0) return
    const ctrl = new AbortController()
    const t = setTimeout(async () => {
      try {
        const res = await api.fetch('/api/range_compare', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            a_start: aStart, a_end: aEnd, b_start: bStart, b_end: bEnd,
          }),
          signal: ctrl.signal,
        })
        const data = await res.json()
        if (!res.ok) throw new Error(data.detail || res.statusText)
        setResult(data)
        setError(null)
      } catch (e) {
        if (e.name !== 'AbortError') setError(e.message)
      }
    }, 150)
    return () => { clearTimeout(t); ctrl.abort() }
  }, [open, n, aStart, aEnd, bStart, bEnd])

  const allCats = useMemo(() => {
    if (!result) return []
    return Object.keys(result.delta_by_category)
  }, [result])

  if (n === 0) return null

  // Common scale for the two range bars so the heavier span fills the track and
  // the lighter one reads as proportionally shorter.
  const scale = result ? Math.max(result.a.token_sum, result.b.token_sum, 1) : 1

  return (
    <section className="rc-section">
      <button type="button" className="rc-toggle" onClick={() => setOpen((v) => !v)}>
        {open ? '▾' : '▸'} Compare selected ranges
      </button>
      {open && (
        <div className="rc-body">
          <p className="hint">
            Pick two spans of messages to compare their token usage side by side — e.g.
            the planning phase vs. the execution phase of one run. Click a segment to
            open that message.
          </p>

          <div className="rc-pickers">
            <RangePicker label="Range A" n={n} start={aStart} end={aEnd} setStart={setAStart} setEnd={setAEnd} />
            <RangePicker label="Range B" n={n} start={bStart} end={bEnd} setStart={setBStart} setEnd={setBEnd} />
          </div>

          {error && <div className="error">{error}</div>}

          {result && (
            <>
              {result.overlap_count > 0 && (
                <div className="rc-overlap-note">
                  ⚠ The two ranges overlap on {result.overlap_count} message
                  {result.overlap_count === 1 ? '' : 's'}.
                </div>
              )}

              <div className="rc-bars">
                {[result.a, result.b].map((span, i) => (
                  <div key={i} className="rc-bar-panel">
                    <div className="rc-bar-head">
                      <strong>{span.label}</strong>
                      <span className="rc-bar-range">#{span.start}–#{span.end}</span>
                    </div>
                    <RangeBar span={span} scale={scale} onSelectMsg={onSelectMsg} />
                    <div className="rc-bar-stats">
                      <span><strong>{fmt(span.token_sum)}</strong> tokens</span>
                      <span>{span.message_count} msgs</span>
                      <span>~{fmt(span.avg_tokens)}/msg</span>
                      <span>{span.pct_of_window}% of window</span>
                      <span>{span.pct_of_used}% of used</span>
                    </div>
                  </div>
                ))}
              </div>

              <div className="rc-verdict">
                {result.token_delta === 0
                  ? 'Both ranges use the same number of tokens.'
                  : `Range B uses ${result.token_delta > 0 ? '' : ''}${fmt(Math.abs(result.token_delta))} ${result.token_delta > 0 ? 'more' : 'fewer'} tokens than Range A` +
                    ` (${result.a.token_sum ? Math.round((100 * result.token_delta) / result.a.token_sum) : 0}% vs A).`}
              </div>

              <div className="rc-delta">
                <h3>Category delta (B − A)</h3>
                <div className="rc-delta-table">
                  <div className="rc-delta-row rc-delta-head">
                    <span>Category</span><span>A</span><span>B</span><span>Δ</span>
                  </div>
                  {allCats.map((cat) => {
                    const tokA = result.a.totals_by_category[cat] ?? 0
                    const tokB = result.b.totals_by_category[cat] ?? 0
                    const d = result.delta_by_category[cat]
                    return (
                      <div key={cat} className="rc-delta-row">
                        <span title={CATEGORY_META[cat]?.tooltip}>
                          <span className="swatch" style={{ background: CATEGORY_META[cat]?.color ?? '#6b7280' }} />
                          {CATEGORY_META[cat]?.label ?? cat}
                        </span>
                        <span>{fmt(tokA)}</span>
                        <span>{fmt(tokB)}</span>
                        <span className={d > 0 ? 'delta-pos' : d < 0 ? 'delta-neg' : ''}>
                          {d > 0 ? '+' : ''}{fmt(d)}
                        </span>
                      </div>
                    )
                  })}
                  <div className="rc-delta-row rc-delta-total">
                    <span>Total</span>
                    <span>{fmt(result.a.token_sum)}</span>
                    <span>{fmt(result.b.token_sum)}</span>
                    <span className={result.token_delta > 0 ? 'delta-pos' : result.token_delta < 0 ? 'delta-neg' : ''}>
                      {result.token_delta > 0 ? '+' : ''}{fmt(result.token_delta)}
                    </span>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  )
}
