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

// In-place editor that re-tokenizes a message by changed span only.
//
// POSTs the edited text to `/api/retokenize`, which splices it against the
// message's existing token ids (see `partial_retokenize` in the backend) so
// only the edited region is re-encoded. The response carries the payoff —
// how many tokens were reused verbatim vs. re-encoded — which we surface so the
// "partial" nature of the work is visible, plus the refreshed window totals the
// parent needs to keep the context bar aligned.
function RetokenizePanel({ index, initialText, onRetokenized }) {
  const [text, setText] = useState(initialText ?? '')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(null) // last /api/retokenize response
  const [err, setErr] = useState(null)

  const dirty = text !== (initialText ?? '')

  async function submit() {
    setBusy(true)
    setErr(null)
    try {
      const res = await fetch('/api/retokenize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ index, new_text: text }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      setResult(data)
      onRetokenized?.(data, text)
    } catch (e) {
      setErr(e.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="retok">
      <label className="retok-label" htmlFor={`retok-${index}`}>
        Edit message text, then re-tokenize only the changed span:
      </label>
      <textarea
        id={`retok-${index}`}
        className="retok-input"
        value={text}
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
      />
      <div className="retok-actions">
        <button
          type="button"
          className="retok-btn"
          disabled={busy || !dirty}
          onClick={submit}
          title="Re-encode only the edited region, reusing unchanged tokens"
        >
          {busy ? 'Re-tokenizing…' : '↻ Re-tokenize edit'}
        </button>
        {dirty && !busy && <span className="retok-dirty">unsaved edit</span>}
      </div>
      {err && <p className="retok-err">⚠ {err}</p>}
      {result && (
        <p className="retok-stats" role="status">
          {result.partial ? (
            <>
              <strong>Partial re-tokenize:</strong> reused {fmt(result.reused_tokens)}{' '}
              token{result.reused_tokens === 1 ? '' : 's'} verbatim, re-encoded only{' '}
              {fmt(result.retokenized_tokens)}.{' '}
            </>
          ) : (
            <>
              <strong>Full re-tokenize</strong> (edit too broad to splice).{' '}
            </>
          )}
          Message now {fmt(result.tokens)} tokens (
          {result.token_delta >= 0 ? '+' : ''}
          {fmt(result.token_delta)}); window {result.pct_used}% used.
        </p>
      )}
    </div>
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
export default function MessageDetail({ selected, detail, showTokens, onToggleTokens, rawText, onRetokenized }) {
  const [editing, setEditing] = useState(false)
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
            {onRetokenized && (
              <button
                type="button"
                className={editing ? 'on' : ''}
                onClick={() => setEditing((v) => !v)}
                title="Edit this message and re-tokenize only the changed span"
              >
                {editing ? '✕ Close edit' : '✎ Edit'}
              </button>
            )}
          </div>
          {editing && (
            <RetokenizePanel
              key={selected.index}
              index={selected.index}
              initialText={rawText ?? detail.text}
              onRetokenized={onRetokenized}
            />
          )}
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
