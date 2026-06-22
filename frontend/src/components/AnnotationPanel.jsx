import { useState, useMemo } from 'react'

// Shows all annotations for the loaded run as a compact list.
// Each entry lets you jump to the message, edit, or delete the note in-place.
export default function AnnotationPanel({ messages = [], annotations = {}, onSelect, onAnnotate }) {
  const [collapsed, setCollapsed] = useState(false)
  const [exportCopied, setExportCopied] = useState(false)

  const annotated = useMemo(() => {
    const idxSet = Object.keys(annotations).map(Number).sort((a, b) => a - b)
    return idxSet
      .map((idx) => {
        const msg = messages.find((m) => m.index === idx)
        return msg ? { ...msg, note: annotations[idx] } : null
      })
      .filter(Boolean)
  }, [annotations, messages])

  if (!annotated.length) return null

  function copyAll() {
    const lines = annotated.map((m) =>
      `#${m.index} [${m.role}${m.tool_name ? `·${m.tool_name}` : ''}] (${m.tokens} tok)\n${m.note}`
    )
    navigator.clipboard?.writeText(lines.join('\n\n---\n\n')).then(() => {
      setExportCopied(true)
      setTimeout(() => setExportCopied(false), 1800)
    })
  }

  return (
    <section className="annotation-panel">
      <div className="annotation-panel-header">
        <h3 className="annotation-panel-title">
          📝 Notes
          <span className="annotation-panel-count">{annotated.length}</span>
        </h3>
        <div className="annotation-panel-controls">
          <button
            type="button"
            className="ghost annotation-copy-btn"
            onClick={copyAll}
            title="Copy all notes to clipboard"
          >
            {exportCopied ? '✓ Copied' : '⎘ Copy all'}
          </button>
          <button
            type="button"
            className="ghost annotation-collapse-btn"
            onClick={() => setCollapsed((v) => !v)}
            aria-expanded={!collapsed}
            aria-label={collapsed ? 'Expand notes panel' : 'Collapse notes panel'}
          >
            {collapsed ? '▶' : '▼'}
          </button>
        </div>
      </div>

      {!collapsed && (
        <ul className="annotation-list" role="list">
          {annotated.map((m) => (
            <li key={m.index} className="annotation-list-item">
              <button
                type="button"
                className="annotation-jump-btn"
                title={`Jump to message #${m.index}`}
                onClick={() => onSelect && onSelect(m)}
              >
                <span className="annotation-msg-id">#{m.index}</span>
                <span className="annotation-msg-role">
                  {m.role}{m.tool_name ? ` · ${m.tool_name}` : ''}
                </span>
                <span className="annotation-msg-tokens">{m.tokens.toLocaleString()} tok</span>
              </button>
              <p className="annotation-note-text">{m.note}</p>
              <div className="annotation-item-actions">
                <button
                  type="button"
                  className="ghost annotation-edit-btn"
                  onClick={() => onAnnotate && onAnnotate(m.index)}
                  title="Edit note"
                >
                  ✏️ Edit
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
