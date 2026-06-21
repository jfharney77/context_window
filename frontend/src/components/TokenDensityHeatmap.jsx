import { useMemo, useState } from 'react'
import { fmt } from '../shared'

// Token *density* heatmap — tokens per character, per message.
//
// Where TokenVelocity/TimelineScrubber answer "which messages have the most
// tokens", this answers a different question: "which text is the most expensive
// per character of content". A high tokens/char ratio means the tokenizer is
// splitting that text into many small pieces — CJK and other non-Latin scripts,
// dense code/punctuation, base64 blobs, long unbroken identifiers. Those regions
// burn budget out of proportion to how much they "look like" in the transcript,
// so they're the best candidates to rewrite, externalize, or trim.
//
// Frontend-only: each message summary already carries `tokens` and `char_count`,
// so density is just their ratio — no backend round-trip.
//
// Two scale modes:
//   relative (default) — normalizes to the run's own [min, max] so the strip
//     always has contrast regardless of how dense the overall run is.
//   absolute — anchors at 0–1.0 tok/char so strips from different runs are
//     directly comparable. Reference points: ~0.25 = typical English prose,
//     ~0.40 = dense code, ~0.67 = CJK, ~1.0+ = symbol/base64.

// Tokens/char to characters/token, the more intuitive reading ("~3.8 chars
// make one token"). Guards the divide-by-zero on an all-symbol message.
function charsPerToken(density) {
  return density > 0 ? 1 / density : 0
}

// Green (cheap, lots of chars per token) → amber → red (dense, ~1 token per
// char) on the normalized 0..1 heat fraction. Mirrors the sev-{green,amber,red}
// palette used elsewhere but as a continuous HSL ramp.
function heatColor(frac) {
  const f = Math.max(0, Math.min(1, frac))
  return `hsl(${140 - f * 140}, 70%, 45%)`
}

// Absolute scale: 0 tok/char → green, 0.5 tok/char → amber, 1.0+ tok/char → red.
// This matches real-world ranges: English ~0.25, CJK ~0.67, symbol/blob ~1.0+.
const ABS_MAX = 1.0
function absFrac(density) {
  return Math.min(density / ABS_MAX, 1)
}

export default function TokenDensityHeatmap({ messages, selected, onSelect }) {
  const [hoverIdx, setHoverIdx] = useState(null) // array position under the cursor
  const [absoluteScale, setAbsoluteScale] = useState(false)

  // Only messages with actual text have a defined density; a zero-char entry
  // (e.g. an empty assistant turn) is dropped from the strip rather than shown
  // as a divide-by-zero artifact.
  const cells = useMemo(() => {
    const withText = (messages || []).filter((m) => (m.char_count || 0) > 0)
    return withText.map((m) => ({
      ...m,
      density: m.tokens / m.char_count,
    }))
  }, [messages])

  const stats = useMemo(() => {
    if (!cells.length) return null
    const densities = cells.map((c) => c.density)
    const min = Math.min(...densities)
    const max = Math.max(...densities)
    const totalChars = cells.reduce((s, c) => s + c.char_count, 0)
    const totalTokens = cells.reduce((s, c) => s + c.tokens, 0)
    // Character-weighted mean: the density of the conversation as a whole, not
    // the unweighted average of per-message ratios (which a tiny dense message
    // would skew).
    const avg = totalChars ? totalTokens / totalChars : 0
    const densest = cells.reduce((a, b) => (b.density > a.density ? b : a))
    return { min, max, avg, totalChars, densest }
  }, [cells])

  if (!cells.length || !stats) return null

  const { min, max, avg, densest } = stats
  const span = max - min

  // Map a density to a 0..1 heat fraction under the active scale mode.
  const fracOf = absoluteScale
    ? absFrac
    : (d) => (span > 0 ? (d - min) / span : 0.5)

  const cursorPos = hoverIdx ?? (
    selected ? cells.findIndex((c) => c.index === selected.index) : -1
  )
  const cursor = cursorPos >= 0 ? cells[cursorPos] : null

  // Scale legend endpoints depend on mode.
  const scaleLo = absoluteScale ? '0 tok/char' : `${min.toFixed(2)} tok/char`
  const scaleHi = absoluteScale ? `≥${ABS_MAX} tok/char` : `${max.toFixed(2)} tok/char`

  return (
    <section className="density-section">
      <h3 className="density-title">
        Token density heatmap
        <span className="density-sub">
          width = chars · color = tok/char — hotter = more tokens per character of text
        </span>
      </h3>

      <div className="density-strip" role="list" aria-label="Per-message token density">
        {cells.map((c, i) => {
          const frac = fracOf(c.density)
          // Width tracks how much *text* the message holds, so a wide red cell —
          // a lot of dense text — is the eye-catching, budget-dominant region.
          const widthPct = (100 * c.char_count) / stats.totalChars
          const isCursor = i === cursorPos
          return (
            <button
              type="button"
              key={c.index}
              role="listitem"
              className={`density-cell${isCursor ? ' cursor' : ''}`}
              style={{ width: `${widthPct}%`, background: heatColor(frac) }}
              title={`#${c.index} ${c.role} — ${c.density.toFixed(3)} tok/char (${charsPerToken(c.density).toFixed(1)} chars/tok)`}
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx(null)}
              onFocus={() => setHoverIdx(i)}
              onBlur={() => setHoverIdx(null)}
              onClick={() => onSelect?.(c)}
              aria-label={`Message ${c.index} ${c.role}, ${c.density.toFixed(2)} tokens per character`}
            />
          )
        })}
      </div>

      <div className="density-scale-row">
        <div className="density-scale" aria-hidden="true">
          <span className="density-scale-label">{scaleLo}</span>
          <div className="density-scale-bar" />
          <span className="density-scale-label">{scaleHi}</span>
        </div>
        <label className="density-abs-toggle" title="Anchor the color ramp at 0–1.0 tok/char so strips from different runs are comparable. Reference: ~0.25 = English prose, ~0.67 = CJK, ~1.0 = symbols/blobs.">
          <input
            type="checkbox"
            checked={absoluteScale}
            onChange={(e) => setAbsoluteScale(e.target.checked)}
          />
          {' '}Absolute scale
        </label>
      </div>

      <div className="density-readout">
        {cursor ? (
          <>
            <span className="density-readout-head">
              #{cursor.index} {cursor.role}
              {cursor.tool_name ? ` · ${cursor.tool_name}` : ''}
            </span>
            <span
              className="density-readout-val"
              style={{ color: heatColor(fracOf(cursor.density)) }}
            >
              {cursor.density.toFixed(3)} tok/char
            </span>
            <span className="density-readout-meta">
              {charsPerToken(cursor.density).toFixed(1)} chars/token ·{' '}
              {fmt(cursor.tokens)} tok over {fmt(cursor.char_count)} chars
            </span>
          </>
        ) : (
          <span className="density-readout-hint">
            Hover a cell to inspect its density · conversation avg{' '}
            <strong>{avg.toFixed(3)}</strong> tok/char ·{' '}
            densest is{' '}
            <button
              type="button"
              className="density-link"
              onClick={() => onSelect?.(densest)}
              title="Jump to the densest message"
            >
              #{densest.index} {densest.role} ({densest.density.toFixed(2)} tok/char)
            </button>
          </span>
        )}
      </div>
    </section>
  )
}
