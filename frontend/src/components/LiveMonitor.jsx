import { useEffect, useRef, useState } from 'react'
import { CATEGORY_META, fmt, segWidth } from '../shared'

// One opaque id per tab so the backend can keep per-session watch state and
// multiple tabs don't share a sequence counter. crypto.randomUUID is available
// in every browser Vite targets; fall back just in case.
const SESSION_ID =
  (typeof crypto !== 'undefined' && crypto.randomUUID && crypto.randomUUID()) ||
  `sess-${Math.random().toString(36).slice(2)}`

// Keep ~15s of (time, used_tokens) samples to estimate the current fill rate.
const RATE_WINDOW_S = 15

function humanizeEta(seconds) {
  if (!isFinite(seconds) || seconds <= 0) return '—'
  if (seconds < 90) return `${Math.round(seconds)}s`
  if (seconds < 5400) return `${Math.round(seconds / 60)}m`
  return `${(seconds / 3600).toFixed(1)}h`
}

// Live counterpart to ContextBar: same per-message blocks, but the widths
// animate (CSS transition) as new frames arrive so growth is visible.
function LiveBar({ frame, onSelect, selected }) {
  const window_ = frame.context_window_tokens ?? 0
  return (
    <div className="bar live-bar">
      {frame.messages.map((m) => (
        <div
          key={m.index}
          className={`seg ${selected?.index === m.index ? 'active' : ''}`}
          style={{ width: segWidth(m.tokens, window_), background: CATEGORY_META[m.category].color }}
          title={`#${m.index} ${m.role}${m.tool_name ? ` (${m.tool_name})` : ''} — ${fmt(m.tokens)} tokens\n${m.preview}`}
          onClick={() => onSelect?.(m)}
        />
      ))}
      <div
        className="seg free"
        style={{ width: segWidth(frame.free_tokens, window_), background: CATEGORY_META.free.color }}
        title={`Free space — ${fmt(frame.free_tokens)} tokens`}
      />
    </div>
  )
}

