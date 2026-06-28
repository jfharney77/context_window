import { useState, useRef } from 'react'
import { CATEGORY_META, fmt } from '../shared'

// Lineup matching the backend's default — one representative per tokenizer
// family. Users can toggle these or add their own comma-separated names.
const PRESET_MODELS = [
    'gpt-4o',
    'gpt-4',
    'claude-opus-4-8',
    'gemini-1.5-pro',
    'llama-3.1-8b',
    'qwen2.5',
    'mistral-7b',
]

// A single model's row. Every row is drawn on one shared scale (the widest
// window across the compared models) so token usage is directly comparable
// between models; a vertical marker shows where *this* model's window ends, so
// overflow is visible as segments spilling past the line.
// Render a model's token cost relative to the baseline: "baseline" for the
// reference model, otherwise a signed delta + percentage. Negative means this
// model's tokenizer is *more* efficient than the baseline on the same text.
function baselineBadge(m) {
    if (m.is_baseline) return <span className="mc-baseline-tag">baseline</span>
    if (m.delta_vs_baseline === 0) return <span className="mc-delta">±0</span>
    const up = m.delta_vs_baseline > 0
    // delta_comparable === false means this delta crosses the exact/approximate
    // tokenizer boundary — show it as an estimate (~) rather than a precise figure.
    const estimate = m.delta_comparable === false
    return (
        <span className={`mc-delta ${up ? 'up' : 'down'} ${estimate ? 'estimate' : ''}`}
            title={estimate ? 'Estimate — this delta spans an exact↔approximate tokenizer boundary' : undefined}>
            {estimate ? '~' : ''}{up ? '+' : '−'}{fmt(Math.abs(m.delta_vs_baseline))} ({up ? '+' : '−'}{Math.abs(m.pct_vs_baseline)}%)
        </span>
    )
}

function ModelRow({ m, scaleWindow, categories }) {
    const pct = (tokens) => (scaleWindow ? (100 * tokens) / scaleWindow : 0)
    const showLine = m.context_window_tokens < scaleWindow
    // Rows whose delta crosses the exact/approximate boundary are dashed/greyed
    // so an approximate-vs-exact percentage is never read as a precise figure.
    const estimateRow = m.delta_comparable === false && !m.is_baseline
    return (
        <div className={`mc-row ${estimateRow ? 'mc-row-estimate' : ''}`}>
            <div className="mc-row-head">
                <span className="mc-model">{m.model}</span>
                <span className={m.tokenizer_approximate ? 'approx' : ''}>{m.tokenizer}</span>
                {m.tokenizer_approximate && <span className="approx-tag">approx</span>}
                {baselineBadge(m)}
                {!m.fits && <span className="mc-overflow-tag">overflows by {fmt(m.overflow_tokens)}</span>}
            </div>
            <div className="mc-track">
                <div className="mc-fill">
                    {categories.map((cat) => {
                        const tok = m.totals_by_category[cat]
                        if (!tok) return null
                        return (
                            <div
                                key={cat}
                                className="mc-seg"
                                style={{
                                    width: `${pct(tok)}%`,
                                    background: CATEGORY_META[cat]?.color ?? '#6b7280',
                                }}
                                title={`${CATEGORY_META[cat]?.label ?? cat} — ${fmt(tok)} tokens`}
                            />
                        )
                    })}
                </div>
                {showLine && (
                    <div
                        className="mc-window-line"
                        style={{ left: `${pct(m.context_window_tokens)}%` }}
                        title={`${m.model} window — ${fmt(m.context_window_tokens)} tokens`}
                    />
                )}
            </div>
            <div className="mc-row-stats">
                <span className={m.fits ? '' : 'diff-pct-hot'}>
                    <strong>{fmt(m.used_tokens)}</strong> used
                </span>
                <span className={m.pct_used > 80 ? 'diff-pct-hot' : ''}>
                    <strong>{m.pct_used}%</strong> of {fmt(m.context_window_tokens)}
                </span>
                <span><strong>{fmt(m.free_tokens)}</strong> free</span>
            </div>
        </div>
    )
}

