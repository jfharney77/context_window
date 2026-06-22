import { useState, useMemo, useEffect, useRef, useCallback } from 'react'
import { CATEGORY_META, fmt } from '../shared'

// Vertical list of every message with search + filter controls at the top.
const DELTA_THRESHOLDS = { low: 500, mid: 2000 }

// Named filter combinations the user can save and recall across sessions.
const PRESETS_KEY = 'cv_filter_presets'

function loadPresets() {
  try {
    const raw = localStorage.getItem(PRESETS_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

function savePresets(arr) {
  try { localStorage.setItem(PRESETS_KEY, JSON.stringify(arr)) } catch {}
}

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

export default function MessageTimeline({ messages, selected, onSelect, annotations = {}, onAnnotate, roleTheme, replayStep = null, bookmarks = new Set(), onBookmark, baseline = null }) {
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
  // Per-group collapsed overrides. `undefined` means "use the group's default"
  // (tool bursts start expanded, tool-call groups start collapsed), so an
  // explicit true/false here records a deliberate user toggle.
  const [collapsedClusters, setCollapsedClusters] = useState({})
  const toggleCluster = useCallback((key, def) =>
    setCollapsedClusters((p) => ({ ...p, [key]: !(p[key] ?? def) })), [])

  const systemMessages = useMemo(() => filtered.filter((m) => m.category === 'system' || m.role === 'system'), [filtered])
  const systemTokens = useMemo(() => systemMessages.reduce((s, m) => s + m.tokens, 0), [systemMessages])

  const isTool = useCallback((m) => m.category === 'tool' || m.role === 'tool', [])

  const groups = useMemo(() => {
    const result = []
    let i = 0
    while (i < filtered.length) {
      const m = filtered[i]
      const isSys = m.category === 'system' || m.role === 'system'
      // Tool-call group: an assistant message that issues tool_calls, bundled
      // with the tool result message(s) it triggers (the immediately following
      // tool rows). Collapses a multi-step call→result exchange into one header.
      if (!isSys && m.tool_calls?.length) {
        let j = i + 1
        while (j < filtered.length && isTool(filtered[j])) j++
        if (j > i + 1) {
          const slice = filtered.slice(i, j)
          const totalTok = slice.reduce((s, x) => s + x.tokens, 0)
          const names = m.tool_calls.map((t) => t.name)
          result.push({ type: 'callgroup', key: `callgroup-${m.index}`, caller: m, messages: slice, totalTok, names })
          i = j
          continue
        }
      }
      // Tool burst: a run of consecutive tool messages with no preceding call
      // (e.g. fan-out results). Existing behaviour, kept for orphan tool rows.
      if (!isSys && isTool(m)) {
        let j = i
        while (j < filtered.length && isTool(filtered[j])) j++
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
  }, [filtered, isTool])

  // Keys of all collapsible tool groups, for the expand/collapse-all control.
  const toolGroupKeys = useMemo(
    () => groups.filter((g) => g.type === 'callgroup' || g.type === 'cluster').map((g) => g.key),
    [groups],
  )
  const setAllGroups = useCallback((collapsed) => {
    setCollapsedClusters((p) => {
      const next = { ...p }
      for (const k of toolGroupKeys) next[k] = collapsed
      return next
    })
  }, [toolGroupKeys])

  function clearFilters() {
    setQuery('')
    setRoleFilter('all')
    setMinTok('')
    setMaxTok('')
  }

  // Saved filter presets: name + the four filter fields, persisted to
  // localStorage so a frequently-used view can be recalled in one click.
  const [presets, setPresets] = useState(loadPresets)

  const persistPresets = useCallback((next) => {
    setPresets(next)
    savePresets(next)
  }, [])

  function saveCurrentPreset() {
    const name = window.prompt('Name this filter view:')?.trim()
    if (!name) return
    const filter = { query, roleFilter, minTok: String(minTok), maxTok: String(maxTok) }
    // Overwrite any existing preset with the same name rather than duplicating.
    const next = [...presets.filter((p) => p.name !== name), { name, filter }]
      .sort((a, b) => a.name.localeCompare(b.name))
    persistPresets(next)
  }

  function applyPreset(name) {
    const preset = presets.find((p) => p.name === name)
    if (!preset) return
    const f = preset.filter || {}
    setQuery(f.query ?? '')
    setRoleFilter(f.roleFilter ?? 'all')
    setMinTok(f.minTok ?? '')
    setMaxTok(f.maxTok ?? '')
  }

  function deletePreset(name) {
    if (!window.confirm(`Delete saved view "${name}"?`)) return
    persistPresets(presets.filter((p) => p.name !== name))
  }

  // Which saved preset (if any) matches the current filter state, so the
  // dropdown reflects the active view and the delete button knows its target.
  const activePresetName = useMemo(() => {
    const cur = { query, roleFilter, minTok: String(minTok), maxTok: String(maxTok) }
    const match = presets.find((p) => {
      const f = p.filter || {}
      return (f.query ?? '') === cur.query
        && (f.roleFilter ?? 'all') === cur.roleFilter
        && String(f.minTok ?? '') === cur.minTok
        && String(f.maxTok ?? '') === cur.maxTok
    })
    return match?.name ?? ''
  }, [presets, query, roleFilter, minTok, maxTok])

  // Shared renderer for one message row so plain rows, tool bursts and
  // tool-call groups stay visually identical.
  function renderRow(m, { child = false } = {}) {
    const isReplayCurrent = replayStep !== null && m.index === replayStep
    const isBookmarked = bookmarks.has(m.index)
    return (
      <div
        key={m.index}
        id={`msg-${m.index}`}
        ref={isReplayCurrent ? replayRowRef : null}
        className={`row ${child ? 'row-tool-child ' : ''}${selected?.index === m.index ? 'active' : ''}${isReplayCurrent ? ' replay-current' : ''}${isBookmarked ? ' row-bookmarked' : ''}`}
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
        {baseline !== null && baseline[m.index] !== undefined && (() => {
          const diff = m.tokens - baseline[m.index]
          if (diff === 0) return <span className="baseline-diff-chip zero" title="No change vs baseline">±0</span>
          const cls = diff > 0 ? 'pos' : 'neg'
          return (
            <span className={`baseline-diff-chip ${cls}`} title={`${diff > 0 ? '+' : ''}${diff} vs baseline (${fmt(baseline[m.index])} tok)`}>
              {diff > 0 ? '+' : ''}{fmt(diff)}
            </span>
          )
        })()}
        <DeltaChip tokens={m.delta ?? m.tokens} />
        <span className="row-preview">{m.preview}</span>
        {annotations[m.index] && (
          <span className="row-annotation-badge" title={annotations[m.index]}>📝</span>
        )}
        {onBookmark && (
          <button
            type="button"
            className={`row-bookmark-btn${isBookmarked ? ' row-bookmark-active' : ''}`}
            title={isBookmarked ? 'Remove bookmark' : 'Bookmark this message'}
            onClick={(e) => { e.stopPropagation(); onBookmark(m.index) }}
          >
            🔖
          </button>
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

      <div className="timeline-presets">
        <select
          className="filter-select preset-select"
          value={activePresetName}
          onChange={(e) => { if (e.target.value) applyPreset(e.target.value) }}
        >
          <option value="">
            {presets.length ? 'Saved views…' : 'No saved views'}
          </option>
          {presets.map((p) => (
            <option key={p.name} value={p.name}>{p.name}</option>
          ))}
        </select>
        <button
          type="button"
          className="ghost"
          onClick={saveCurrentPreset}
          disabled={!active}
          title={active ? 'Save the current filters as a named view' : 'Set some filters first'}
        >
          💾 Save view
        </button>
        {activePresetName && (
          <button
            type="button"
            className="ghost"
            onClick={() => deletePreset(activePresetName)}
            title={`Delete saved view "${activePresetName}"`}
          >
            🗑 Delete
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

      {toolGroupKeys.length > 0 && (
        <div className="tool-group-allctl">
          <button type="button" className="ghost" onClick={() => setAllGroups(false)}>Expand all tool groups</button>
          <button type="button" className="ghost" onClick={() => setAllGroups(true)}>Collapse all</button>
        </div>
      )}

      {groups.map((g) => {
        if (g.isSystem && systemCollapsed) return null
        if (g.type === 'callgroup') {
          // Tool-call groups start collapsed so long traces are scannable.
          const collapsed = collapsedClusters[g.key] ?? true
          const nameList = [...new Set(g.names)].join(', ')
          const results = g.messages.length - 1
          return (
            <div key={g.key} className="tool-cluster tool-callgroup">
              <button
                type="button"
                className="tool-cluster-header callgroup-header"
                onClick={() => toggleCluster(g.key, true)}
              >
                <span>{collapsed ? '▶' : '▼'}</span>
                <span className="cluster-label">
                  🔧 {nameList} — {results} result{results === 1 ? '' : 's'}, {fmt(g.totalTok)} tokens
                </span>
                {g.caller.preview && <span className="callgroup-intent">{g.caller.preview}</span>}
              </button>
              {!collapsed && g.messages.map((m) => renderRow(m, { child: true }))}
            </div>
          )
        }
        if (g.type === 'cluster') {
          const collapsed = collapsedClusters[g.key] ?? false
          return (
            <div key={g.key} className="tool-cluster">
              <button
                type="button"
                className="tool-cluster-header"
                onClick={() => toggleCluster(g.key, false)}
              >
                <span>{collapsed ? '▶' : '▼'}</span>
                <span className="cluster-label">🔧 Tool burst — {g.messages.length} calls, {fmt(g.totalTok)} tokens</span>
              </button>
              {!collapsed && g.messages.map((m) => renderRow(m, { child: true }))}
            </div>
          )
        }
        return renderRow(g.message)
      })}
    </section>
  )
}
