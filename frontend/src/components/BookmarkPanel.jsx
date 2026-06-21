import { CATEGORY_META, fmt } from '../shared'

export default function BookmarkPanel({ messages, bookmarks, onSelect, onToggle, onClear }) {
  if (!bookmarks || bookmarks.size === 0) return null

  const pinned = []
  for (const m of messages) {
    if (bookmarks.has(m.index)) pinned.push(m)
  }
  if (pinned.length === 0) return null

  return (
    <section className="bookmark-panel">
      <div className="bookmark-panel-header">
        <h3 className="bookmark-panel-title">🔖 Bookmarks <span className="bookmark-count">{pinned.length}</span></h3>
        <button type="button" className="ghost bookmark-clear-btn" onClick={onClear} title="Remove all bookmarks">
          Clear all
        </button>
      </div>
      <ul className="bookmark-list">
        {pinned.map((m) => (
          <li key={m.index} className="bookmark-item">
            <button
              type="button"
              className="bookmark-jump-btn"
              onClick={() => {
                onSelect(m)
                document.getElementById(`msg-${m.index}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
              }}
            >
              <span
                className="bookmark-swatch"
                style={{ background: CATEGORY_META[m.category]?.color ?? '#6b7280' }}
              />
              <span className="bookmark-idx">#{m.index}</span>
              <span className="bookmark-role">{m.role}{m.tool_name ? ` · ${m.tool_name}` : ''}</span>
              <span className="bookmark-tok">{fmt(m.tokens)} tok</span>
              <span className="bookmark-preview">{m.preview?.slice(0, 80)}</span>
            </button>
            <button
              type="button"
              className="bookmark-remove-btn"
              title="Remove bookmark"
              onClick={() => onToggle(m.index)}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
