import { TOKEN_COLORS, fmt } from '../shared'

// Drill-down for one selected message: metadata plus a Text/Tokens toggle.
// `detail` (full text + token_list) loads asynchronously, so render a spinner
// until it arrives.
export default function MessageDetail({ selected, detail, showTokens, onToggleTokens }) {
  return (
    <section className="detail">
      <h2>
        Message #{selected.index} — {selected.role}
        {selected.tool_name ? ` (${selected.tool_name})` : ''}
      </h2>
      <p className="hint">
        {fmt(selected.tokens)} tokens · {fmt(selected.char_count)} chars · occupies positions{' '}
        {fmt(selected.start)}–{fmt(selected.start + selected.tokens)} of the window
      </p>
      {detail ? (
        <>
          <div className="toggle">
            <button className={!showTokens ? 'on' : ''} onClick={() => onToggleTokens(false)}>
              Text
            </button>
            <button className={showTokens ? 'on' : ''} onClick={() => onToggleTokens(true)}>
              Tokens ({fmt(detail.token_list.length)})
            </button>
          </div>
          {showTokens ? (
            <div className="tokens">
              {detail.token_list.map((t, i) => (
                <span
                  key={i}
                  className="token"
                  style={{ background: TOKEN_COLORS[i % TOKEN_COLORS.length] }}
                  title={`token ${i} · id ${t.id}`}
                >
                  {t.text.replace(/\n/g, '⏎').replace(/ /g, '·')}
                </span>
              ))}
            </div>
          ) : (
            <pre className="content">{detail.text}</pre>
          )}
        </>
      ) : (
        <p>Loading…</p>
      )}
    </section>
  )
}
