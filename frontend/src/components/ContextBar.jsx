import { useState, useMemo } from 'react'
import { CATEGORY_META, fmt, segWidth, segBackground, ESTIMATED_HINT } from '../shared'

// Green (cheap) → amber → red (dense) on a 0..1 normalized scale.
// Mirrors the standalone TokenDensityHeatmap ramp so both views use the same
// color language.
function heatColor(frac) {
  const f = Math.max(0, Math.min(1, frac))
  return `hsl(${140 - f * 140}, 70%, 45%)`
}

// The full-window bar: one block per message (width = token share) plus the
// trailing free space, with a per-category legend underneath.
//
// When the "density overlay" toggle is on, each segment also shows a bottom
// strip colored by token density (tokens ÷ chars). The strip uses the same
// token-proportional widths as the main bar, so a wide red strip means "a lot
// of tokens AND expensive per character" — the prime rewrite target. This is
// the complement of the standalone TokenDensityHeatmap below (which uses
// char-proportional widths to show which text regions are dense).
export default function ContextBar({ state, selected, onSelect, roleTheme, annotations = {}, onAnnotate }) {
  const [showDensity, setShowDensity] = useState(false)
  const window_ = state.context_window_tokens ?? 0

  function catColor(cat) {
    return (roleTheme && roleTheme[cat]) || CATEGORY_META[cat]?.color || '#6b7280'
  }

  // Per-message density info, computed only when the overlay is active.
  const densityData = useMemo(() => {
    if (!showDensity) return null
    const msgs = state.messages.filter((m) => (m.char_count || 0) > 0)
    if (!msgs.length) return null
    const densities = msgs.map((m) => m.tokens / m.char_count)
    const min = Math.min(...densities)
    const max = Math.max(...densities)
    const span = max - min
    const byIndex = {}
    msgs.forEach((m) => {
      const d = m.tokens / m.char_count
      byIndex[m.index] = { density: d, frac: span > 0 ? (d - min) / span : 0.5 }
    })
    return { byIndex, min, max }
  }, [showDensity, state.messages])

  return (
    <section className="bar-section">
      <h2>Context window layout</h2>
      <p className="hint">
        Each block is one message, in the order it sits in the context. Width = token share.
        Click or <kbd>Enter</kbd> to drill down, double-click or <kbd>F2</kbd> to annotate,
        or use <kbd>←</kbd>/<kbd>→</kbd> to step.
        Annotated blocks show a small dot.
      </p>
      <div className={`counts-badge ${state.counts_exact ? 'counts-exact' : 'counts-estimated'}`}>
        {state.counts_exact ? (
          <>
            ✓ Measured token counts
            {state.export_tokenizer ? <> — from <code>{state.export_tokenizer}</code></> : null}.
            Every block below is an exact count, so the widths are exact too.
          </>
        ) : (
          <>
            ◫ Some counts are estimated — hatched blocks below were counted by this
            viewer ({state.tokenizer}), not by the model that ran.
            {state.estimated_message_count
              ? ` ${state.estimated_message_count} of ${state.message_count} messages`
              : ''}
            {state.estimated_token_fraction
              ? ` (~${Math.round(state.estimated_token_fraction * 100)}% of counted tokens)`
              : ''}
            . Re-export with a current langgraph-cv to get exact counts.
          </>
        )}
      </div>
      {state.tokenizer_approximate && (
        <div className="approx-badge" title={state.tokenizer}>
          ⚠ Approximate token counts — {state.tokenizer}. This model has no public local
          tokenizer, so sizes are estimates.
        </div>
      )}
      {state.missing_token_counts && (
        <div
          className="approx-badge"
          title={`The loaded state file did not carry per-message token counts (token_count / tokens / usage), so they were estimated locally.${
            state.estimated_message_indices?.length
              ? ` Affected message${state.estimated_message_indices.length === 1 ? '' : 's'}: ${state.estimated_message_indices.join(', ')}${
                  state.estimated_message_count > state.estimated_message_indices.length ? ', …' : ''
                }.`
              : ''
          }`}
        >
          ⚠ {state.estimated_message_count}
          {state.message_count ? ` of ${state.message_count}` : ''} message
          {state.estimated_message_count === 1 ? '' : 's'} had no token count in the file —
          estimated from the {state.tokenizer_approximate ? 'approximate ' : ''}tokenizer
          {state.estimated_token_fraction
            ? ` (~${Math.round(state.estimated_token_fraction * 100)}% of counted tokens)`
            : ''}.
        </div>
      )}
      <div className="bar" role="group" aria-label="Context window segments">
        {state.messages.map((m) => {
          const info = densityData?.byIndex[m.index]
          const base = catColor(m.category)
          // Overlay: top 60% = category colour, bottom 40% = density heat colour.
          // Only applied when overlay is on AND the message has char_count data.
          const plain = info
            ? `linear-gradient(to bottom, ${base} 60%, ${heatColor(info.frac)} 60%)`
            : base
          // Estimated blocks are hatched so measured and guessed tokens can never
          // be confused for one another at a glance.
          const bg = segBackground(plain, m.estimated)
          const densityHint = info
            ? `; density ${info.density.toFixed(3)} tok/char`
            : ''
          const hasNote = Boolean(annotations[m.index])
          const label = `Message ${m.index}, ${m.role}${m.tool_name ? ` (${m.tool_name})` : ''}, ${fmt(m.tokens)} ${m.estimated ? 'estimated' : 'measured'} tokens${densityHint}${hasNote ? ', has note' : ''}${selected?.index === m.index ? ', selected' : ''}`
          return (
            <div
              key={m.index}
              role="button"
              className={`seg ${selected?.index === m.index ? 'active' : ''}${hasNote ? ' seg-annotated' : ''}${m.estimated ? ' seg-estimated' : ''}`}
              style={{ width: segWidth(m.tokens, window_), background: bg }}
              title={`#${m.index} ${m.role}${m.tool_name ? ` (${m.tool_name})` : ''} — ${fmt(m.tokens)} tokens${densityHint ? densityHint.replace('; density', '\nDensity:') : ''}\n${m.preview}${hasNote ? `\n📝 ${annotations[m.index]}` : ''}${m.estimated ? ESTIMATED_HINT : ''}`}
              aria-label={label}
              aria-pressed={selected?.index === m.index}
              tabIndex={0}
              onClick={() => onSelect(m)}
              onDoubleClick={onAnnotate ? (e) => { e.stopPropagation(); onAnnotate(m.index) } : undefined}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(m) }
                if (e.key === 'F2' && onAnnotate) { e.preventDefault(); onAnnotate(m.index) }
              }}
            >
              {hasNote && <span className="seg-note-dot" aria-hidden="true" />}
            </div>
          )
        })}
        <div
          className="seg free"
          aria-label={`Free space, ${fmt(state.free_tokens)} tokens`}
          style={{ width: segWidth(state.free_tokens, window_), background: catColor('free') }}
          title={`Free space — ${fmt(state.free_tokens)} tokens`}
        />
      </div>

      <div className="legend">
        {Object.entries(CATEGORY_META).map(([cat, meta]) => {
          const total = cat === 'free' ? state.free_tokens : state.totals_by_category[cat]
          if (!total) return null
          return (
            <span key={cat} className="legend-item" data-tooltip={meta.tooltip}>
              <span className="swatch" style={{ background: catColor(cat) }} aria-hidden="true" />
              {meta.label}: {fmt(total)}
            </span>
          )
        })}
      </div>

      {!state.counts_exact && (
        <div className="legend legend-hatch-key">
          <span className="legend-item" data-tooltip="This block's token count came from the exporter — it is what the model actually saw.">
            <span className="swatch" style={{ background: '#6b7280' }} aria-hidden="true" />
            Measured
          </span>
          <span className="legend-item" data-tooltip="This block's token count was estimated by the viewer's tokenizer because the export carried none.">
            <span
              className="swatch swatch-hatched"
              style={{ background: segBackground('#6b7280', true) }}
              aria-hidden="true"
            />
            Estimated
          </span>
        </div>
      )}

      <div className="density-overlay-controls">
        <label className="density-overlay-toggle">
          <input
            type="checkbox"
            checked={showDensity}
            onChange={(e) => setShowDensity(e.target.checked)}
          />
          {' '}Density overlay
        </label>
        {densityData && (
          <span className="density-overlay-scale" aria-label="Density range">
            <span className="density-overlay-ramp" aria-hidden="true" />
            <span className="density-overlay-range">
              {densityData.min.toFixed(2)} tok/char (low) → {densityData.max.toFixed(2)} tok/char (high)
            </span>
          </span>
        )}
      </div>
    </section>
  )
}
