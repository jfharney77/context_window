import { useState, useRef } from 'react'
import { CATEGORY_META, fmt, segWidth, segBackground, ESTIMATED_HINT } from '../shared'

// `scale` is the window BOTH runs are drawn against, so the two bars line up and
// a run that used twice the context looks twice as long. It falls back to the
// run's own window when no common scale is supplied.
function MiniBar({ state, scale }) {
    const window_ = scale || state.context_window_tokens || 0
    const own = state.context_window_tokens ?? 0
    return (
        <>
            <div className="bar diff-mini-bar">
                {state.messages.map((m) => (
                    <div
                        key={m.index}
                        className={`seg${m.estimated ? ' seg-estimated' : ''}`}
                        style={{
                            width: segWidth(m.tokens, window_),
                            background: segBackground(
                                CATEGORY_META[m.category]?.color ?? '#6b7280',
                                m.estimated,
                            ),
                        }}
                        title={`#${m.index} ${m.role} — ${fmt(m.tokens)} tokens\n${m.preview}${m.estimated ? ESTIMATED_HINT : ''}`}
                    />
                ))}
                <div
                    className="seg free"
                    style={{ width: segWidth(state.free_tokens, window_), background: CATEGORY_META.free.color }}
                    title={`Free — ${fmt(state.free_tokens)} tokens`}
                />
                {/* When this run's window is smaller than the shared scale, the
                    remainder is drawn as out-of-bounds rather than as free space
                    it doesn't have. */}
                {own > 0 && window_ > own && (
                    <div
                        className="seg diff-out-of-window"
                        style={{ width: segWidth(window_ - own, window_) }}
                        title={`Beyond this run's ${fmt(own)}-token window`}
                    />
                )}
            </div>
            <div className="diff-bar-stats">
                <span><strong>{fmt(state.used_tokens)}</strong> used</span>
                <span className={state.pct_used > 80 ? 'diff-pct-hot' : ''}><strong>{state.pct_used}%</strong></span>
                <span><strong>{fmt(state.free_tokens)}</strong> free</span>
                <span>{state.messages?.length ?? 0} msgs</span>
                <span className="diff-bar-window">window {fmt(own)}</span>
            </div>
        </>
    )
}

function SystemPromptDiff({ spd }) {
    const empty = spd.tokens_a === 0 && spd.tokens_b === 0
    return (
        <div className="spd">
            <div className="spd-head">
                <h3>System prompt diff</h3>
                <div className="spd-stats">
                    {spd.added_tokens > 0 && (
                        <span className="spd-stat spd-add" title="Tokens added by new instructions">
                            +{fmt(spd.added_tokens)} tok added
                        </span>
                    )}
                    {spd.removed_tokens > 0 && (
                        <span className="spd-stat spd-del" title="Tokens removed">
                            −{fmt(spd.removed_tokens)} tok removed
                        </span>
                    )}
                    <span
                        className={`spd-stat spd-net ${spd.net_token_delta > 0 ? 'delta-pos' : spd.net_token_delta < 0 ? 'delta-neg' : ''}`}
                        title="Net change in system-prompt token cost (B − A)"
                    >
                        net {spd.net_token_delta > 0 ? '+' : ''}{fmt(spd.net_token_delta)} tok
                    </span>
                </div>
            </div>

            <div className="spd-meta">
                <span>A: <strong>{fmt(spd.tokens_a)}</strong> tok</span>
                <span>B: <strong>{fmt(spd.tokens_b)}</strong> tok</span>
                <span className={spd.tokenizer_approximate ? 'approx' : ''}>{spd.tokenizer}</span>
            </div>

            {empty ? (
                <p className="spd-note">Neither run has a system prompt.</p>
            ) : !spd.changed ? (
                <p className="spd-note">System prompts are identical.</p>
            ) : (
                <pre className="spd-body">
                    {spd.segments.map((seg, i) =>
                        seg.type === 'equal' ? (
                            <span key={i}>{seg.text}</span>
                        ) : (
                            <span
                                key={i}
                                className={seg.type === 'insert' ? 'spd-ins' : 'spd-rem'}
                                title={`${seg.type === 'insert' ? 'Added' : 'Removed'} — ${fmt(seg.tokens)} tokens`}
                            >
                                {seg.text}
                            </span>
                        )
                    )}
                </pre>
            )}
        </div>
    )
}

