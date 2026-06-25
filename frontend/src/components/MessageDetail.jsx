import { useState } from 'react'
import { TOKEN_COLORS, fmt } from '../shared'
import { useApi } from '../api.jsx'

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

// "File as bug" — open a prefilled Linear/Jira ticket for this message.
//
// Asks the backend to build the ticket title + body (message text, token count,
// and context fill at this point) and the deep links for whichever trackers are
// configured server-side. Opening a link sends the user to the tracker's own
// create-issue form prefilled — no API tokens, they review & submit themselves.
// "Copy ticket text" always works, even with no tracker configured, so the body
// can be pasted into any board.
function FileAsBugButton({ index }) {
  const api = useApi()
  const [open, setOpen] = useState(false)
  const [data, setData] = useState(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)
  const [copied, setCopied] = useState(false)

  async function toggle() {
    if (open) { setOpen(false); return }
    setOpen(true)
    if (data) return
    setBusy(true)
    setErr(null)
    try {
      const res = await api.fetch('/api/file_as_bug', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ index }),
      })
      const d = await res.json()
      if (!res.ok) throw new Error(d.detail || res.statusText)
      setData(d)
    } catch (e) {
      setErr(e.message)
    } finally {
      setBusy(false)
    }
  }

  async function copyBody() {
    if (!data) return
    const ok = await copyText(`${data.title}\n\n${data.body}`)
    setCopied(ok)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className="filebug-wrap">
      <button
        type="button"
        className={open ? 'filebug-btn on' : 'filebug-btn'}
        onClick={toggle}
        title="Open a prefilled Linear/Jira ticket for this message"
      >
        🐞 File as bug
      </button>
      {open && (
        <div className="filebug-menu" role="menu">
          {busy && <p className="filebug-note">Building ticket…</p>}
          {err && <p className="filebug-err">⚠ {err}</p>}
          {data && (
            <>
              {data.urls?.linear && (
                <a className="filebug-item" role="menuitem" href={data.urls.linear}
                   target="_blank" rel="noopener noreferrer">↗ Open in Linear</a>
              )}
              {data.urls?.jira && (
                <a className="filebug-item" role="menuitem" href={data.urls.jira}
                   target="_blank" rel="noopener noreferrer">↗ Open in Jira</a>
              )}
              <button type="button" className="filebug-item" role="menuitem"
                      onClick={copyBody}>
                {copied ? '✓ Copied ticket text' : '📋 Copy ticket text'}
              </button>
              {!data.configured?.linear && !data.configured?.jira && (
                <p className="filebug-note">
                  No tracker configured. Set <code>LINEAR_WORKSPACE</code>/
                  <code>LINEAR_TEAM</code> or <code>JIRA_SITE</code>/
                  <code>JIRA_PROJECT_ID</code> on the server for one-click deep
                  links — meanwhile, copy the text into your board.
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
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
  const api = useApi()
  const [text, setText] = useState(initialText ?? '')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(null) // last /api/retokenize response
  const [err, setErr] = useState(null)

  const dirty = text !== (initialText ?? '')

  async function submit() {
    setBusy(true)
    setErr(null)
    try {
      const res = await api.fetch('/api/retokenize', {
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
            <FileAsBugButton index={selected.index} />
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
