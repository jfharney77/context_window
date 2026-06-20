import { useState, useRef } from 'react'
import { CATEGORY_META, fmt, segWidth } from '../shared'

// A single context bar split into a shared-prefix segment (rendered muted) and
// the branch's own divergent tail (rendered in full category colour), so the
// fork point reads as a visual seam.
function BranchBar({ branch, sharedMessages, windowTokens }) {
    return (
        <>
            <div className="bar branch-bar">
                {sharedMessages.map((m) => (
                    <div
                        key={`s${m.index}`}
                        className="seg branch-seg-shared"
                        style={{
                            width: segWidth(m.tokens, windowTokens),
                            background: CATEGORY_META[m.category]?.color ?? '#6b7280',
                        }}
                        title={`shared #${m.index} ${m.role} — ${fmt(m.tokens)} tokens\n${m.preview}`}
                    />
                ))}
                {sharedMessages.length > 0 && branch.messages.length > 0 && (
                    <div className="branch-fork-seam" title="Branches diverge here" />
                )}
                {branch.messages.map((m) => (
                    <div
                        key={`d${m.index}`}
                        className="seg"
                        style={{
                            width: segWidth(m.tokens, windowTokens),
                            background: CATEGORY_META[m.category]?.color ?? '#6b7280',
                        }}
                        title={`#${m.index} ${m.role} — ${fmt(m.tokens)} tokens\n${m.preview}`}
                    />
                ))}
                <div
                    className="seg free"
                    style={{
                        width: segWidth(Math.max(windowTokens - branch.used_tokens, 0), windowTokens),
                        background: CATEGORY_META.free.color,
                    }}
                    title={`Free — ${fmt(Math.max(windowTokens - branch.used_tokens, 0))} tokens`}
                />
            </div>
            <div className="diff-bar-stats">
                <span><strong>{fmt(branch.divergent_tokens)}</strong> after fork</span>
                <span><strong>{fmt(branch.used_tokens)}</strong> total</span>
                <span className={branch.pct_used > 80 ? 'diff-pct-hot' : ''}><strong>{branch.pct_used}%</strong></span>
                <span>{branch.divergent_message_count} divergent msgs</span>
            </div>
        </>
    )
}

