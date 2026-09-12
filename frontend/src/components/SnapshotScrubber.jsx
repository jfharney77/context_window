import { useEffect, useState } from 'react'
import { CATEGORY_META, fmt, segWidth, segBackground } from '../shared'
import { useApi } from '../api.jsx'

// Scrub through an export that carries several snapshots of the same run.
//
// A single final state can only ever show what survived, so a compaction has to
// be inferred from the gap it left. When the export carries the message list as
// it stood at each step, the same event is just a step where the bar gets
// shorter — so this renders one bar per snapshot, a slider to move between them,
// and the per-category delta against the previous step. Compaction steps are
// called out explicitly.
export default function SnapshotScrubber({ state, roleTheme }) {
  const api = useApi()
  const [snaps, setSnaps] = useState(null)
  const [pos, setPos] = useState(0)
  const [error, setError] = useState(null)

  const count = state?.snapshot_count ?? 0

  useEffect(() => {
    if (count < 2) {
      setSnaps(null)
      return
    }
    let cancelled = false
    api.fetch('/api/snapshots')
      .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if (cancelled) return
        if (!ok) { setError(d.detail || 'Could not read snapshots'); return }
        setSnaps(d)
        setPos(Math.max(0, (d.snapshots?.length ?? 1) - 1))
      })
      .catch((e) => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [api, count, state])

  // Nothing to scrub: a single-snapshot (or snapshot-less) export.
  if (count < 2) return null
  if (error) return <section className="snapshot-scrubber"><div className="error">{error}</div></section>
  if (!snaps?.snapshots?.length) return null

  const list = snaps.snapshots
  const cur = list[Math.min(pos, list.length - 1)]
  const window_ = snaps.context_window_tokens || 0
  const catColor = (cat) => (roleTheme && roleTheme[cat]) || CATEGORY_META[cat]?.color || '#6b7280'
  const deltas = Object.entries(cur.delta_by_category || {}).filter(([, v]) => v !== 0)

  return (
    <section className="snapshot-scrubber">
      <h2>Snapshots</h2>
      <p className="hint">
        This export carries {list.length} snapshots of the run. Drag to move through
        them — a step where the bar gets shorter is a compaction, shown as the event
        it was rather than inferred from what survived.
      </p>

      {/* One thumbnail bar per snapshot, all on the run's own window scale, so
          the shape of the run over time is visible without moving the slider. */}
      <div className="snap-strip" role="group" aria-label="Snapshot timeline">
        {list.map((s, i) => (
          <button
            key={s.index}
            type="button"
            className={`snap-step${i === pos ? ' active' : ''}${s.is_compaction ? ' snap-compaction' : ''}`}
            onClick={() => setPos(i)}
            aria-pressed={i === pos}
            title={`${s.label} — ${fmt(s.used_tokens)} tokens, ${s.message_count} messages${
              s.is_compaction ? '\nCompaction: this step dropped tokens' : ''
            }`}
          >
            <span
              className="snap-step-fill"
              style={{ height: `${Math.min(100, (100 * s.used_tokens) / (window_ || 1))}%` }}
            />
            {s.is_compaction && <span className="snap-step-mark" aria-hidden="true">✂</span>}
          </button>
        ))}
      </div>

      <label className="snap-slider-row">
        <span className="snap-slider-label">
          Step {pos + 1} / {list.length}
        </span>
        <input
          type="range"
          min={0}
          max={list.length - 1}
          value={pos}
          onChange={(e) => setPos(Number(e.target.value))}
          aria-label="Snapshot step"
        />
      </label>

      <div className="snap-current">
        <div className="snap-current-head">
          <strong>{cur.label}</strong>
          {cur.timestamp && <span className="snap-time">{cur.timestamp}</span>}
          {cur.is_compaction && <span className="snap-badge">✂ compaction</span>}
        </div>

        <div className="bar snap-bar">
          {cur.messages.map((m) => (
            <div
              key={m.index}
              className={`seg${m.estimated ? ' seg-estimated' : ''}`}
              style={{
                width: segWidth(m.tokens, window_),
                background: segBackground(catColor(m.category), m.estimated),
              }}
              title={`#${m.index} ${m.role} — ${fmt(m.tokens)} tokens\n${m.preview}`}
            />
          ))}
          <div
            className="seg free"
            style={{ width: segWidth(cur.free_tokens, window_), background: catColor('free') }}
          />
        </div>

        <div className="snap-stats">
          <span><strong>{fmt(cur.used_tokens)}</strong> used</span>
          <span><strong>{cur.pct_used}%</strong> of window</span>
          <span><strong>{cur.message_count}</strong> messages</span>
          <span className={cur.used_delta > 0 ? 'delta-pos' : cur.used_delta < 0 ? 'delta-neg' : ''}>
            {cur.used_delta > 0 ? '+' : ''}{fmt(cur.used_delta)} tok vs previous
          </span>
          <span className={cur.message_delta > 0 ? 'delta-pos' : cur.message_delta < 0 ? 'delta-neg' : ''}>
            {cur.message_delta > 0 ? '+' : ''}{cur.message_delta} msgs
          </span>
        </div>

        {deltas.length > 0 && (
          <div className="snap-deltas">
            {deltas.map(([cat, v]) => (
              <span key={cat} className="legend-item">
                <span className="swatch" style={{ background: catColor(cat) }} aria-hidden="true" />
                {CATEGORY_META[cat]?.label ?? cat}:{' '}
                <span className={v > 0 ? 'delta-pos' : 'delta-neg'}>
                  {v > 0 ? '+' : ''}{fmt(v)}
                </span>
              </span>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}
