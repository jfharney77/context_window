import { useState } from 'react'
import { fmt } from '../shared'
import { useApi } from '../api.jsx'

export default function TrimToFit({ state }) {
  const api = useApi()
  const window_ = state?.context_window_tokens ?? 128_000
  const used = state?.used_tokens ?? 0
  const [target, setTarget] = useState(Math.round(window_ * 0.75))
  const [result, setResult] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [confirmed, setConfirmed] = useState(false)

  async function run() {
    setLoading(true)
    setError(null)
    setResult(null)
    setConfirmed(false)
    try {
      const res = await api.fetch('/api/trim_to_fit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target_tokens: target }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      setResult(data)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  if (!state) return null

  return (
    <section className="trim-section">
      <h3 className="trim-title">✂ Trim to fit</h3>
      <p className="trim-hint">
        Enter a target token limit. The minimal set of oldest non-system messages
        will be highlighted for removal, and a <code>state_trimmed.json</code> will
        be written alongside the loaded file.
      </p>
      <div className="trim-controls">
        <label className="trim-label">
          Target tokens
          <input
            type="number"
            min={1}
            max={window_}
            value={target}
            onChange={(e) => { setTarget(Number(e.target.value)); setResult(null) }}
            className="alarm-input"
            style={{ width: 100 }}
          />
        </label>
        <span className="trim-pct">
          ({Math.round(100 * target / window_)}% of {fmt(window_)} window)
        </span>
        <button
          type="button"
          className="primary"
          onClick={run}
          disabled={loading || target <= 0}
        >
          {loading ? 'Computing…' : 'Compute'}
        </button>
      </div>

      {error && <div className="error" style={{ marginTop: 8 }}>{error}</div>}

      {result && (
        <div className="trim-result">
          {result.already_fits ? (
            <div className="trim-ok">
              ✅ Already fits — current usage ({fmt(result.used_tokens)} tokens) is under
              target ({fmt(result.target_tokens)}).
            </div>
          ) : (
            <>
              <p>
                Remove <strong>{result.remove_count}</strong> oldest non-system
                message{result.remove_count !== 1 ? 's' : ''} (indexes{' '}
                {result.remove_indexes.slice(0, 8).join(', ')}
                {result.remove_indexes.length > 8 ? '…' : ''}) to bring usage from{' '}
                <strong>{fmt(result.used_tokens)}</strong> → <strong>{fmt(result.tokens_after)}</strong> tokens
                ({result.pct_after}% of window).
              </p>
              <div className="trim-badges">
                {result.remove_indexes.map((idx) => (
                  <span key={idx} className="trim-badge">#{idx}</span>
                ))}
              </div>
              {!confirmed ? (
                <button
                  type="button"
                  className="primary"
                  onClick={() => setConfirmed(true)}
                >
                  Write state_trimmed.json
                </button>
              ) : (
                <div className="trim-written">
                  {result.trimmed_path
                    ? <span>✅ Written to <code>{result.trimmed_path}</code></span>
                    : <span>ℹ️ File not written (state was uploaded, not loaded from path)</span>}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  )
}
