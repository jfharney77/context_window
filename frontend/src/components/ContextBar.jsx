import { CATEGORY_META, fmt, segWidth } from '../shared'

// The full-window bar: one block per message (width = token share) plus the
// trailing free space, with a per-category legend underneath.
export default function ContextBar({ state, selected, onSelect, roleTheme }) {
  const window_ = state.context_window_tokens ?? 0

  function catColor(cat) {
    return (roleTheme && roleTheme[cat]) || CATEGORY_META[cat]?.color || '#6b7280'
  }

  return (
    <section className="bar-section">
      <h2>Context window layout</h2>
      <p className="hint">
        Each block is one message, in the order it sits in the context. Width = token share.
        Click a block to drill down, or use <kbd>←</kbd>/<kbd>→</kbd> to step between blocks.
      </p>
      {state.tokenizer_approximate && (
        <div className="approx-badge" title={state.tokenizer}>
          ⚠ Approximate token counts — {state.tokenizer}. This model has no public local
          tokenizer, so sizes are estimates.
        </div>
      )}
      <div className="bar">
        {state.messages.map((m) => (
          <div
            key={m.index}
            className={`seg ${selected?.index === m.index ? 'active' : ''}`}
            style={{ width: segWidth(m.tokens, window_), background: catColor(m.category) }}
            title={`#${m.index} ${m.role}${m.tool_name ? ` (${m.tool_name})` : ''} — ${fmt(m.tokens)} tokens\n${m.preview}`}
            onClick={() => onSelect(m)}
          />
        ))}
        <div
          className="seg free"
          style={{ width: segWidth(state.free_tokens, window_), background: catColor('free') }}
          title={`Free space — ${fmt(state.free_tokens)} tokens`}
        />
      </div>

      <div className="legend">
        {Object.entries(CATEGORY_META).map(([cat, meta]) => {
          const total = cat === 'free' ? state.free_tokens : state.totals_by_category[cat]
          if (!total) return null
          return (
            <span key={cat} className="legend-item">
              <span className="swatch" style={{ background: catColor(cat) }} />
              {meta.label}: {fmt(total)}
            </span>
          )
        })}
      </div>
    </section>
  )
}
