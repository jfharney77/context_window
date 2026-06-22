import { useMemo, useState } from 'react'
import { fmt, CATEGORY_META } from '../shared'

const TOK_H = 64   // height of cumulative-token track
const DUR_H = 40   // height of per-turn duration bars
const GAP = 10     // vertical gap between the two tracks
const TOTAL_H = TOK_H + GAP + DUR_H
const W = 600

function fmtSecs(s) {
  if (s == null) return '—'
  if (s < 1) return `${Math.round(s * 1000)}ms`
  if (s < 60) return `${s.toFixed(1)}s`
  const m = Math.floor(s / 60)
  return `${m}m${Math.floor(s % 60).toString().padStart(2, '0')}s`
}

function durColor(secs) {
  if (secs == null || secs < 3) return '#10b981'
  if (secs < 10) return '#f59e0b'
  return '#ef4444'
}

function fmtAbsolute(secs) {
  const d = new Date(secs * 1000)
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export default function TimestampTimeline({ messages, selected, onSelect, roleTheme }) {
  const [tooltip, setTooltip] = useState(null)

  const data = useMemo(() => {
    if (!messages?.length) return null
    const times = messages.map((m) => {
      if (!m.created_at) return null
      const t = new Date(m.created_at).getTime()
      return isNaN(t) ? null : t / 1000
    })

    const withTs = times.filter((t) => t !== null)
    if (withTs.length < 2) return null

    const firstT = Math.min(...withTs)
    const lastT = Math.max(...withTs)
    const span = lastT - firstT
    if (span <= 0) return null

    let cumTokens = 0
    const totalTokens = messages.reduce((s, m) => s + m.tokens, 0)
    if (!totalTokens) return null

    let prevT = null
    const points = messages.map((m, i) => {
      const t = times[i]
      cumTokens += m.tokens
      const x = t !== null ? ((t - firstT) / span) * W : null
      const dur = t !== null && prevT !== null ? t - prevT : null
      if (t !== null) prevT = t
      return { m, i, x, t, dur, cumTokens }
    })

    const maxDur = Math.max(...points.map((p) => p.dur ?? 0), 1)

    const tickCount = 5
    const ticks = Array.from({ length: tickCount }, (_, i) => {
      const frac = i / (tickCount - 1)
      return { x: frac * W, label: fmtSecs(span * frac) }
    })

    const totalDur = span
    return { points, totalTokens, maxDur, totalDur, ticks, firstT, span }
  }, [messages])

  if (!data) return null

  const { points, totalTokens, maxDur, ticks, totalDur } = data
  const timedPts = points.filter((p) => p.x !== null)

  const tokenLine = timedPts
    .map((p) => {
      const y = TOK_H - 4 - (p.cumTokens / totalTokens) * (TOK_H - 8)
      return `${p.x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  const durBase = TOK_H + GAP

  function handleDotEnter(p) {
    setTooltip({ svgPct: (p.x / W) * 100, m: p.m, dur: p.dur, cumTokens: p.cumTokens, t: p.t })
  }

  return (
    <section className="ts-section">
      <h3 className="velocity-title">
        Timestamp timeline
        <span className="velocity-sub">
          token growth &amp; turn duration on real-time axis — {fmtSecs(totalDur)} total
        </span>
      </h3>
      <div className="ts-wrap">
        <svg
          className="ts-svg"
          viewBox={`0 0 ${W} ${TOTAL_H}`}
          preserveAspectRatio="none"
          aria-label="Timestamp timeline: cumulative tokens and turn duration on a real-time axis"
          onMouseLeave={() => setTooltip(null)}
        >
          {/* Grid lines for token track */}
          <line x1="0" y1="0" x2="0" y2={TOK_H} stroke="var(--border)" strokeWidth="1" />
          <line x1="0" y1={TOK_H} x2={W} y2={TOK_H} stroke="var(--border)" strokeWidth="1" />
          {/* Token track midline */}
          <line x1="0" y1={TOK_H / 2} x2={W} y2={TOK_H / 2} stroke="var(--border)" strokeWidth="0.5" strokeDasharray="4 4" opacity="0.5" />

          {/* Duration track baseline */}
          <line x1="0" y1={TOTAL_H} x2={W} y2={TOTAL_H} stroke="var(--border)" strokeWidth="1" />
          <line x1="0" y1={durBase} x2={W} y2={durBase} stroke="var(--border)" strokeWidth="0.5" strokeDasharray="4 4" opacity="0.5" />

          {/* Filled area under token line */}
          {timedPts.length > 1 && (
            <polyline
              points={[
                `0,${TOK_H}`,
                ...timedPts.map((p) => {
                  const y = TOK_H - 4 - (p.cumTokens / totalTokens) * (TOK_H - 8)
                  return `${p.x.toFixed(1)},${y.toFixed(1)}`
                }),
                `${timedPts[timedPts.length - 1].x.toFixed(1)},${TOK_H}`,
              ].join(' ')}
              fill="#38bdf8"
              opacity="0.08"
              stroke="none"
            />
          )}

          {/* Cumulative token polyline */}
          {timedPts.length > 1 && (
            <polyline
              points={tokenLine}
              fill="none"
              stroke="#38bdf8"
              strokeWidth="2"
              strokeLinejoin="round"
            />
          )}

          {/* Duration bars (bottom track) */}
          {points
            .filter((p) => p.x !== null && p.dur !== null && p.dur > 0)
            .map((p) => {
              const barH = Math.max(2, (p.dur / maxDur) * DUR_H)
              const barW = Math.max(4, (W / Math.max(points.length, 1)) * 0.55)
              return (
                <rect
                  key={p.i}
                  x={Math.max(0, p.x - barW / 2)}
                  y={durBase + DUR_H - barH}
                  width={barW}
                  height={barH}
                  fill={durColor(p.dur)}
                  opacity="0.85"
                  rx="1"
                  style={{ cursor: 'pointer' }}
                  onMouseEnter={() => handleDotEnter(p)}
                  onClick={() => onSelect(p.m)}
                />
              )
            })}

          {/* Message dots on token track */}
          {timedPts.map((p) => {
            const y = TOK_H - 4 - (p.cumTokens / totalTokens) * (TOK_H - 8)
            const color = roleTheme?.[p.m.category] || CATEGORY_META[p.m.category]?.color || '#6b7280'
            const isSel = selected?.index === p.m.index
            return (
              <circle
                key={p.i}
                cx={p.x.toFixed(1)}
                cy={y.toFixed(1)}
                r={isSel ? 5 : 3}
                fill={color}
                stroke={isSel ? '#fff' : 'none'}
                strokeWidth="1.5"
                style={{ cursor: 'pointer' }}
                onMouseEnter={() => handleDotEnter(p)}
                onClick={() => onSelect(p.m)}
              />
            )
          })}
        </svg>

        {tooltip && (
          <div
            className="ts-tooltip"
            style={{
              left: `${tooltip.svgPct}%`,
              transform: tooltip.svgPct > 70 ? 'translateX(-100%)' : undefined,
            }}
          >
            <div className="ts-tooltip-title">
              #{tooltip.m.index} <span className="ts-tooltip-role">{tooltip.m.role}</span>
              {tooltip.m.tool_name ? ` · ${tooltip.m.tool_name}` : ''}
            </div>
            {tooltip.t != null && (
              <div className="ts-tooltip-row">{fmtAbsolute(tooltip.t)}</div>
            )}
            <div className="ts-tooltip-row">{fmt(tooltip.m.tokens)} tok this turn</div>
            <div className="ts-tooltip-row">cumulative: {fmt(tooltip.cumTokens)}</div>
            {tooltip.dur != null && (
              <div className="ts-tooltip-row ts-dur" style={{ color: durColor(tooltip.dur) }}>
                ⏱ {fmtSecs(tooltip.dur)} since prev
              </div>
            )}
          </div>
        )}

        <div className="ts-xaxis">
          {ticks.map((tick, i) => (
            <span
              key={i}
              className="ts-tick"
              style={{ left: `${(tick.x / W) * 100}%`, transform: 'translateX(-50%)' }}
            >
              {tick.label}
            </span>
          ))}
        </div>

        <div className="ts-legend">
          <span className="ts-legend-item">
            <svg width="12" height="8"><line x1="0" y1="4" x2="12" y2="4" stroke="#38bdf8" strokeWidth="2" /></svg>
            cumulative tokens
          </span>
          <span className="ts-legend-item">
            <span className="ts-legend-swatch" style={{ background: '#10b981' }} /> fast (&lt;3s)
          </span>
          <span className="ts-legend-item">
            <span className="ts-legend-swatch" style={{ background: '#f59e0b' }} /> moderate (3–10s)
          </span>
          <span className="ts-legend-item">
            <span className="ts-legend-swatch" style={{ background: '#ef4444' }} /> slow (&gt;10s)
          </span>
        </div>

        <div className="ts-track-labels">
          <span className="ts-track-label">tokens</span>
          <span className="ts-track-label ts-track-label-dur">duration</span>
        </div>
      </div>
    </section>
  )
}
