import { useState, useEffect, useCallback } from 'react'

// Settings panel for the offline tokenizer fallback multiplier. When tiktoken
// can't be loaded (offline, missing wheel), token counts degrade to a whitespace
// word split scaled by this multiplier. 1.3 words->tokens is a fair average for
// English prose, but CJK / non-English / code-heavy transcripts tokenize very
// differently, so this lets the operator recalibrate the estimate.

// A few reference points to help users pick a sensible value for their content.
const PRESETS = [
  { label: 'English prose', value: 1.3, hint: 'default — averages ~1.3 tokens/word' },
  { label: 'Code-heavy', value: 1.8, hint: 'punctuation & identifiers split more' },
  { label: 'CJK / non-English', value: 2.5, hint: 'whitespace under-segments these scripts' },
]

export default function SettingsPanel() {
  const [open, setOpen] = useState(false)
  const [cfg, setCfg] = useState(null)       // {multiplier, default, min, max, tiktoken_available}
  const [value, setValue] = useState(1.3)    // working (unsaved) value
  const [status, setStatus] = useState(null) // {kind: 'ok'|'err', text}
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/settings/fallback_multiplier')
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      setCfg(data)
      setValue(data.multiplier)
    } catch (e) {
      setStatus({ kind: 'err', text: `Could not load settings: ${e.message}` })
    }
  }, [])

  useEffect(() => { if (open && !cfg) load() }, [open, cfg, load])

  const save = async () => {
    setSaving(true)
    setStatus(null)
    try {
      const res = await fetch('/api/settings/fallback_multiplier', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ multiplier: value }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      setCfg(data)
      setValue(data.multiplier)
      setStatus({
        kind: 'ok',
        text: `Saved ${data.multiplier}× — reload the current state to re-estimate with the new multiplier.`,
      })
    } catch (e) {
      setStatus({ kind: 'err', text: `Save failed: ${e.message}` })
    } finally {
      setSaving(false)
    }
  }

  const min = cfg?.min ?? 1.0
  const max = cfg?.max ?? 4.0
  const dirty = cfg != null && Number(value) !== Number(cfg.multiplier)

  return (
    <section className="settings-section" aria-label="Settings">
      <button
        type="button"
        className="ghost settings-toggle"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        aria-controls="settings-body"
      >
        <span aria-hidden="true">{open ? '▼' : '▶'}</span>
        {' '}⚙ Settings — Offline Tokenizer Fallback
      </button>

      {open && (
        <div id="settings-body" className="settings-body">
          <p className="settings-intro">
            When <strong>tiktoken</strong> is unavailable (offline, or the wheel isn't installed),
            token counts fall back to a whitespace word split scaled by a
            <strong> words→tokens multiplier</strong>. The default <strong>1.3</strong> suits
            English prose; raise it for code-heavy or non-English transcripts so estimates stay
            calibrated.
          </p>

          {cfg && !cfg.tiktoken_available && (
            <p className="settings-note settings-note-active" role="status">
              ⚠ tiktoken is <strong>not</strong> available here — this multiplier is currently
              driving your token estimates.
            </p>
          )}
          {cfg && cfg.tiktoken_available && (
            <p className="settings-note" role="status">
              ✓ tiktoken is available, so exact counts are used. This multiplier only applies if
              tiktoken later becomes unavailable.
            </p>
          )}

          {cfg ? (
            <>
              <div className="settings-row">
                <label htmlFor="fallback-multiplier-range" className="settings-label">
                  Fallback multiplier
                </label>
                <div className="settings-controls">
                  <input
                    id="fallback-multiplier-range"
                    type="range"
                    min={min}
                    max={max}
                    step="0.05"
                    value={value}
                    onChange={e => setValue(parseFloat(e.target.value))}
                    aria-valuemin={min}
                    aria-valuemax={max}
                    aria-valuenow={value}
                  />
                  <input
                    id="fallback-multiplier-number"
                    type="number"
                    className="settings-number"
                    min={min}
                    max={max}
                    step="0.05"
                    value={value}
                    aria-label="Fallback multiplier value"
                    onChange={e => {
                      const v = parseFloat(e.target.value)
                      if (!Number.isNaN(v)) setValue(v)
                    }}
                  />
                  <span className="settings-unit">× (range {min}–{max})</span>
                </div>
              </div>

              <div className="settings-presets" role="group" aria-label="Multiplier presets">
                {PRESETS.map(p => (
                  <button
                    key={p.value}
                    type="button"
                    className={`settings-preset${Number(value) === p.value ? ' active' : ''}`}
                    onClick={() => setValue(p.value)}
                    title={p.hint}
                    aria-pressed={Number(value) === p.value}
                  >
                    {p.label} <span className="settings-preset-val">{p.value}×</span>
                  </button>
                ))}
              </div>

              <div className="settings-actions">
                <button
                  type="button"
                  className="primary"
                  onClick={save}
                  disabled={saving || !dirty}
                >
                  {saving ? 'Saving…' : 'Save'}
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() => setValue(cfg.default)}
                  disabled={Number(value) === Number(cfg.default)}
                >
                  Reset to default ({cfg.default}×)
                </button>
                {dirty && <span className="settings-dirty">unsaved</span>}
              </div>
            </>
          ) : (
            !status && <p className="settings-intro">Loading…</p>
          )}

          {status && (
            <p
              className={`settings-status settings-status-${status.kind}`}
              role={status.kind === 'err' ? 'alert' : 'status'}
            >
              {status.text}
            </p>
          )}
        </div>
      )}
    </section>
  )
}