export default function LiveMonitor({ onFreeze }) {
  const [path, setPath] = useState('')
  const [running, setRunning] = useState(false)
  const [frozen, setFrozen] = useState(false)
  const [status, setStatus] = useState('idle') // idle | connecting | waiting | streaming | error
  const [error, setError] = useState(null)
  const [frame, setFrame] = useState(null) // latest "update" payload
  const [rate, setRate] = useState(0) // tokens/sec
  const [autoScroll, setAutoScroll] = useState(true)

  const samplesRef = useRef([]) // [{ t, used }] for rate estimation
  const timelineRef = useRef(null)
  const esRef = useRef(null)

  // Open/close the EventSource whenever we start/stop watching. Freezing stops
  // the stream (and pins the last frame); resuming re-opens it.
  useEffect(() => {
    if (!running || frozen || !path.trim()) return
    setStatus('connecting')
    setError(null)
    const url = `/api/watch/stream?path=${encodeURIComponent(path.trim())}&session=${SESSION_ID}`
    const es = new EventSource(url)
    esRef.current = es

    es.onmessage = (ev) => {
      let msg
      try {
        msg = JSON.parse(ev.data)
      } catch {
        return
      }
      if (msg.type === 'update') {
        setStatus('streaming')
        setError(null)
        setFrame(msg)
        // Track fill rate from successive used-token totals.
        const t = msg.emitted_at ?? Date.now() / 1000
        const s = samplesRef.current
        s.push({ t, used: msg.used_tokens })
        while (s.length > 2 && t - s[0].t > RATE_WINDOW_S) s.shift()
        if (s.length >= 2) {
          const first = s[0]
          const dt = t - first.t
          setRate(dt > 0 ? (msg.used_tokens - first.used) / dt : 0)
        }
      } else if (msg.type === 'waiting') {
        setStatus('waiting')
      } else if (msg.type === 'error') {
        setStatus('error')
        setError(msg.detail)
      }
      // heartbeats just keep the connection warm; ignore.
    }
    es.onerror = () => {
      // EventSource auto-reconnects; surface the blip but keep the last frame.
      setStatus('error')
      setError('Connection lost — retrying…')
    }
    return () => {
      es.close()
      esRef.current = null
    }
  }, [running, frozen, path])

  // Auto-scroll the timeline to the newest message as frames arrive.
  useEffect(() => {
    if (autoScroll && timelineRef.current) {
      timelineRef.current.scrollTop = timelineRef.current.scrollHeight
    }
  }, [frame, autoScroll])

  function start() {
    samplesRef.current = []
    setRate(0)
    setFrozen(false)
    setRunning(true)
  }
  function stop() {
    setRunning(false)
    setStatus('idle')
  }
  function freeze() {
    setFrozen(true)
    setStatus('idle')
    // Hand the pinned file off to the Analyzer tab for full drill-down (the
    // Analyzer loads it server-side so per-token inspection works).
    if (frame) onFreeze?.(path.trim())
  }

  const window_ = frame?.context_window_tokens ?? 0
  const free = frame?.free_tokens ?? 0
  const etaSeconds = rate > 0 ? free / rate : Infinity

  return (
    <section className="live-monitor">
      <form
        className="loader"
        onSubmit={(e) => {
          e.preventDefault()
          start()
        }}
      >
        <input
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="/absolute/path/to/state.json being written by a live run"
        />
        {!running || frozen ? (
          <button type="submit" disabled={!path.trim()}>
            {frozen ? 'Resume' : 'Watch'}
          </button>
        ) : (
          <button type="button" className="ghost" onClick={stop}>
            Stop
          </button>
        )}
        <button type="button" className="ghost" onClick={freeze} disabled={!frame || frozen}>
          Freeze
        </button>
      </form>
      <p className="loader-hint">
        Point this at a <code>state.json</code> that <code>cv_export.export_state_incremental()</code>{' '}
        rewrites during a run. Updates stream over SSE every 500ms.{' '}
        <strong>Freeze</strong> pins the current frame and opens it in the Analyzer tab for
        drill-down.
      </p>

      {error && <div className="error">{error}</div>}

      {!frame && (
        <div className="live-empty">
          {status === 'waiting'
            ? 'Waiting for the file to appear…'
            : status === 'connecting'
              ? 'Connecting…'
              : 'Not watching. Enter a path and press Watch.'}
        </div>
      )}

      {frame && (
        <>
          <div className={`live-status ${frozen ? 'frozen' : status === 'streaming' ? 'live' : ''}`}>
            {frozen ? (
              '❄ Frozen snapshot'
            ) : status === 'streaming' ? (
              <>
                <span className="dot" /> Live · frame #{frame.seq}
              </>
            ) : (
              status
            )}
            {frame.timestamp ? ` · updated ${frame.timestamp}` : ''}
          </div>

          <div className="gauges">
            <div className="gauge">
              <span className="g-big">{frame.pct_used}%</span>
              <span className="g-lbl">window used</span>
            </div>
            <div className="gauge">
              <span className="g-big">{fmt(frame.used_tokens)}</span>
              <span className="g-lbl">/ {fmt(window_)} tokens</span>
            </div>
            <div className="gauge">
              <span className="g-big">{rate > 0 ? fmt(Math.round(rate)) : '—'}</span>
              <span className="g-lbl">tokens / sec</span>
            </div>
            <div className="gauge">
              <span className="g-big">{humanizeEta(etaSeconds)}</span>
              <span className="g-lbl">to full</span>
            </div>
          </div>

          <LiveBar frame={frame} />

          <div className="legend">
            {Object.entries(CATEGORY_META).map(([cat, meta]) => {
              const total = cat === 'free' ? frame.free_tokens : frame.totals_by_category[cat]
              if (!total) return null
              return (
                <span key={cat} className="legend-item">
                  <span className="swatch" style={{ background: meta.color }} />
                  {meta.label}: {fmt(total)}
                </span>
              )
            })}
          </div>

          <h2 className="live-tl-title">Message timeline ({frame.messages.length})</h2>
          <label className="live-autoscroll">
            <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} />
            Auto-scroll
          </label>
          <div className="live-timeline" ref={timelineRef}>
            {frame.messages.map((m) => (
              <div key={m.index} className="row">
                <span className="swatch" style={{ background: CATEGORY_META[m.category].color }} />
                <span className="row-role">
                  #{m.index} {m.role}
                  {m.tool_name ? ` · ${m.tool_name}` : ''}
                  {m.tool_calls?.length ? ` → ${m.tool_calls.map((t) => t.name).join(', ')}` : ''}
                </span>
                <span className="row-tokens">{fmt(m.tokens)} tok</span>
                <span className="row-preview">{m.preview}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  )
}
