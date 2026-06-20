import { useState, useCallback } from 'react'

const STORAGE_KEY = 'cv_redact_patterns'

function loadPatterns() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? JSON.parse(raw) : []
  } catch {
    return []
  }
}

function savePatterns(arr) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(arr)) } catch {}
}

export function useRedactor() {
  const [patterns, setPatterns] = useState(loadPatterns)
  const [active, setActive] = useState(false)

  const compiled = patterns
    .map((p) => { try { return new RegExp(p, 'gi') } catch { return null } })
    .filter(Boolean)

  const redact = useCallback((text) => {
    if (!active || !text || compiled.length === 0) return text
    let out = text
    for (const re of compiled) {
      out = out.replace(re, '[REDACTED]')
    }
    return out
  }, [active, compiled.map((r) => r.source).join('|')])  // eslint-disable-line

  function updatePatterns(arr) {
    setPatterns(arr)
    savePatterns(arr)
  }

  return { patterns, updatePatterns, active, setActive, redact }
}

export default function RedactorPanel({ patterns, onUpdate, active, onToggle }) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')

  function addPattern() {
    const p = draft.trim()
    if (!p) return
    try {
      new RegExp(p)
      setError('')
    } catch {
      setError('Invalid regex')
      return
    }
    if (!patterns.includes(p)) onUpdate([...patterns, p])
    setDraft('')
  }

  function remove(p) {
    onUpdate(patterns.filter((x) => x !== p))
  }

  return (
    <div className="redactor-wrap">
      <button
        type="button"
        className={`ghost export-btn ${active ? 'redactor-active' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title="Regex-based message redactor"
      >
        🔏 Redactor{active ? ' (on)' : ''}
      </button>

      {open && (
        <div className="redactor-panel">
          <div className="redactor-header">
            <h4 className="redactor-title">🔏 Message redactor</h4>
            <label className="redactor-toggle">
              <input type="checkbox" checked={active} onChange={(e) => onToggle(e.target.checked)} />
              <span>Active</span>
            </label>
          </div>
          <p className="redactor-hint">
            Each pattern is a JavaScript regex. Matches are replaced with <code>[REDACTED]</code> in
            previews and the detail panel.
          </p>
          <div className="redactor-add-row">
            <input
              className="redactor-input"
              placeholder="e.g. sk-[A-Za-z0-9]{20,}"
              value={draft}
              onChange={(e) => { setDraft(e.target.value); setError('') }}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addPattern() } }}
            />
            <button type="button" className="primary" onClick={addPattern}>Add</button>
          </div>
          {error && <p className="redactor-error">{error}</p>}
          {patterns.length === 0 && (
            <p className="redactor-empty">No patterns yet.</p>
          )}
          <ul className="redactor-list">
            {patterns.map((p) => (
              <li key={p} className="redactor-item">
                <code className="redactor-pattern">{p}</code>
                <button type="button" className="ghost danger" onClick={() => remove(p)}>✕</button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
