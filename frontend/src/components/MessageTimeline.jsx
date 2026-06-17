import { CATEGORY_META, fmt } from '../shared'

// Vertical list of every message: swatch, role/tool, token count, preview.
export default function MessageTimeline({ messages, selected, onSelect }) {
  return (
    <section className="timeline">
      <h2>Messages</h2>
      {messages.map((m) => (
        <div
          key={m.index}
          className={`row ${selected?.index === m.index ? 'active' : ''}`}
          onClick={() => onSelect(m)}
        >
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
    </section>
  )
}
