import { useMemo, useRef, useState, useCallback } from 'react'
import { CATEGORY_META, fmt } from '../shared'

// Per-message token-spike strip you drag a cursor across to inspect spikes at a
// glance. Complements TokenVelocity (which plots *cumulative* tokens): here each
// bar is one message's own token cost, so big single-message spikes pop out and
// dragging the scrubber reads out exactly which message caused them.

const DELTA_THRESHOLDS = { low: 500, mid: 2000 } // mirror MessageTimeline's chips

function severity(tokens) {
  if (tokens >= DELTA_THRESHOLDS.mid) return 'red'
  if (tokens >= DELTA_THRESHOLDS.low) return 'amber'
  return 'green'
}

export default function TimelineScrubber({ messages, selected, onSelect, roleTheme }) {
  const trackRef = useRef(null)
  const [hoverIdx, setHoverIdx] = useState(null) // array position being inspected
  const [dragging, setDragging] = useState(false)

  const maxTokens = useMemo(
    () => Math.max(...(messages || []).map((m) => m.tokens), 1),
    [messages],
  )

  // Map a clientX onto an array position within the track.
  const posFromClientX = useCallback((clientX) => {
    const el = trackRef.current
    if (!el || !messages.length) return null
    const rect = el.getBoundingClientRect()
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    return Math.min(messages.length - 1, Math.round(frac * (messages.length - 1)))
  }, [messages])

  const handleMove = useCallback((e) => {
    const pos = posFromClientX(e.clientX)
    if (pos !== null) setHoverIdx(pos)
  }, [posFromClientX])

  const handleDown = useCallback((e) => {
    e.preventDefault()
    trackRef.current?.setPointerCapture?.(e.pointerId)
    setDragging(true)
    const pos = posFromClientX(e.clientX)
    if (pos !== null) {
      setHoverIdx(pos)
      onSelect(messages[pos])
    }
  }, [posFromClientX, messages, onSelect])

  const handleUp = useCallback((e) => {
    if (!dragging) return
    setDragging(false)
    trackRef.current?.releasePointerCapture?.(e.pointerId)
    const pos = posFromClientX(e.clientX)
    if (pos !== null) onSelect(messages[pos])
  }, [dragging, posFromClientX, messages, onSelect])

  const handleLeave = useCallback(() => {
    if (!dragging) setHoverIdx(null)
  }, [dragging])

  // Keyboard: arrow keys nudge the cursor and select, like the context bar.
  const handleKey = useCallback((e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const base = hoverIdx ?? messages.findIndex((m) => m.index === selected?.index)
    const cur = base < 0 ? 0 : base
    const next = e.key === 'ArrowRight'
      ? Math.min(messages.length - 1, cur + 1)
      : Math.max(0, cur - 1)
    setHoverIdx(next)
    onSelect(messages[next])
  }, [hoverIdx, messages, selected, onSelect])

  if (!messages?.length) return null

  const selectedPos = selected ? messages.findIndex((m) => m.index === selected.index) : -1
  // The readout follows the cursor while inspecting, else parks on the selection.
  const cursorPos = hoverIdx ?? (selectedPos >= 0 ? selectedPos : null)
  const cursorMsg = cursorPos !== null ? messages[cursorPos] : null
  const cursorPct = cursorPos !== null ? (cursorPos / Math.max(messages.length - 1, 1)) * 100 : null

  return (
    <section className="scrubber-section">
      <h3 className="scrubber-title">
        Timeline scrubber
        <span className="scrubber-sub">drag across to inspect per-message token spikes</span>
      </h3>

      <div className="scrubber-wrap">
        <div
          ref={trackRef}
          className={`scrubber-track${dragging ? ' dragging' : ''}`}
          role="slider"
          tabIndex={0}
          aria-label="Message timeline scrubber"
          aria-valuemin={0}
          aria-valuemax={messages.length - 1}
          aria-valuenow={cursorPos ?? 0}
          aria-valuetext={cursorMsg ? `Message ${cursorMsg.index}, ${cursorMsg.tokens} tokens` : undefined}
          onPointerDown={handleDown}
          onPointerMove={handleMove}
          onPointerUp={handleUp}
          onPointerLeave={handleLeave}
          onKeyDown={handleKey}
        >
          {messages.map((m, i) => {
            const h = Math.max(2, (m.tokens / maxTokens) * 100)
            const color = roleTheme?.[m.category] || CATEGORY_META[m.category]?.color || '#6b7280'
            const isCursor = i === cursorPos
            const isSel = i === selectedPos
            return (
              <div
                key={m.index}
                className={`scrubber-bar sev-${severity(m.tokens)}${isCursor ? ' cursor' : ''}${isSel ? ' selected' : ''}`}
                style={{ height: `${h}%`, background: color }}
              />
            )
          })}

          {cursorPct !== null && (
            <div className="scrubber-cursor" style={{ left: `${cursorPct}%` }} />
          )}
        </div>

        {cursorMsg && (
          <div
            className="scrubber-readout"
            style={{ left: `${cursorPct}%` }}
          >
            <span className="scrubber-readout-head">
              #{cursorMsg.index} {cursorMsg.role}
              {cursorMsg.tool_name ? ` · ${cursorMsg.tool_name}` : ''}
            </span>
            <span className={`scrubber-readout-tok sev-${severity(cursorMsg.tokens)}`}>
              {fmt(cursorMsg.tokens)} tok
            </span>
            {cursorMsg.preview && (
              <span className="scrubber-readout-preview">{cursorMsg.preview.slice(0, 90)}</span>
            )}
          </div>
        )}
      </div>

      <div className="scrubber-labels">
        <span>#{messages[0].index}</span>
        <span className="scrubber-peak">peak {fmt(maxTokens)} tok / msg</span>
        <span>#{messages[messages.length - 1].index}</span>
      </div>
    </section>
  )
}