export default function ModelCompare() {
    const [path, setPath] = useState('')
    const [content, setContent] = useState(null)
    const [filename, setFilename] = useState('')
    const [selected, setSelected] = useState(() => new Set(PRESET_MODELS))
    const [extra, setExtra] = useState('')
    const [pinWindow, setPinWindow] = useState(false)
    // Empty string => let the backend pick the most efficient model as baseline.
    const [baseline, setBaseline] = useState('')
    const [result, setResult] = useState(null)
    const [error, setError] = useState(null)
    const [loading, setLoading] = useState(false)
    const fileRef = useRef(null)

    function toggle(model) {
        setSelected((prev) => {
            const next = new Set(prev)
            if (next.has(model)) next.delete(model)
            else next.add(model)
            return next
        })
    }

    async function readFile(file) {
        const text = await file.text()
        setContent(text)
        setFilename(file.name)
        setPath('')
    }

    function modelList() {
        const fromExtra = extra.split(',').map((s) => s.trim()).filter(Boolean)
        return [...selected, ...fromExtra]
    }

    async function compare() {
        setLoading(true)
        setError(null)
        setResult(null)
        try {
            const models = modelList()
            if (models.length === 0) throw new Error('Pick at least one model to compare.')
            const body = {
                path: content ? null : (path.trim() || null),
                content: content ?? null,
                models,
                // Pin every model to a common window so the bars isolate
                // tokenizer differences rather than window-size differences.
                window_override: pinWindow ? 200000 : null,
                // Measure every model against this one (empty => lightest).
                baseline: baseline || null,
            }
            const res = await fetch('/api/compare_models', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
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

    const canCompare = (path.trim() || content) && modelList().length > 0
    // Scale every bar to the widest window in the result so they're comparable.
    const scaleWindow = result
        ? Math.max(...result.models.map((m) => m.context_window_tokens))
        : 0

    return (
        <div className="model-compare">
            <p className="hint">
                Load one conversation and see how it tokenizes and fits across different models. Same
                history, different tokenizers and window sizes — useful for picking a model or
                predicting where a run will overflow.
            </p>

            <div className="mc-source">
                <input
                    value={content ? filename : path}
                    onChange={(e) => {
                        setPath(e.target.value)
                        setContent(null)
                    }}
                    placeholder="/path/to/state.json"
                    disabled={!!content}
                />
                <button type="button" className="ghost" onClick={() => fileRef.current?.click()}>
                    Upload…
                </button>
                {content && (
                    <button type="button" className="ghost" onClick={() => { setContent(null); setFilename('') }}>✕</button>
                )}
                <button
                    type="button"
                    className="ghost"
                    onClick={() => setPath('/home/john/fable5/context_window/sample_state.json')}
                >
                    Use sample path
                </button>
                <input
                    ref={fileRef}
                    type="file"
                    accept=".json,application/json"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                        const f = e.target.files?.[0]
                        if (f) readFile(f)
                        e.target.value = ''
                    }}
                />
            </div>

            <div className="mc-models">
                <div className="mc-models-label">Models</div>
                <div className="mc-chips">
                    {PRESET_MODELS.map((model) => (
                        <button
                            key={model}
                            type="button"
                            className={`mc-chip ${selected.has(model) ? 'on' : ''}`}
                            onClick={() => toggle(model)}
                        >
                            {model}
                        </button>
                    ))}
                </div>
                <input
                    className="mc-extra"
                    value={extra}
                    onChange={(e) => setExtra(e.target.value)}
                    placeholder="add more, comma-separated (e.g. o1, gemini-2.0-flash)"
                />
            </div>

            <div className="mc-controls">
                <label className="mc-checkbox">
                    <input
                        type="checkbox"
                        checked={pinWindow}
                        onChange={(e) => setPinWindow(e.target.checked)}
                    />
                    Pin all to a common 200k window (isolate tokenizer differences)
                </label>
                <label className="mc-baseline-select">
                    Baseline
                    <select value={baseline} onChange={(e) => setBaseline(e.target.value)}>
                        <option value="">most efficient</option>
                        {modelList().map((model) => (
                            <option key={model} value={model}>{model}</option>
                        ))}
                    </select>
                </label>
                <button onClick={compare} disabled={loading || !canCompare}>
                    {loading ? 'Comparing…' : 'Compare models →'}
                </button>
            </div>

            {error && <div className="error" style={{ marginTop: 12 }}>{error}</div>}

            {result && (
                <div className="mc-result">
                    <div className="mc-summary">
                        <span><span className="k">Source</span> {result.source_model}</span>
                        <span><span className="k">Messages</span> {result.message_count}</span>
                        <span><span className="k">Models</span> {result.models.length}</span>
                        <span><span className="k">Baseline</span> {result.baseline_model} ({fmt(result.baseline_used_tokens)})</span>
                        {result.window_override && (
                            <span><span className="k">Window</span> pinned to {fmt(result.window_override)}</span>
                        )}
                    </div>

                    {result.comparison_mixes_approximate && (
                        <div className="mc-mixed-warning" role="alert">
                            ⚠ Counts for <strong>{result.approximate_models.join(', ')}</strong> are
                            estimated with cl100k and <em>undercount</em> these models — deltas crossing
                            the exact↔approximate boundary (marked <span className="mc-delta estimate">~</span> /
                            dashed) are approximate, not exact model-efficiency figures.
                        </div>
                    )}

                    <div className="mc-rows">
                        {result.models.map((m) => (
                            <ModelRow key={m.model} m={m} scaleWindow={scaleWindow} categories={result.categories} />
                        ))}
                    </div>

                    <div className="legend">
                        {result.categories.map((cat) => (
                            <span key={cat} className="legend-item" title={CATEGORY_META[cat]?.tooltip}>
                                <span className="swatch" style={{ background: CATEGORY_META[cat]?.color ?? '#6b7280' }} />
                                {CATEGORY_META[cat]?.label ?? cat}
                            </span>
                        ))}
                    </div>

                    {/* Side-by-side token counts per category. */}
                    <div className="mc-table-wrap">
                        <table className="mc-table">
                            <thead>
                                <tr>
                                    <th>Category</th>
                                    {result.models.map((m) => (
                                        <th key={m.model}>{m.model}</th>
                                    ))}
                                </tr>
                            </thead>
                            <tbody>
                                {result.categories.map((cat) => (
                                    <tr key={cat}>
                                        <td title={CATEGORY_META[cat]?.tooltip}>
                                            <span className="swatch" style={{ background: CATEGORY_META[cat]?.color ?? '#6b7280' }} />
                                            {CATEGORY_META[cat]?.label ?? cat}
                                        </td>
                                        {result.models.map((m) => (
                                            <td key={m.model}>{fmt(m.totals_by_category[cat] ?? 0)}</td>
                                        ))}
                                    </tr>
                                ))}
                                <tr className="mc-table-total">
                                    <td>Total used</td>
                                    {result.models.map((m) => (
                                        <td key={m.model} className={m.fits ? '' : 'diff-pct-hot'}>{fmt(m.used_tokens)}</td>
                                    ))}
                                </tr>
                                <tr>
                                    <td>Window</td>
                                    {result.models.map((m) => (
                                        <td key={m.model}>{fmt(m.context_window_tokens)}</td>
                                    ))}
                                </tr>
                                <tr>
                                    <td>% used</td>
                                    {result.models.map((m) => (
                                        <td key={m.model} className={m.pct_used > 80 ? 'diff-pct-hot' : ''}>{m.pct_used}%</td>
                                    ))}
                                </tr>
                                <tr>
                                    <td>vs baseline</td>
                                    {result.models.map((m) => (
                                        <td key={m.model} className={m.delta_comparable === false && !m.is_baseline ? 'mc-estimate-cell' : ''}>
                                            {m.is_baseline
                                                ? '—'
                                                : `${m.delta_comparable === false ? '~' : ''}${m.delta_vs_baseline > 0 ? '+' : '−'}${fmt(Math.abs(m.delta_vs_baseline))} (${m.delta_vs_baseline > 0 ? '+' : '−'}${Math.abs(m.pct_vs_baseline)}%)`}
                                        </td>
                                    ))}
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            )}
        </div>
    )
}