const OP_META = {
    added: { sign: '+', label: 'added', cls: 'mdiff-added' },
    removed: { sign: '−', label: 'removed', cls: 'mdiff-removed' },
    changed: { sign: '~', label: 'changed', cls: 'mdiff-changed' },
    equal: { sign: '=', label: 'unchanged', cls: 'mdiff-equal' },
}

// Message-level diff: which turns A and B do and don't share, and what each
// difference cost. Unchanged turns are collapsed by default — in a run that just
// continued, they are almost everything, and they are not what the question is.
function MessageDiff({ md }) {
    const [showEqual, setShowEqual] = useState(false)
    if (!md) return null
    const rows = md.entries.filter((e) => showEqual || e.op !== 'equal')
    const cats = Object.entries(md.by_category)

    return (
        <div className="mdiff">
            <div className="mdiff-head">
                <h3>Message diff (A → B)</h3>
                <div className="mdiff-counts">
                    <span className="mdiff-chip mdiff-added">+{md.counts.added} added</span>
                    <span className="mdiff-chip mdiff-removed">−{md.counts.removed} removed</span>
                    <span className="mdiff-chip mdiff-changed">~{md.counts.changed} changed</span>
                    <span className="mdiff-chip mdiff-equal">={md.counts.equal} unchanged</span>
                </div>
            </div>

            {cats.length > 0 && (
                <div className="mdiff-cats">
                    <div className="mdiff-cat-row mdiff-cat-head">
                        <span>Category</span><span>Added</span><span>Removed</span><span>Net</span>
                    </div>
                    {cats.map(([cat, c]) => (
                        <div key={cat} className="mdiff-cat-row">
                            <span>
                                <span
                                    className="swatch"
                                    style={{ background: CATEGORY_META[cat]?.color ?? '#6b7280' }}
                                />
                                {CATEGORY_META[cat]?.label ?? cat}
                            </span>
                            <span className={c.added ? 'delta-pos' : ''}>+{fmt(c.added)}</span>
                            <span className={c.removed ? 'delta-neg' : ''}>−{fmt(c.removed)}</span>
                            <span className={c.net > 0 ? 'delta-pos' : c.net < 0 ? 'delta-neg' : ''}>
                                {c.net > 0 ? '+' : ''}{fmt(c.net)}
                            </span>
                        </div>
                    ))}
                </div>
            )}

            <label className="mdiff-toggle">
                <input
                    type="checkbox"
                    checked={showEqual}
                    onChange={(e) => setShowEqual(e.target.checked)}
                />{' '}
                Show unchanged messages ({md.counts.equal})
            </label>

            {rows.length === 0 ? (
                <p className="mdiff-note">
                    {md.counts.equal > 0
                        ? 'The two runs hold exactly the same messages.'
                        : 'Both runs are empty.'}
                </p>
            ) : (
                <ul className="mdiff-list">
                    {rows.map((e, i) => {
                        const meta = OP_META[e.op]
                        return (
                            <li key={i} className={`mdiff-row ${meta.cls}`}>
                                <span className="mdiff-op" title={meta.label}>{meta.sign}</span>
                                <span className="mdiff-pos">
                                    {e.index_a ?? '—'}→{e.index_b ?? '—'}
                                </span>
                                <span
                                    className="swatch"
                                    style={{ background: CATEGORY_META[e.category]?.color ?? '#6b7280' }}
                                />
                                <span className="mdiff-role">
                                    {e.role}{e.tool_name ? ` (${e.tool_name})` : ''}
                                </span>
                                <span className="mdiff-preview" title={e.preview}>{e.preview}</span>
                                <span
                                    className={`mdiff-delta ${e.delta > 0 ? 'delta-pos' : e.delta < 0 ? 'delta-neg' : ''}`}
                                    title={`A: ${fmt(e.tokens_a ?? 0)} tok → B: ${fmt(e.tokens_b ?? 0)} tok`}
                                >
                                    {e.delta > 0 ? '+' : ''}{fmt(e.delta)}
                                </span>
                            </li>
                        )
                    })}
                </ul>
            )}
        </div>
    )
}

