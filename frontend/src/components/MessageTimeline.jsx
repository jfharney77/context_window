import { useState, useMemo, useEffect, useRef, useCallback } from 'react'
import { CATEGORY_META, fmt } from '../shared'

// Vertical list of every message with search + filter controls at the top.
const DELTA_THRESHOLDS = { low: 500, mid: 2000 }

function DeltaChip({ tokens }) {
  const cls = tokens >= DELTA_THRESHOLDS.mid ? 'delta-red'
    : tokens >= DELTA_THRESHOLDS.low ? 'delta-amber' : 'delta-green'
  return <span className={`delta-chip ${cls}`}>+{tokens.toLocaleString()}</span>
}

function heatColor(fraction) {
  const f = Math.max(0, Math.min(1, fraction))
  const r = Math.round(56 + f * (248 - 56))
  const g = Math.round(139 - f * (139 - 58))
  const b = Math.round(237 - f * (237 - 47))
  return `rgba(${r},${g},${b},${(0.08 + f * 0.30).toFixed(2)})`
}

export default function MessageTimeline({ messages, selected, onSelect, annotations = {}, onAnnotate, roleTheme, replayStep = null }) {
  const replayRowRef = useRef(null)

  useEffect(() => {
    if (replayStep !== null && replayRowRef.current) {
      replayRowRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }, [replayStep])
  const [query, setQuery] = useState('')
  const [roleFilter, setRoleFilter] = useState('all')
  const [minTok, setMinTok] = useState('')
  const [maxTok, setMaxTok] = useState('')

  const maxTokens = useMemo(() => Math.max(...(messages || []).map((m) => m.tokens), 1), [messages])

  const allRoles = useMemo(() => {
    const roles = new Set(messages.map((m) => m.role).filter(Boolean))
    return ['all', ...Array.from(roles).sort()]
  }, [messages])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const lo = minTok !== '' ? parseInt(minTok, 10) : -Infinity
    const hi = maxTok !== '' ? parseInt(maxTok, 10) : Infinity
    return messages.filter((m) => {
      if (roleFilter !== 'all' && m.role !== roleFilter) return false
      if (m.tokens < lo || m.tokens > hi) return false
      if (q) {
        const haystack = [m.preview, m.role, m.tool_name, ...(m.tool_calls?.map((t) => t.name) ?? [])]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        if (!haystack.includes(q)) return false
      }
      return true
    })
  }, [messages, query, roleFilter, minTok, maxTok])

  const active = query || roleFilter !== 'all' || minTok || maxTok

  const [systemCollapsed, setSystemCollapsed] = useState(true)
  const [collapsedClusters, setCollapsedClusters] = useState({})
  const toggleCluster = useCallback((key) => setCollapsedClusters((p) => ({ ...p, [key]: !p[key] })), [])

  const systemMessages = useMemo(() => filtered.filter((m) => m.category === 'system' || m.role === 'system'), [filtered])
  const systemTokens = useMemo(() => systemMessages.reduce((s, m) => s + m.tokens, 0), [systemMessages])

  const groups = useMemo(() => {
    const result = []
    let i = 0
    while (i < filtered.length) {
      const m = filtered[i]
      const isSys = m.category === 'system' || m.role === 'system'
      const isToolMsg = !isSys && (m.category === 'tool' || m.role === 'tool')
      if (isToolMsg) {
        let j = i
        while (j < filtered.length && (filtered[j].category === 'tool' || filtered[j].role === 'tool')) j++
        const slice = filtered.slice(i, j)
        if (slice.length >= 2) {
          const totalTok = slice.reduce((s, x) => s + x.tokens, 0)
          const key = `cluster-${slice[0].index}`
          result.push({ type: 'cluster', key, messages: slice, totalTok })
          i = j
          continue
        }
      }
      result.push({ type: 'message', message: m, isSystem: isSys })
      i++
    }
    return result
  }, [filtered])

  function clearFilters() {
    setQuery('')
    setRoleFilter('all')
    setMinTok('')
    setMaxTok('')
  }

  return (
    <section className="timeline">
      <h2>
        Messages{' '}
        <span className="filter-count">
          {filtered.length !== messages.length
            ? `${filtered.length} / ${messages.length}`
            : messages.length}
        </span>
      </h2>

      <div className="timeline-filters">
        <input
          className="filter-input"
          placeholder="Search content, role, tool…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          className="filter-select"
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value)}
        >
          {allRoles.map((r) => (
            <option key={r} value={r}>
              {r === 'all' ? 'All roles' : r}
            </option>
          ))}
        </select>
        <input
          className="filter-input filter-num"
          type="number"
          min="0"
          placeholder="Min tok"
          value={minTok}
          onChange={(e) => setMinTok(e.target.value)}
        />
        <input
          className="filter-input filter-num"
          type="number"
          min="0"
          placeholder="Max tok"
          value={maxTok}
          onChange={(e) => setMaxTok(e.target.value)}
        />
        {active && (
          <button type="button" className="ghost" onClick={clearFilters}>
            Clear
          </button>
        )}
      </div>

      {filtered.length === 0 && (
        <div className="no-results">No messages match the current filters.</div>
      )}

      {systemMessages.length > 0 && (
        <button type="button" className="tool-cluster-header system-prompt-header" onClick={() => setSystemCollapsed((v) => !v)}>
          <span>{systemCollapsed ? '▶' : '▼'}</span>
          <span className="cluster-label">System prompt — {fmt(systemTokens)} tokens</span>
        </button>
      )}

      {groups.map((g) => {
        if (g.isSystem && systemCollapsed) return null
        if (g.type === 'cluster') {
          const collapsed = collapsedClusters[g.key]
          return (
            <div key={g.key} className="tool-cluster">
              <button
                type="button"
                className="tool-cluster-header"
                onClick={() => toggleCluster(g.key)}
              >
                <span>{collapsed ? '▶' : '▼'}</span>
                <span className="cluster-label">🔧 Tool burst — {g.messages.length} calls, {fmt(g.totalTok)} tokens</span>
              </button>
              {!collapsed && g.messages.map((m) => {
                const isReplayCurrent = replayStep !== null && m.index === replayStep
                return (
                  <div
                    key={m.index}
                    ref={isReplayCurrent ? replayRowRef : null}
                    className={`row row-tool-child ${selected?.index === m.index ? 'active' : ''}${isReplayCurrent ? ' replay-current' : ''}`}
                    style={{ background: heatColor(m.tokens / maxTokens) }}
                    onClick={() => onSelect(m)}
                  >
                    <span className="swatch" style={{ background: (roleTheme?.[m.category]) || CATEGORY_META[m.category]?.color }} />
                    <span className="row-role">
                      #{m.index} {m.role}
                      {m.tool_name ? ` · ${m.tool_name}` : ''}
                      {m.tool_calls?.length ? ` → ${m.tool_calls.map((t) => t.name).join(', ')}` : ''}
                    </span>
                    <span className="row-tokens">{fmt(m.tokens)} tok</span>
                    <DeltaChip tokens={m.delta ?? m.tokens} />
                    <span className="row-preview">{m.preview}</span>
                    {annotations[m.index] && (
                      <span className="row-annotation-badge" title={annotations[m.index]}>📝</span>
                    )}
                    {onAnnotate && (
                      <button type="button" className="row-annotate-btn"
                        title={annotations[m.index] ? 'Edit note' : 'Add note'}
                        onClick={(e) => { e.stopPropagation(); onAnnotate(m.index) }}>
                        {annotations[m.index] ? '✏️' : '＋'}
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          )
        }
        const m = g.message
        const isReplayCurrent = replayStep !== null && m.index === replayStep
        return (
          <div
            key={m.index}
            ref={isReplayCurrent ? replayRowRef : null}
            className={`row ${selected?.index === m.index ? 'active' : ''}${isReplayCurrent ? ' replay-current' : ''}`}
            style={{ background: heatColor(m.tokens / maxTokens) }}
            onClick={() => onSelect(m)}
          >
            <span className="swatch" style={{ background: (roleTheme?.[m.category]) || CATEGORY_META[m.category]?.color }} />
            <span className="row-role">
              #{m.index} {m.role}
              {m.tool_name ? ` · ${m.tool_name}` : ''}
              {m.tool_calls?.length ? ` → ${m.tool_calls.map((t) => t.name).join(', ')}` : ''}
            </span>
            <span className="row-tokens">{fmt(m.tokens)} tok</span>
            <DeltaChip tokens={m.delta ?? m.tokens} />
            <span className="row-preview">{m.preview}</span>
            {annotations[m.index] && (
              <span className="row-annotation-badge" title={annotations[m.index]}>📝</span>
            )}
            {onAnnotate && (
              <button
                type="button"
                className="row-annotate-btn"
                title={annotations[m.index] ? 'Edit note' : 'Add note'}
                onClick={(e) => { e.stopPropagation(); onAnnotate(m.index) }}
              >
                {annotations[m.index] ? '✏️' : '＋'}
              </button>
            )}
          </div>
        )
      })}
    </section>
  )
}
