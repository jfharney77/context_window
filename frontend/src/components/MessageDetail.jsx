import { useState } from 'react'
import { TOKEN_COLORS, fmt } from '../shared'

// Copy text to the clipboard, falling back to a hidden textarea + execCommand
// for non-secure contexts (e.g. plain-http localhost) where navigator.clipboard
// is unavailable. Resolves to true on success.
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to the legacy path
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

// One-click button to copy a message's raw text for pasting elsewhere. Shows a
// brief "Copied!" confirmation (or "Failed") after the attempt.
function CopyButton({ text }) {
  const [status, setStatus] = useState(null) // 'ok' | 'err' | null
  async function onClick() {
    const ok = await copyText(text ?? '')
    setStatus(ok ? 'ok' : 'err')
    setTimeout(() => setStatus(null), 1500)
  }
  return (
    <button
      type="button"
      className="copy-btn"
      onClick={onClick}
      title="Copy this message's raw text to the clipboard"
    >
      {status === 'ok' ? '✓ Copied!' : status === 'err' ? '✗ Failed' : '📋 Copy text'}
    </button>
  )
}

const LAZY_THRESHOLD = 4000
const LAZY_HEAD = 200
const LAZY_TAIL = 200

function LazyText({ text }) {
  const [expanded, setExpanded] = useState(false)
  if (!text || text.length <= LAZY_THRESHOLD || expanded) {
    return (
      <pre className="content">
        {text}
        {expanded && text.length > LAZY_THRESHOLD && (
          <button className="lazy-collapse-btn" onClick={() => setExpanded(false)}>
            ▲ Collapse
          </button>
        )}
      </pre>
    )
  }
  const head = text.slice(0, LAZY_HEAD)
  const tail = text.slice(-LAZY_TAIL)
  const hidden = text.length - LAZY_HEAD - LAZY_TAIL
  return (
    <pre className="content">
      {head}
      <button className="lazy-expand-btn" onClick={() => setExpanded(true)}>
        … show full {text.length.toLocaleString()} chars ({hidden.toLocaleString()} hidden) …
      </button>
      {tail}
    </pre>
  )
}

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
        {fmt(selected.tokens)} tokens{selected.estimated ? ' (estimated)' : ''} ·{' '}
        {fmt(selected.char_count)} chars · occupies positions{' '}
        {fmt(selected.start)}–{fmt(selected.start + selected.tokens)} of the window
      </p>
      {selected.estimated && (
        <p className="hint" title="No per-message token count in the state file; counted with the local tokenizer.">
          ⚠ Token count estimated — not provided by the state file.
        </p>
      )}
      {detail ? (
        <>
          <div className="toggle">
            <button className={!showTokens ? 'on' : ''} onClick={() => onToggleTokens(false)}>
              Text
            </button>
            <button className={showTokens ? 'on' : ''} onClick={() => onToggleTokens(true)}>
              Tokens ({fmt(detail.token_list.length)})
            </button>
            <CopyButton text={detail.text} />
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
            <LazyText text={detail.text} />
          )}
        </>
      ) : (
        <p>Loading…</p>
      )}
    </section>
  )
}
