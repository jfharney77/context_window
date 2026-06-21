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
  // Transport for the live feed: WebSocket (bidirectional — supports a manual
  // "Refresh now" push) or the original Server-Sent Events stream.
  const [transport, setTransport] = useState('ws') // 'ws' | 'sse'
  // Poll cadence the server reads the file at. Over WebSocket this is changed
  // live (via the `set_interval` control message) without reconnecting; over
  // SSE it's fixed at connection time, so changing it reconnects the stream.
  const [intervalMs, setIntervalMs] = useState(500)

  const samplesRef = useRef([]) // [{ t, used }] for rate estimation
  const timelineRef = useRef(null)
  const connRef = useRef(null) // active EventSource or WebSocket
  const intervalRef = useRef(intervalMs) // latest cadence for fresh connections

  // Consume one decoded frame from either transport — shapes are identical, so
  // the handling is shared. Returns nothing; updates component state.
  function applyEvent(msg) {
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

  // Open/close the live connection whenever we start/stop watching or switch
  // transport. Freezing stops the stream (and pins the last frame); resuming
  // re-opens it.
  useEffect(() => {
    if (!running || frozen || !path.trim()) return
    setStatus('connecting')
    setError(null)
    const qs =
      `path=${encodeURIComponent(path.trim())}&session=${SESSION_ID}` +
      `&interval_ms=${intervalRef.current}`

    if (transport === 'ws') {
      // ws(s):// mirrors the page's http(s):// scheme; Vite proxies /api with
      // ws:true so this reaches the backend in dev.
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws'
      const ws = new WebSocket(`${proto}://${window.location.host}/api/watch/ws?${qs}`)
      connRef.current = ws
      ws.onmessage = (ev) => {
        let msg
        try {
          msg = JSON.parse(ev.data)
        } catch {
          return
        }
        applyEvent(msg)
      }
      ws.onerror = () => {
        setStatus('error')
        setError('Connection lost — retrying…')
      }
      // A clean server-side close without a frozen pin reads as a dropped feed.
      ws.onclose = () => {
        if (connRef.current === ws) connRef.current = null
      }
      return () => {
        ws.close()
        if (connRef.current === ws) connRef.current = null
      }
    }

    const es = new EventSource(`/api/watch/stream?${qs}`)
    connRef.current = es
    es.onmessage = (ev) => {
      let msg
      try {
        msg = JSON.parse(ev.data)
      } catch {
        return
      }
      applyEvent(msg)
    }
    es.onerror = () => {
      // EventSource auto-reconnects; surface the blip but keep the last frame.
      setStatus('error')
      setError('Connection lost — retrying…')
    }
    return () => {
      es.close()
      if (connRef.current === es) connRef.current = null
    }
    // Over WebSocket the cadence is changed in place (see the set_interval
    // effect below), so intervalMs isn't a dep here — only SSE reconnects.
  }, [running, frozen, path, transport, transport === 'sse' ? intervalMs : null])

  // Push a live cadence change to the open WebSocket without reconnecting,
  // using the backend's `set_interval` control message. SSE can't be retuned
  // mid-stream, so it relies on the reconnect wired into the effect above.
  useEffect(() => {
    intervalRef.current = intervalMs
    const conn = connRef.current
    if (conn instanceof WebSocket && conn.readyState === WebSocket.OPEN) {
      conn.send(JSON.stringify({ cmd: 'set_interval', interval_ms: intervalMs }))
    }
  }, [intervalMs])

  // WebSocket-only: ask the server to re-read and push the file right now, even
  // if its mtime hasn't changed (handy for a file that's written atomically with
  // the same content, or to confirm the feed is live).
  function refreshNow() {
    const ws = connRef.current
    if (ws instanceof WebSocket && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ cmd: 'refresh' }))
    }
  }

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
        {transport === 'ws' && (
          <button
            type="button"
            className="ghost"
            onClick={refreshNow}
            disabled={status !== 'streaming' && status !== 'waiting'}
            title="Ask the server to re-read and push the file now (WebSocket)"
          >
            Refresh now
          </button>
        )}
        <label className="live-transport" title="Streaming transport for the live feed">
          <select
            value={transport}
            onChange={(e) => setTransport(e.target.value)}
            disabled={running && !frozen}
          >
            <option value="ws">WebSocket</option>
            <option value="sse">SSE</option>
          </select>
        </label>
        <label
          className="live-transport"
          title={
            transport === 'ws'
              ? 'Server poll cadence — changed live over the WebSocket'
              : 'Server poll cadence — reconnects the SSE stream when changed'
          }
        >
          <select value={intervalMs} onChange={(e) => setIntervalMs(Number(e.target.value))}>
            <option value={250}>250ms</option>
            <option value={500}>500ms</option>
            <option value={1000}>1s</option>
            <option value={2000}>2s</option>
          </select>
        </label>
      </form>
      <p className="loader-hint">
        Point this at a <code>state.json</code> that <code>cv_export.export_state_incremental()</code>{' '}
        rewrites during a run. Updates stream over{' '}
        {transport === 'ws' ? 'a WebSocket' : 'SSE'} every{' '}
        {intervalMs >= 1000 ? `${intervalMs / 1000}s` : `${intervalMs}ms`}.{' '}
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
                <span key={cat} className="legend-item" title={meta.tooltip}>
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