export default function BranchCompare() {
    const [pathA, setPathA] = useState('')
    const [pathB, setPathB] = useState('')
    const [contentA, setContentA] = useState(null)
    const [contentB, setContentB] = useState(null)
    const [labelA, setLabelA] = useState('Branch A')
    const [labelB, setLabelB] = useState('Branch B')
    const [result, setResult] = useState(null)
    const [error, setError] = useState(null)
    const [loading, setLoading] = useState(false)
    const fileRefA = useRef(null)
    const fileRefB = useRef(null)

    async function readFile(file, side) {
        const text = await file.text()
        if (side === 'a') { setContentA(text); setPathA(''); setLabelA(file.name) }
        else { setContentB(text); setPathB(''); setLabelB(file.name) }
    }

    function clearSide(side) {
        if (side === 'a') { setContentA(null); setLabelA('Branch A') }
        else { setContentB(null); setLabelB('Branch B') }
    }

    async function compare() {
        setLoading(true)
        setError(null)
        setResult(null)
        try {
            const body = {
                path_a: contentA ? null : (pathA.trim() || null),
                path_b: contentB ? null : (pathB.trim() || null),
                content_a: contentA ?? null,
                content_b: contentB ?? null,
                label_a: labelA,
                label_b: labelB,
            }
            const res = await fetch('/api/branch_compare', {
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

    const canCompare = (pathA.trim() || contentA) && (pathB.trim() || contentB)
    const window_ = result?.a?.context_window_tokens ?? 0
    const cheaper = result && (result.divergent_token_delta === 0
        ? null
        : result.divergent_token_delta > 0 ? result.label_a : result.label_b)

    return (
        <div className="diff-view branch-compare">
            <p className="hint">
                Load two alternate continuations of the <em>same</em> conversation — e.g. a retry, a
                regenerated answer, or a different tool path. The shared history is matched automatically;
                everything after the fork is compared so you can see which branch spends more context and
                exactly which turn the divergence begins.
            </p>

            <div className="diff-inputs">
                {[
                    { side: 'a', path: pathA, setPath: setPathA, content: contentA, label: labelA, fileRef: fileRefA },
                    { side: 'b', path: pathB, setPath: setPathB, content: contentB, label: labelB, fileRef: fileRefB },
                ].map(({ side, path, setPath, content, label, fileRef }) => (
                    <div key={side} className="diff-side">
                        <div className="diff-side-header">
                            <strong className="diff-side-letter">{side.toUpperCase()}</strong>
                            {content && <span className="diff-file-badge">{label}</span>}
                        </div>
                        <div className="diff-side-row">
                            <input
                                value={path}
                                onChange={(e) => {
                                    setPath(e.target.value)
                                    if (side === 'a') setContentA(null)
                                    else setContentB(null)
                                }}
                                placeholder="/path/to/branch_state.json"
                                disabled={!!content}
                            />
                            <button type="button" className="ghost" onClick={() => fileRef.current?.click()}>
                                Upload…
                            </button>
                            {content && (
                                <button type="button" className="ghost" onClick={() => clearSide(side)}>✕</button>
                            )}
                            <input
                                ref={fileRef}
                                type="file"
                                accept=".json,application/json"
                                style={{ display: 'none' }}
                                onChange={(e) => {
                                    const f = e.target.files?.[0]
                                    if (f) readFile(f, side)
                                    e.target.value = ''
                                }}
                            />
                        </div>
                    </div>
                ))}
            </div>

            <button onClick={compare} disabled={loading || !canCompare}>
                {loading ? 'Comparing…' : 'Find divergence →'}
            </button>

            {error && <div className="error" style={{ marginTop: 12 }}>{error}</div>}

            {result && (
                <div className="diff-result">
                    {/* Divergence summary */}
                    <div className="branch-summary">
                        {result.fully_shared ? (
                            <div className="branch-fork-note branch-identical">
                                These two branches are identical — they never diverge.
                            </div>
                        ) : (
                            <>
                                <div className="branch-fork-note">
                                    Branches share the first <strong>{result.shared_prefix_count}</strong>{' '}
                                    message{result.shared_prefix_count === 1 ? '' : 's'}{' '}
                                    (<strong>{fmt(result.shared_tokens)}</strong> tokens,{' '}
                                    {result.shared_pct_of_window}% of window), then fork at{' '}
                                    <strong>message #{result.divergence_index}</strong>.
                                </div>
                                {cheaper && (
                                    <div className="branch-verdict">
                                        After the fork, <strong>{cheaper}</strong> uses{' '}
                                        <strong>{fmt(Math.abs(result.divergent_token_delta))}</strong>{' '}
                                        fewer tokens.
                                    </div>
                                )}
                            </>
                        )}
                    </div>

                    {/* Stacked branch bars (shared prefix muted + divergent tail) */}
                    <div className="diff-bars">
                        {[result.a, result.b].map((b) => (
                            <div key={b.label} className="diff-bar-panel">
                                <div className="diff-bar-label">{b.label}</div>
                                <div className="diff-bar-meta">
                                    <span className="k">Model</span> {b.model}
                                    <span className="k" style={{ marginLeft: 14 }}>Tokenizer</span>
                                    <span className={b.tokenizer_approximate ? 'approx' : ''}>{b.tokenizer}</span>
                                </div>
                                <BranchBar branch={b} sharedMessages={result.shared_messages} windowTokens={window_} />
                            </div>
                        ))}
                    </div>

                    {/* Divergent-tail category delta */}
                    {!result.fully_shared && (
                        <div className="diff-delta">
                            <h3>Divergent token usage by category (B − A, after fork)</h3>
                            <div className="diff-delta-table">
                                <div className="diff-delta-row diff-delta-head">
                                    <span>Category</span>
                                    <span>{result.label_a}</span>
                                    <span>{result.label_b}</span>
                                    <span>Δ</span>
                                </div>
                                {Object.entries(result.divergent_delta_by_category).map(([cat, delta]) => {
                                    const tokA = result.a.totals_by_category[cat] ?? 0
                                    const tokB = result.b.totals_by_category[cat] ?? 0
                                    return (
                                        <div key={cat} className="diff-delta-row">
                                            <span>
                                                <span
                                                    className="swatch"
                                                    style={{ background: CATEGORY_META[cat]?.color ?? '#6b7280' }}
                                                />
                                                {CATEGORY_META[cat]?.label ?? cat}
                                            </span>
                                            <span>{fmt(tokA)}</span>
                                            <span>{fmt(tokB)}</span>
                                            <span className={delta > 0 ? 'delta-pos' : delta < 0 ? 'delta-neg' : ''}>
                                                {delta > 0 ? '+' : ''}{fmt(delta)}
                                            </span>
                                        </div>
                                    )
                                })}
                                <div className="diff-delta-row diff-delta-total">
                                    <span>Divergent total</span>
                                    <span>{fmt(result.a.divergent_tokens)}</span>
                                    <span>{fmt(result.b.divergent_tokens)}</span>
                                    <span className={result.divergent_token_delta > 0 ? 'delta-pos' : result.divergent_token_delta < 0 ? 'delta-neg' : ''}>
                                        {result.divergent_token_delta > 0 ? '+' : ''}{fmt(result.divergent_token_delta)}
                                    </span>
                                </div>
                            </div>
                        </div>
                    )}
                </div>
            )}
        </div>
    )
}