export default function DiffView() {
    const [pathA, setPathA] = useState('')
    const [pathB, setPathB] = useState('')
    const [contentA, setContentA] = useState(null)
    const [contentB, setContentB] = useState(null)
    const [labelA, setLabelA] = useState('Run A')
    const [labelB, setLabelB] = useState('Run B')
    const [diff, setDiff] = useState(null)
    const [error, setError] = useState(null)
    const [loading, setLoading] = useState(false)
    const fileRefA = useRef(null)
    const fileRefB = useRef(null)

    async function readFile(file, side) {
        const text = await file.text()
        if (side === 'a') {
            setContentA(text)
            setPathA('')
            setLabelA(file.name)
        } else {
            setContentB(text)
            setPathB('')
            setLabelB(file.name)
        }
    }

    function clearSide(side) {
        if (side === 'a') { setContentA(null); setLabelA('Run A') }
        else { setContentB(null); setLabelB('Run B') }
    }

    async function compare() {
        setLoading(true)
        setError(null)
        setDiff(null)
        try {
            const body = {
                path_a: contentA ? null : (pathA.trim() || null),
                path_b: contentB ? null : (pathB.trim() || null),
                content_a: contentA ?? null,
                content_b: contentB ?? null,
                label_a: labelA,
                label_b: labelB,
            }
            const res = await fetch('/api/diff', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            })
            const data = await res.json()
            if (!res.ok) throw new Error(data.detail || res.statusText)
            setDiff(data)
        } catch (e) {
            setError(e.message)
        } finally {
            setLoading(false)
        }
    }

    const canCompare = (pathA.trim() || contentA) && (pathB.trim() || contentB)

    return (
        <div className="diff-view">
            <p className="hint">
                Load two state.json files to compare their token usage side by side — useful for spotting
                how a prompt change or model switch shifts context pressure.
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
                                placeholder="/path/to/state.json"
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
                {loading ? 'Comparing…' : 'Compare →'}
            </button>

            {error && <div className="error" style={{ marginTop: 12 }}>{error}</div>}

            {diff && (
                <div className="diff-result">
                    {/* Stacked context bars */}
                    {diff.common_window_tokens ? (
                        <p className="hint diff-scale-note">
                            Both bars are drawn against a common scale of{' '}
                            <strong>{fmt(diff.common_window_tokens)}</strong> tokens, so their
                            lengths are directly comparable.
                        </p>
                    ) : null}
                    <div className="diff-bars">
                        {[diff.a, diff.b].map((s) => (
                            <div key={s.label} className="diff-bar-panel">
                                <div className="diff-bar-label">{s.label}</div>
                                <div className="diff-bar-meta">
                                    <span className="k">Model</span> {s.model}
                                    <span className="k" style={{ marginLeft: 14 }}>Tokenizer</span>
                                    <span className={s.tokenizer_approximate ? 'approx' : ''}>{s.tokenizer}</span>
                                </div>
                                <MiniBar state={s} scale={diff.common_window_tokens} />
                            </div>
                        ))}
                    </div>

                    {/* Message-level diff: added / removed / changed */}
                    <MessageDiff md={diff.message_diff} />

                    {/* System-prompt word-level diff */}
                    {diff.system_prompt_diff && <SystemPromptDiff spd={diff.system_prompt_diff} />}

                    {/* Delta table */}
                    <div className="diff-delta">
                        <h3>Category delta (B − A)</h3>
                        <div className="diff-delta-table">
                            <div className="diff-delta-row diff-delta-head">
                                <span>Category</span>
                                <span>A</span>
                                <span>B</span>
                                <span>Δ</span>
                            </div>
                            {Object.entries(diff.delta_by_category).map(([cat, delta]) => {
                                const tokA = diff.a.totals_by_category[cat] ?? 0
                                const tokB = diff.b.totals_by_category[cat] ?? 0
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
                                <span>Total used</span>
                                <span>{fmt(diff.a.used_tokens)}</span>
                                <span>{fmt(diff.b.used_tokens)}</span>
                                <span className={diff.used_delta > 0 ? 'delta-pos' : diff.used_delta < 0 ? 'delta-neg' : ''}>
                                    {diff.used_delta > 0 ? '+' : ''}{fmt(diff.used_delta)}
                                </span>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}
