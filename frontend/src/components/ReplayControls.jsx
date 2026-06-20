import { useEffect, useRef } from 'react'

const SPEEDS = [0.5, 1, 2, 4]

export default function ReplayControls({
  step,
  total,
  playing,
  speed,
  onStep,
  onTogglePlay,
  onSpeed,
  onExit,
  addedTokens = null,
  usedTokens = null,
  windowTokens = null,
  role = null,
}) {
  const intervalRef = useRef(null)

  useEffect(() => {
    if (!playing) {
      clearInterval(intervalRef.current)
      return
    }
    const ms = 600 / speed
    intervalRef.current = setInterval(() => {
      onStep((prev) => {
        if (prev >= total - 1) {
          onTogglePlay(false)
          return prev
        }
        return prev + 1
      })
    }, ms)
    return () => clearInterval(intervalRef.current)
  }, [playing, speed, total])

  useEffect(() => {
    function onKey(e) {
      const tag = e.target?.tagName
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return
      if (e.key === 'ArrowRight') { e.preventDefault(); onStep((p) => Math.min(p + 1, total - 1)) }
      if (e.key === 'ArrowLeft')  { e.preventDefault(); onStep((p) => Math.max(p - 1, 0)) }
      if (e.key === ' ')          { e.preventDefault(); onTogglePlay((v) => !v) }
      if (e.key === 'Escape')     { onExit() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [total])

  const pct = total > 1 ? Math.round((step / (total - 1)) * 100) : 100

  const fmt = (n) => (n == null ? '—' : n.toLocaleString())
  const fillPct =
    usedTokens != null && windowTokens
      ? Math.round((usedTokens / windowTokens) * 1000) / 10
      : null

  return (
    <div className="replay-controls">
      <div className="replay-header">
        <span className="replay-badge">⏪ Replay mode</span>
        <span className="replay-counter">
          Message <strong>{step + 1}</strong> / {total}
        </span>
        <span className="replay-pct">{pct}%</span>
        <button type="button" className="ghost replay-exit" onClick={onExit}>
          ✕ Exit replay
        </button>
      </div>

      <div className="replay-row">
        <button
          type="button"
          className="ghost replay-btn"
          onClick={() => onStep((p) => Math.max(p - 1, 0))}
          disabled={step === 0}
          title="Step back (←)"
        >
          ‹
        </button>

        <button
          type="button"
          className={`primary replay-play-btn${playing ? ' playing' : ''}`}
          onClick={() => onTogglePlay((v) => !v)}
          title="Play / Pause (Space)"
        >
          {playing ? '⏸ Pause' : '▶ Play'}
        </button>

        <button
          type="button"
          className="ghost replay-btn"
          onClick={() => onStep((p) => Math.min(p + 1, total - 1))}
          disabled={step === total - 1}
          title="Step forward (→)"
        >
          ›
        </button>

        <input
          type="range"
          className="replay-slider"
          min={0}
          max={total - 1}
          value={step}
          onChange={(e) => {
            onTogglePlay(false)
            onStep(Number(e.target.value))
          }}
          title={`Message ${step + 1} of ${total}`}
        />

        <div className="replay-speed-group">
          {SPEEDS.map((s) => (
            <button
              key={s}
              type="button"
              className={`ghost replay-speed-btn${speed === s ? ' active' : ''}`}
              onClick={() => onSpeed(s)}
            >
              {s}×
            </button>
          ))}
        </div>
      </div>

      {usedTokens != null && (
        <div className="replay-readout" aria-live="polite">
          <span className="replay-stat">
            {role && <em className={`replay-role role-${role}`}>{role}</em>}
            <span className="replay-delta">
              +{fmt(addedTokens)}
            </span>
            <span className="replay-stat-label">added this message</span>
          </span>
          <span className="replay-stat">
            <strong>{fmt(usedTokens)}</strong>
            <span className="replay-stat-label">
              tokens accumulated{fillPct != null ? ` · ${fillPct}% full` : ''}
            </span>
          </span>
        </div>
      )}
    </div>
  )
}
