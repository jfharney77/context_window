import { useState, useEffect } from 'react'
import { CATEGORY_META, fmt } from '../shared'

export default function BookmarkPanel({ messages, bookmarks, onSelect, onToggle, onClear }) {
  const [open, setOpen] = useState(false)

  const pinned = []
  for (const m of messages) {
    if (bookmarks.has(m.index)) pinned.push(m)
  }

  // Close sidebar when all bookmarks are removed
  useEffect(() => {
    if (!bookmarks || bookmarks.size === 0) setOpen(false)
  }, [bookmarks])

  if (!bookmarks || bookmarks.size === 0) return null

  function jump(m) {
    onSelect(m)
    // Small delay so the detail panel starts loading before we scroll
    setTimeout(() => {
      document.getElementById(`msg-${m.index}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 50)
  }

  return (
    <div className={`bookmark-sidebar${open ? ' bookmark-sidebar-open' : ''}`} aria-label="Bookmarks sidebar">
      {/* Clickable handle tab — always visible on right edge */}
      <button
        type="button"
        className="bookmark-sidebar-handle"
        onClick={() => setOpen((v) => !v)}
        title={open ? 'Close bookmarks' : `${pinned.length} bookmark${pinned.length !== 1 ? 's' : ''} — click to open`}
        aria-expanded={open}
        aria-controls="bookmark-sidebar-panel"
      >
        <span className="bookmark-sidebar-handle-icon">🔖</span>
        <span className="bookmark-sidebar-handle-count">{pinned.length}</span>
      </button>

      {/* Sliding panel */}
      <div id="bookmark-sidebar-panel" className="bookmark-sidebar-panel" role="dialog" aria-label="Bookmarked messages">
        <div className="bookmark-panel-header">
          <h3 className="bookmark-panel-title">
            🔖 Bookmarks <span className="bookmark-count">{pinned.length}</span>
          </h3>
          <div style={{ display: 'flex', gap: 4 }}>
            <button type="button" className="ghost bookmark-clear-btn" onClick={onClear} title="Remove all bookmarks">
              Clear all
            </button>
            <button
              type="button"
              className="ghost bookmark-close-btn"
              onClick={() => setOpen(false)}
              title="Close sidebar"
              aria-label="Close bookmarks sidebar"
            >
              ✕
            </button>
          </div>
        </div>

        <p className="bookmark-sidebar-hint">
          Press <kbd>B</kbd> on a selected message to bookmark it.
        </p>

        <ul className="bookmark-list">
          {pinned.map((m) => (
            <li key={m.index} className="bookmark-item">
              <button
                type="button"
                className="bookmark-jump-btn"
                onClick={() => jump(m)}
              >
                <span
                  className="bookmark-swatch"
                  style={{ background: CATEGORY_META[m.category]?.color ?? '#6b7280' }}
                />
                <span className="bookmark-idx">#{m.index}</span>
                <span className="bookmark-role">{m.role}{m.tool_name ? ` · ${m.tool_name}` : ''}</span>
                <span className="bookmark-tok">{fmt(m.tokens)} tok</span>
                <span className="bookmark-preview">{m.preview?.slice(0, 60)}</span>
              </button>
              <button
                type="button"
                className="bookmark-remove-btn"
                title="Remove bookmark"
                aria-label={`Remove bookmark for message ${m.index}`}
                onClick={() => onToggle(m.index)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}
