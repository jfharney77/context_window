import { useState, useRef, useEffect, useMemo, useCallback } from 'react'
import { fmt } from './shared'
import { makeApi } from './session.js'
import { ApiProvider } from './api.jsx'
import ContextBar from './components/ContextBar'
import MessageTimeline from './components/MessageTimeline'
import MessageDetail from './components/MessageDetail'
import CompactionPanel from './components/CompactionPanel'
import CompactionPreview from './components/CompactionPreview'
import TrimToFit from './components/TrimToFit'
import TokenVelocity from './components/TokenVelocity'
import TimestampTimeline from './components/TimestampTimeline'
import TimelineScrubber from './components/TimelineScrubber'
import SnapshotScrubber from './components/SnapshotScrubber'
import RoleThemePicker from './components/RoleThemePicker'
import ReplayControls from './components/ReplayControls'
import RedactorPanel, { useRedactor } from './components/RedactorPanel'
import ToolCallGraph from './components/ToolCallGraph'
import RetryPlanner from './components/RetryPlanner'
import RangeCompare from './components/RangeCompare'
import TokenDensityHeatmap from './components/TokenDensityHeatmap'
import ExportImage, { buildPngDataUrl } from './components/ExportImage'
import BookmarkPanel from './components/BookmarkPanel'
import AnnotationPanel from './components/AnnotationPanel'

const RECENTS_KEY = 'cv_recent_paths'
const RECENTS_MAX = 8
const ANNOTATIONS_KEY = 'cv_annotations'
const THEME_KEY = 'cv_role_theme'
const SLACK_WEBHOOK_KEY = 'cv_slack_webhook'

// Distinct accent per panel so several open viewers are easy to tell apart.
const PANEL_ACCENTS = ['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ef4444', '#06b6d4', '#ec4899', '#84cc16']

// How often each open panel pings its session: keeps it alive (well under the
// server's idle TTL) and detects eviction so the panel can transparently reload.
const KEEPALIVE_MS = 5 * 60 * 1000

// Color the "Used (X%)" readout by how full the context window is.
function pctSeverity(pct) {
  if (pct >= 90) return 'red'
  if (pct >= 75) return 'amber'
  return 'green'
}

const DEFAULT_THEME = {
  system: '#8b5cf6', human: '#3b82f6', ai: '#10b981',
  tool_call: '#f59e0b', tool_result: '#ef4444', other: '#6b7280', free: '#1f2937',
}

function loadTheme() {
  try {
    const raw = localStorage.getItem(THEME_KEY)
    return raw ? { ...DEFAULT_THEME, ...JSON.parse(raw) } : { ...DEFAULT_THEME }
  } catch {
    return { ...DEFAULT_THEME }
  }
}

function saveTheme(t) {
  try { localStorage.setItem(THEME_KEY, JSON.stringify(t)) } catch {}
}

// Price per 1 000 input tokens (USD). First substring match wins.
const PRICE_TABLE = [
  ['gpt-4.1', 0.002],
  ['gpt-4o-mini', 0.00015],
  ['gpt-4o', 0.0025],
  ['gpt-4-turbo', 0.01],
  ['gpt-4', 0.03],
  ['gpt-3.5', 0.0005],
  ['o1-mini', 0.003],
  ['o1', 0.015],
  ['o3-mini', 0.0011],
  ['o3', 0.01],
  ['claude-3-5-sonnet', 0.003],
  ['claude-3-5-haiku', 0.0008],
  ['claude-3-opus', 0.015],
  ['claude-3-haiku', 0.00025],
  ['claude', 0.003],
  ['gemini-1.5-pro', 0.00125],
  ['gemini-1.5-flash', 0.000075],
  ['gemini-2.0-flash', 0.0001],
  ['gemini', 0.00035],
  ['llama', 0.0],
  ['qwen', 0.0],
  ['mistral', 0.0],
]

function pricePerKTok(model) {
  const m = (model || '').toLowerCase()
  for (const [key, price] of PRICE_TABLE) {
    if (m.includes(key)) return price
  }
  return null
}

function loadAnnotations() {
  try {
    const raw = localStorage.getItem(ANNOTATIONS_KEY)
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

function saveAnnotations(obj) {
  try {
    localStorage.setItem(ANNOTATIONS_KEY, JSON.stringify(obj))
  } catch {}
}

function loadRecents() {
  try {
    const raw = localStorage.getItem(RECENTS_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return Array.isArray(arr) ? arr.filter((p) => typeof p === 'string') : []
  } catch {
    return []
  }
}

// One independent Context Visualizer bound to a single backend session
// (`sessionId`). Many of these can be mounted at once by the Workspace; each
// loads/inspects/compacts/exports its own state without touching the others.
export default function Viewer({
  sessionId,
  descriptor = {},
  index = 0,
  isActive = true,
  onActivate,
  onClose,
  onPatch,
}) {
  // Session-scoped API client: every request this panel makes carries its own
  // X-Session-Id (or `session` query param for SSE), so panels stay isolated.
  const api = useMemo(() => makeApi(sessionId), [sessionId])
  const accent = PANEL_ACCENTS[index % PANEL_ACCENTS.length]

  const [path, setPath] = useState(descriptor.source?.type === 'path' ? descriptor.source.path : '')
  const [label, setLabel] = useState(descriptor.label || '')
  const [labelTouched, setLabelTouched] = useState(Boolean(descriptor.label))
  const [state, setState] = useState(null)
  const [error, setError] = useState(null)
  const [selected, setSelected] = useState(null) // message summary
  const [detail, setDetail] = useState(null) // full message + token_list
  const [showTokens, setShowTokens] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadProgress, setLoadProgress] = useState(null) // {processed,total} while streaming
  const [keepLastN, setKeepLastN] = useState(4)
  const [thresholdPct, setThresholdPct] = useState(80)
  const [compaction, setCompaction] = useState(null)
  const [preview, setPreview] = useState(null)
  const [recents, setRecents] = useState(loadRecents)
  const [siblingRuns, setSiblingRuns] = useState(null) // null = not loaded yet
  const [siblingLoading, setSiblingLoading] = useState(false)
  const [baseline, setBaseline] = useState(null)
  const [alarmPct, setAlarmPct] = useState(80)
  const [alarmFired, setAlarmFired] = useState(false)
  const alarmFiredRef = useRef(false)
  const [showCost, setShowCost] = useState(true)
  const [showTopMessages, setShowTopMessages] = useState(false)
  const [gistStatus, setGistStatus] = useState(null)
  const [gistBusy, setGistBusy] = useState(false)
  const [notionStatus, setNotionStatus] = useState(null)
  const [notionBusy, setNotionBusy] = useState(false)
  const [slackWebhook, setSlackWebhook] = useState(() => {
    try { return localStorage.getItem(SLACK_WEBHOOK_KEY) || '' } catch { return '' }
  })
  const [slackEditing, setSlackEditing] = useState(false)
  const [slackStatus, setSlackStatus] = useState(null)
  const [slackBusy, setSlackBusy] = useState(false)
  const [bookmarks, setBookmarks] = useState(() => new Set())
  const [annotations, setAnnotations] = useState(loadAnnotations)
  const [editingAnnotation, setEditingAnnotation] = useState(null)
  const [annotationDraft, setAnnotationDraft] = useState('')
  const [annotationsPath, setAnnotationsPath] = useState(null)
  const [annotationsSidecarPath, setAnnotationsSidecarPath] = useState(null)
  const [annotationSaving, setAnnotationSaving] = useState(false)
  const [roleTheme, setRoleTheme] = useState(loadTheme)
  const { patterns: redactPatterns, updatePatterns: updateRedactPatterns, active: redactActive, setActive: setRedactActive, redact } = useRedactor()
  const [replayActive, setReplayActive] = useState(false)
  const [replayStep, setReplayStep] = useState(0)
  const [replayPlaying, setReplayPlaying] = useState(false)
  const [replaySpeed, setReplaySpeed] = useState(1)
  const [replayState, setReplayState] = useState(null)
  const [dragOver, setDragOver] = useState(false)
  // Whether the backend will read a server-side path at all. Off by default
  // (CV_ALLOW_LOCAL_PATHS), in which case the path box is hidden entirely rather
  // than offered as a control that can only 403.
  const [localPaths, setLocalPaths] = useState(null)  // null = not yet known
  const [localRoot, setLocalRoot] = useState([])
  const dragDepth = useRef(0)
  const inputRef = useRef(null)
  const fileRef = useRef(null)
  const slackInputRef = useRef(null)
  // The current loaded source, used to auto-restore on mount and to transparently
  // reload if the backend session is evicted. `text` is kept for uploads so an
  // evicted upload can be re-posted; it is intentionally not persisted by onPatch.
  const sourceRef = useRef(descriptor.source || null)

  // Report a default label up to the workspace once a state loads, unless the
  // user has set their own.
  function setSource(s) {
    sourceRef.current = s
    const persisted = s?.type === 'path'
      ? { type: 'path', path: s.path }
      : s
        ? { type: 'content', filename: s.filename }
        : null
    onPatch?.({ source: persisted })
  }

  // Ask the backend once whether server-side path loading is enabled, so the
  // loader can show upload as the only way in when it isn't.
  useEffect(() => {
    let cancelled = false
    api.fetch('/api/health')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d) return
        setLocalPaths(Boolean(d.local_paths_enabled))
        setLocalRoot(d.local_root || [])
      })
      .catch(() => { if (!cancelled) setLocalPaths(false) })
    return () => { cancelled = true }
  }, [api])

  // Keep the compaction preview in sync with the loaded state and the controls.
  useEffect(() => {
    if (!state || loading) {
      setPreview(null)
      return
    }
    const ctrl = new AbortController()
    const t = setTimeout(async () => {
      try {
        const res = await api.fetch('/api/compaction_preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keep_last_n: keepLastN, threshold_pct: thresholdPct }),
          signal: ctrl.signal,
        })
        const data = await res.json()
        if (res.ok) setPreview(data)
      } catch {
        // aborted or transient — leave the previous preview in place
      }
    }, 150)
    return () => {
      clearTimeout(t)
      ctrl.abort()
    }
  }, [state, loading, keepLastN, thresholdPct, api])

  function rememberRecent(p) {
    setRecents((prev) => {
      const next = [p, ...prev.filter((x) => x !== p)].slice(0, RECENTS_MAX)
      try {
        localStorage.setItem(RECENTS_KEY, JSON.stringify(next))
      } catch { /* ignore storage failures */ }
      return next
    })
  }

  function beginLoad() {
    setLoading(true)
    setError(null)
    setSelected(null)
    setDetail(null)
    setShowTokens(false)
    setLoadProgress(null)
    setBookmarks(new Set())
  }

  function applyLoaded(data) {
    setState(data)
    setCompaction(null)
    setReplayActive(false)
    setReplayStep(0)
    setReplayPlaying(false)
    setReplayState(null)
    // Default the panel label to the model name unless the user renamed it.
    if (!labelTouched && data?.model) {
      setLabel(data.model)
      onPatch?.({ label: data.model })
    }
  }

  async function fetchServerAnnotations(p) {
    try {
      const res = await api.fetch(`/api/annotations?path=${encodeURIComponent(p)}`)
      if (!res.ok) return
      const data = await res.json()
      const notes = {}
      for (const [k, v] of Object.entries(data.notes || {})) {
        notes[parseInt(k, 10)] = v
      }
      setAnnotations(notes)
      setAnnotationsPath(p)
      setAnnotationsSidecarPath(data.sidecar_path || null)
    } catch {
      // Network failure: fall back to localStorage annotations already in state.
    }
  }

  function confirmLargeLoad(info, { hardBlock = false } = {}) {
    if (!info || !info.exceeds_threshold) return true
    if (hardBlock && info.exceeds_max) {
      setError(info.warning)
      return false
    }
    const msg =
      `${info.size_mb} MB is a large transcript and may take about ` +
      `${info.estimated_parse_seconds}s to parse — the page may be unresponsive ` +
      `while it loads.\n\nLoad anyway?`
    return window.confirm(msg)
  }

  async function precheckUpload(file) {
    try {
      const res = await api.fetch(api.withSession('/api/settings/size_precheck'))
      if (!res.ok) return null
      const s = await res.json()
      const exceedsThreshold = file.size > s.threshold_bytes
      const exceedsMax = file.size > s.max_bytes
      if (!exceedsThreshold && !exceedsMax) return null
      const sizeMb = Math.round((file.size / 1048576) * 100) / 100
      return {
        size_mb: sizeMb,
        estimated_parse_seconds: Math.round((file.size / s.parse_bytes_per_sec) * 10) / 10,
        exceeds_threshold: exceedsThreshold,
        exceeds_max: exceedsMax,
        max_bytes: s.max_bytes,
        warning: exceedsMax
          ? `${sizeMb} MB exceeds the ${s.max_mb} MB limit and cannot be loaded.`
          : null,
      }
    } catch {
      return null
    }
  }

  async function load(p) {
    beginLoad()
    try {
      const res = await api.fetch('/api/load', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      applyLoaded(data)
      setSource({ type: 'path', path: p })
      rememberRecent(p)
      fetchServerAnnotations(p)
    } catch (e) {
      setError(e.message)
      setState(null)
    } finally {
      setLoading(false)
    }
  }

  async function loadStream(p) {
    try {
      const res = await api.fetch(api.withSession(`/api/precheck?path=${encodeURIComponent(p)}`))
      if (res.ok && !confirmLargeLoad(await res.json())) return
    } catch { /* precheck unavailable — proceed to load */ }
    beginLoad()
    let partial = null
    let done = false
    const es = new EventSource(api.withSession(`/api/load_stream?path=${encodeURIComponent(p)}`))

    es.onmessage = (e) => {
      let ev
      try {
        ev = JSON.parse(e.data)
      } catch {
        return
      }
      if (ev.type === 'start') {
        partial = {
          model: ev.model,
          timestamp: ev.timestamp,
          tools: ev.tools,
          context_window_tokens: ev.context_window_tokens,
          used_tokens: 0,
          free_tokens: ev.context_window_tokens,
          pct_used: 0,
          totals_by_category: {},
          tokenizer: ev.tokenizer,
          tokenizer_approximate: ev.tokenizer_approximate,
          messages: [],
        }
        setState(partial)
        setCompaction(null)
        setLoadProgress({ processed: 0, total: ev.total_messages })
      } else if (ev.type === 'progress' && partial) {
        const w = partial.context_window_tokens || 0
        partial = {
          ...partial,
          used_tokens: ev.used_tokens,
          free_tokens: Math.max(w - ev.used_tokens, 0),
          pct_used: w ? Math.round((10000 * ev.used_tokens) / w) / 100 : 0,
          totals_by_category: ev.totals_by_category,
          messages: [...partial.messages, ...ev.messages],
        }
        setState(partial)
        setLoadProgress({ processed: ev.processed, total: ev.total })
      } else if (ev.type === 'complete') {
        done = true
        es.close()
        const { type, ...summary } = ev
        applyLoaded(summary)
        setSource({ type: 'path', path: p })
        setLoadProgress(null)
        setLoading(false)
        rememberRecent(p)
        fetchServerAnnotations(p)
      } else if (ev.type === 'error') {
        done = true
        es.close()
        setError(ev.detail)
        setState(null)
        setLoadProgress(null)
        setLoading(false)
      }
    }

    es.onerror = () => {
      es.close()
      if (done) return
      load(p)
    }
  }

  // Post raw JSON text (used by uploads and by eviction-recovery for uploads).
  async function loadContent(text, filename) {
    beginLoad()
    try {
      const res = await api.fetch('/api/load_content', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, filename }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      applyLoaded(data)
      setPath(filename)
      setSource({ type: 'content', filename, text })
      setAnnotationsPath(null)
      setAnnotationsSidecarPath(null)
      setAnnotations(loadAnnotations())
    } catch (e) {
      setError(e.message)
      setState(null)
    } finally {
      setLoading(false)
    }
  }

  async function loadFile(file) {
    if (!file) return
    if (!confirmLargeLoad(await precheckUpload(file), { hardBlock: true })) return
    const text = await file.text()
    await loadContent(text, file.name)
  }

  function onDragEnter(e) {
    e.preventDefault()
    dragDepth.current += 1
    setDragOver(true)
  }

  function onDragLeave(e) {
    e.preventDefault()
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setDragOver(false)
  }

  function onDrop(e) {
    e.preventDefault()
    dragDepth.current = 0
    setDragOver(false)
    const file = e.dataTransfer?.files?.[0]
    if (!file) return
    if (!file.name.endsWith('.json') && file.type !== 'application/json') {
      setError(`"${file.name}" doesn't look like a .json file`)
      return
    }
    loadFile(file)
  }

  async function loadSiblingRuns() {
    setSiblingLoading(true)
    try {
      const res = await api.fetch('/api/sibling_runs')
      const data = await res.json()
      setSiblingRuns(data.files ?? [])
    } catch {
      setSiblingRuns([])
    } finally {
      setSiblingLoading(false)
    }
  }

  async function exportMarkdown() {
    try {
      const res = await api.fetch('/api/export_markdown', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      const blob = new Blob([data.markdown], { type: 'text/markdown' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = data.filename || 'context-window.md'
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch (e) {
      setError(e.message)
    }
  }

  async function shareGist(mode = 'summary') {
    setGistBusy(true)
    setGistStatus(null)
    try {
      const res = await api.fetch('/api/export_gist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      let copied = false
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(data.url)
          copied = true
        }
      } catch { /* clipboard blocked — still show the URL below */ }
      setGistStatus({
        ok: true,
        url: data.url,
        msg: copied ? 'Gist created — URL copied to clipboard' : 'Gist created',
      })
    } catch (e) {
      setGistStatus({ ok: false, msg: e.message })
    } finally {
      setGistBusy(false)
    }
  }

  async function exportNotion() {
    setNotionBusy(true)
    setNotionStatus(null)
    try {
      let image_png_base64 = null
      try {
        image_png_base64 = await buildPngDataUrl(state, roleTheme, { dark: true, scale: 2 })
      } catch { /* screenshot is best-effort */ }
      const res = await api.fetch('/api/export_notion', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image_png_base64 }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      let copied = false
      try {
        if (data.url && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(data.url)
          copied = true
        }
      } catch { /* clipboard blocked */ }
      setNotionStatus({
        ok: true,
        url: data.url,
        msg: (copied ? 'Notion page created — URL copied' : 'Notion page created')
          + (data.image_note ? ` (${data.image_note})` : ''),
      })
    } catch (e) {
      setNotionStatus({ ok: false, msg: e.message })
    } finally {
      setNotionBusy(false)
    }
  }

  function saveSlackWebhook(url) {
    const v = (url || '').trim()
    setSlackWebhook(v)
    try {
      if (v) localStorage.setItem(SLACK_WEBHOOK_KEY, v)
      else localStorage.removeItem(SLACK_WEBHOOK_KEY)
    } catch { /* private mode — keep it in memory for this session */ }
  }

  async function shareSlack() {
    const url = (slackWebhook || '').trim()
    if (!url) { setSlackEditing(true); return }
    setSlackBusy(true)
    setSlackStatus(null)
    try {
      const res = await api.fetch('/api/export_slack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ webhook_url: url }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      setSlackStatus({ ok: true, msg: `Posted to Slack — ${data.model} at ${data.pct_used}% full` })
    } catch (e) {
      setSlackStatus({ ok: false, msg: e.message })
    } finally {
      setSlackBusy(false)
    }
  }

  async function runCompaction(keep, threshold) {
    try {
      const res = await api.fetch('/api/compact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keep_last_n: keep, threshold_pct: threshold }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      setCompaction(data)
    } catch (e) {
      setError(e.message)
    }
  }

  async function select(msg) {
    setSelected(msg)
    setShowTokens(false)
    setDetail(null)
    try {
      const res = await api.fetch(`/api/message/${msg.index}`)
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      setDetail(data)
    } catch (e) {
      setError(e.message)
    }
  }

  function applyRetokenize(res, newText) {
    setState((prev) => {
      if (!prev) return prev
      const messages = prev.messages.map((m) =>
        m.index === res.index
          ? { ...m, tokens: res.tokens, delta: res.tokens, char_count: newText.length,
              preview: newText.slice(0, 200), estimated: true }
          : m,
      )
      let running = 0
      for (const m of messages) {
        m.start = running
        running += m.tokens
      }
      return {
        ...prev,
        messages,
        used_tokens: res.used_tokens,
        free_tokens: res.free_tokens,
        pct_used: res.pct_used,
        totals_by_category: res.totals_by_category,
      }
    })
    setSelected((prev) =>
      prev && prev.index === res.index
        ? { ...prev, tokens: res.tokens, char_count: newText.length }
        : prev,
    )
    setDetail((prev) =>
      prev ? { ...prev, text: newText, token_list: res.token_list } : prev,
    )
  }

  // Token budget alarm: fire once when usage crosses alarmPct.
  useEffect(() => {
    if (!state) { alarmFiredRef.current = false; setAlarmFired(false); return }
    const crossed = state.pct_used >= alarmPct
    if (crossed && !alarmFiredRef.current) {
      alarmFiredRef.current = true
      setAlarmFired(true)
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        new Notification('Context budget alarm', {
          body: `${state.model}: context is ${state.pct_used}% full (threshold ${alarmPct}%)`,
        })
      } else if (typeof Notification !== 'undefined' && Notification.permission !== 'denied') {
        Notification.requestPermission().then((p) => {
          if (p === 'granted') {
            new Notification('Context budget alarm', {
              body: `${state.model}: context is ${state.pct_used}% full`,
            })
          }
        })
      }
    }
    if (!crossed) { alarmFiredRef.current = false; setAlarmFired(false) }
  }, [state?.pct_used, alarmPct])

  const top5Messages = useMemo(() => {
    if (!state?.messages) return []
    return [...state.messages].sort((a, b) => b.tokens - a.tokens).slice(0, 5)
  }, [state?.messages])

  const estimatedCost = useMemo(() => {
    if (!state) return null
    const rate = pricePerKTok(state.model)
    if (rate === null) return null
    return (state.used_tokens / 1000) * rate
  }, [state?.used_tokens, state?.model])

  function applyTheme(t) {
    setRoleTheme(t)
    saveTheme(t)
  }

  function enterReplay() {
    if (!state?.messages?.length) return
    setReplayStep(state.messages.length - 1)
    setReplayState(state)
    setReplayActive(true)
    setReplayPlaying(false)
  }

  function exitReplay() {
    setReplayActive(false)
    setReplayPlaying(false)
    setReplayState(null)
  }

  useEffect(() => {
    if (!replayActive) return
    const ctrl = new AbortController()
    api.fetch(`/api/replay/${replayStep}`, { signal: ctrl.signal })
      .then((r) => r.json())
      .then((data) => { if (data.messages) setReplayState(data) })
      .catch(() => {})
    return () => ctrl.abort()
  }, [replayActive, replayStep, api])

  const saveAnnotation = useCallback(async (idx, text, currentPath) => {
    if (currentPath) {
      setAnnotationSaving(true)
      try {
        const res = await api.fetch('/api/annotations', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: currentPath, message_index: idx, text }),
        })
        if (res.ok) {
          const data = await res.json()
          const notes = {}
          for (const [k, v] of Object.entries(data.notes || {})) {
            notes[parseInt(k, 10)] = v
          }
          setAnnotations(notes)
          if (data.sidecar_path) setAnnotationsSidecarPath(data.sidecar_path)
          return
        }
      } catch {
        // Fall through to localStorage on network error.
      } finally {
        setAnnotationSaving(false)
      }
    }
    setAnnotations((prev) => {
      const next = { ...prev }
      if (text.trim()) {
        next[idx] = text.trim()
      } else {
        delete next[idx]
      }
      saveAnnotations(next)
      return next
    })
  }, [api])

  function toggleBookmark(idx) {
    setBookmarks((prev) => {
      const next = new Set(prev)
      if (next.has(idx)) next.delete(idx)
      else next.add(idx)
      return next
    })
  }

  function clearBookmarks() {
    setBookmarks(new Set())
  }

  function pinBaseline() {
    if (!state) return
    const tokenMap = {}
    for (const m of state.messages) tokenMap[m.index] = m.tokens
    setBaseline({ model: state.model, used_tokens: state.used_tokens, messages: tokenMap })
  }

  function clearBaseline() { setBaseline(null) }

  // Auto-restore a path source when the panel first mounts (workspace restore).
  // Upload sources can't be restored (their body isn't persisted), so they show
  // an empty loader.
  useEffect(() => {
    const s = sourceRef.current
    if (s?.type === 'path' && s.path) loadStream(s.path)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Keep-alive + eviction recovery: ping this panel's session periodically. The
  // ping refreshes the session's last-active time (so an open panel isn't idle-
  // evicted) and, if the session was already evicted and recreated empty, the
  // panel transparently reloads its source.
  useEffect(() => {
    const t = setInterval(async () => {
      try {
        const res = await api.fetch('/api/session/ping')
        if (!res.ok) return
        const d = await res.json()
        if (!d.state_loaded && sourceRef.current && !loading) {
          const s = sourceRef.current
          if (s.type === 'path') loadStream(s.path)
          else if (s.type === 'content' && s.text) loadContent(s.text, s.filename)
        }
      } catch { /* transient — try again next tick */ }
    }, KEEPALIVE_MS)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api])

  const displayState = replayActive && replayState ? replayState : state
  const displayMessages = useMemo(() => {
    const msgs = displayState?.messages ?? []
    if (!redactActive) return msgs
    return msgs.map((m) => ({ ...m, preview: redact(m.preview) }))
  }, [displayState, redactActive, redact])
  const window_ = displayState?.context_window_tokens ?? 0

  function commitLabel(v) {
    const next = v.trim()
    setLabel(next)
    setLabelTouched(Boolean(next))
    onPatch?.({ label: next })
  }

  return (
    <ApiProvider api={api}>
      <section
        className={`viewer-panel${isActive ? ' viewer-active' : ''}`}
        style={{ '--panel-accent': accent }}
        onMouseDownCapture={onActivate}
        aria-label={`Context viewer: ${label || 'Viewer ' + (index + 1)}`}
      >
        <header className="viewer-panel-head">
          <span className="viewer-accent-dot" style={{ background: accent }} aria-hidden="true" />
          <input
            className="viewer-label-input"
            value={label}
            placeholder={`Viewer ${index + 1}`}
            onChange={(e) => setLabel(e.target.value)}
            onBlur={(e) => commitLabel(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
            title="Rename this viewer"
          />
          {state && (
            <span className="viewer-head-meta">
              <span className="viewer-head-model">{state.model}</span>
              <span className={`pct-used sev-${pctSeverity(state.pct_used)}`}>{state.pct_used}%</span>
            </span>
          )}
          {onClose && (
            <button
              type="button"
              className="ghost viewer-close-btn"
              onClick={onClose}
              title="Close this viewer"
              aria-label="Close this viewer"
            >
              ✕
            </button>
          )}
        </header>

        <div
          className={`dropzone ${dragOver ? 'dropzone-over' : ''}`}
          onDragEnter={onDragEnter}
          onDragOver={(e) => e.preventDefault()}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
          onClick={() => fileRef.current?.click()}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              fileRef.current?.click()
            }
          }}
          title="Drop a state.json here, or click to browse"
        >
          <span className="dropzone-icon">📂</span>
          <span className="dropzone-text">
            {dragOver ? 'Release to load' : 'Drag & drop a state.json here'}
          </span>
          <span className="dropzone-sub">or click to browse — no need to type a path</span>
        </div>
        {/* Lives outside the (gated) path form so the drop zone's click-to-browse
            keeps working when server-side path loading is disabled. */}
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          style={{ display: 'none' }}
          onChange={(e) => {
            const file = e.target.files?.[0]
            loadFile(file)
            e.target.value = ''
          }}
        />

        {localPaths !== false ? (
          <form
            className="loader"
            onSubmit={(e) => {
              e.preventDefault()
              if (path.trim()) loadStream(path.trim())
            }}
          >
            <input
              ref={inputRef}
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder="/absolute/path/to/state.json"
            />
            {recents.length > 0 && (
              <select
                className="recents"
                value=""
                onChange={(e) => {
                  const p = e.target.value
                  if (p) { setPath(p); loadStream(p) }
                }}
                title="Recently loaded files"
              >
                <option value="">Recent…</option>
                {recents.map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
            )}
            <button type="submit" disabled={loading}>
              {loading ? 'Loading…' : 'Load'}
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => fileRef.current?.click()}
              disabled={loading}
            >
              Upload file…
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => {
                const p = '/home/john/fable5/context_window/sample_state.json'
                setPath(p)
                loadStream(p)
              }}
            >
              Load sample
            </button>
          </form>
        ) : (
          <p className="loader-note">
            This viewer does not read files off the server. Drop a{' '}
            <code>state.json</code> above, or restart the backend with{' '}
            <code>CV_ALLOW_LOCAL_PATHS=1</code> to load by path.
          </p>
        )}

        {localPaths === true && localRoot.length > 0 && (
          <p className="loader-note">
            Server-side loading is limited to <code>{localRoot.join(', ')}</code>.
          </p>
        )}

        {loadProgress && loadProgress.total > 0 && (
          <div className="load-progress" role="progressbar"
               aria-valuemin={0} aria-valuemax={loadProgress.total}
               aria-valuenow={loadProgress.processed}>
            <div className="load-progress-track">
              <div
                className="load-progress-fill"
                style={{ width: `${Math.round((100 * loadProgress.processed) / loadProgress.total)}%` }}
              />
            </div>
            <span className="load-progress-label">
              Tokenizing {fmt(loadProgress.processed)} / {fmt(loadProgress.total)} messages…
            </span>
          </div>
        )}

        {localPaths !== false && (
        <div className="sibling-runs">
          <button
            type="button"
            className="ghost sibling-scan-btn"
            onClick={loadSiblingRuns}
            disabled={siblingLoading}
          >
            {siblingLoading ? 'Scanning…' : '🔍 Browse sibling runs'}
          </button>
          {siblingRuns !== null && siblingRuns.length === 0 && (
            <span className="sibling-empty">No loadable state files found in sibling projects.</span>
          )}
          {siblingRuns !== null && siblingRuns.length > 0 && (
            <select
              className="recents sibling-select"
              value=""
              onChange={(e) => {
                const p = e.target.value
                if (p) { setPath(p); loadStream(p) }
              }}
            >
              <option value="">— pick a run to load —</option>
              {siblingRuns.map((f) => (
                <option key={f.path} value={f.path}>
                  [{f.dir}] {f.name} · {f.model} · {f.message_count} msgs
                </option>
              ))}
            </select>
          )}
        </div>
        )}

        {error && <div className="error" role="alert">{error}</div>}

        {state && (
          <>
            <section className="meta">
              <div><span className="k">Model</span> {state.model}</div>
              <div><span className="k">Window</span> {fmt(window_)} tokens</div>
              <div>
                <span className="k">Used</span> {fmt(state.used_tokens)}{' '}
                <span className={`pct-used sev-${pctSeverity(state.pct_used)}`}>
                  ({state.pct_used}%)
                </span>
                {baseline && (() => {
                  const diff = state.used_tokens - baseline.used_tokens
                  const pctDiff = baseline.used_tokens ? (diff / baseline.used_tokens * 100).toFixed(1) : null
                  return (
                    <span className={`baseline-total-diff ${diff > 0 ? 'pos' : diff < 0 ? 'neg' : 'zero'}`}
                          title={`vs baseline (${baseline.model}, ${fmt(baseline.used_tokens)} tok)`}>
                      {diff > 0 ? '+' : ''}{fmt(diff)}{pctDiff ? ` (${diff > 0 ? '+' : ''}${pctDiff}%)` : ''}
                    </span>
                  )
                })()}
              </div>
              <div><span className="k">Free</span> {fmt(state.free_tokens)}</div>
              <div>
                <span className="k">Tokenizer</span>{' '}
                <span className={state.tokenizer_approximate ? 'approx' : ''}>{state.tokenizer}</span>
                {state.tokenizer_approximate && <span className="approx-tag">approx</span>}
              </div>
              {state.tools?.length > 0 && (
                <div><span className="k">Tools</span> {state.tools.join(', ')}</div>
              )}
              {baseline ? (
                <div className="baseline-banner" role="status">
                  <span className="baseline-banner-label">
                    📌 Baseline: {baseline.model} — {fmt(baseline.used_tokens)} tok
                  </span>
                  <button type="button" className="ghost baseline-clear-btn" onClick={clearBaseline} title="Remove the pinned baseline">
                    Clear
                  </button>
                </div>
              ) : (
                <button type="button" className="ghost export-btn" onClick={pinBaseline}
                  title="Pin this state as a baseline — reload a different state to compare ±token counts per message">
                  📌 Pin as baseline
                </button>
              )}
              <button type="button" className="ghost export-btn" onClick={exportMarkdown}
                title="Download this context window as a markdown transcript">
                ⬇ Export Markdown
              </button>
              <a className="ghost export-btn" href={api.withSession('/api/export_csv')} download
                title="Download message stats as CSV">
                ⬇ Export CSV
              </a>
              <ExportImage state={state} roleTheme={roleTheme} />
              <button type="button" className="ghost export-btn" onClick={() => shareGist('summary')} disabled={gistBusy}
                title="Create a secret GitHub Gist with a sanitised summary (no message bodies) and copy its URL to the clipboard">
                {gistBusy ? '… Sharing' : '🔗 Share via Gist'}
              </button>
              {gistStatus && (
                <span className={`gist-status ${gistStatus.ok ? 'ok' : 'err'}`} role="status">
                  {gistStatus.msg}
                  {gistStatus.url && (
                    <>{' '}<a href={gistStatus.url} target="_blank" rel="noopener noreferrer">{gistStatus.url}</a></>
                  )}
                </span>
              )}
              <button type="button" className="ghost export-btn" onClick={exportNotion} disabled={notionBusy}
                title="Create a Notion page with a summary table (role · tokens · preview) and the context-bar screenshot">
                {notionBusy ? '… Exporting' : '📝 Export to Notion'}
              </button>
              {notionStatus && (
                <span className={`gist-status ${notionStatus.ok ? 'ok' : 'err'}`} role="status">
                  {notionStatus.msg}
                  {notionStatus.url && (
                    <>{' '}<a href={notionStatus.url} target="_blank" rel="noopener noreferrer">Open page</a></>
                  )}
                </span>
              )}
              <button type="button" className="ghost export-btn" onClick={shareSlack} disabled={slackBusy}
                title={slackWebhook
                  ? 'Post model · fill% · top-3 heaviest messages as a Block Kit card to your Slack webhook'
                  : 'Set a Slack incoming-webhook URL, then post the context-health card to your channel'}>
                {slackBusy ? '… Posting' : '💬 Share to Slack'}
              </button>
              <button type="button" className="ghost export-btn slack-config-btn" onClick={() => setSlackEditing((v) => !v)}
                title="Configure the Slack incoming-webhook URL (stored in this browser)"
                aria-label="Configure Slack webhook" aria-expanded={slackEditing}>
                ⚙
              </button>
              {slackStatus && (
                <span className={`gist-status ${slackStatus.ok ? 'ok' : 'err'}`} role="status">{slackStatus.msg}</span>
              )}
              {slackEditing && (
                <span className="slack-config" role="group" aria-label="Slack webhook settings">
                  <input
                    type="url"
                    className="slack-webhook-input"
                    placeholder="https://hooks.slack.com/services/…"
                    defaultValue={slackWebhook}
                    autoFocus
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        saveSlackWebhook(e.currentTarget.value)
                        setSlackEditing(false)
                      }
                    }}
                    ref={(el) => { slackInputRef.current = el }}
                  />
                  <button type="button" className="ghost export-btn"
                    onClick={() => { saveSlackWebhook(slackInputRef.current?.value); setSlackEditing(false) }}>
                    Save
                  </button>
                  {slackWebhook && (
                    <button type="button" className="ghost export-btn"
                      onClick={() => { saveSlackWebhook(''); if (slackInputRef.current) slackInputRef.current.value = '' }}
                      title="Forget the saved webhook URL">
                      Clear
                    </button>
                  )}
                </span>
              )}
              {estimatedCost !== null && showCost && (
                <span className="cost-chip" title={`$${pricePerKTok(state.model)}/1k input tokens`}>
                  ~${estimatedCost < 0.001 ? estimatedCost.toFixed(5) : estimatedCost.toFixed(4)} est. cost
                </span>
              )}
              <button type="button" className="ghost export-btn" onClick={() => setShowTopMessages((v) => !v)}
                title="Show/hide the 5 most expensive messages">
                {showTopMessages ? '🏆 Hide top messages' : '🏆 Top messages'}
              </button>
              <RoleThemePicker theme={roleTheme} onChange={applyTheme} />
              <RedactorPanel
                patterns={redactPatterns}
                onUpdate={updateRedactPatterns}
                active={redactActive}
                onToggle={setRedactActive}
              />
            </section>

            {showTopMessages && top5Messages.length > 0 && (
              <section className="top-messages">
                <h3 className="top-messages-title">🏆 Top 5 most expensive messages</h3>
                {top5Messages.map((m) => (
                  <div
                    key={m.index}
                    className="top-msg-row"
                    role="button"
                    tabIndex={0}
                    aria-label={`Message ${m.index}, ${m.role}${m.tool_name ? `, ${m.tool_name}` : ''}, ${m.tokens.toLocaleString()} tokens`}
                    onClick={() => select(m)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(m) } }}
                    style={{ cursor: 'pointer' }}
                  >
                    <span className="top-msg-num" aria-hidden="true">#{m.index}</span>
                    <span className="top-msg-role" aria-hidden="true">{m.role}{m.tool_name ? ` · ${m.tool_name}` : ''}</span>
                    <span className="top-msg-tokens" aria-hidden="true">{m.tokens.toLocaleString()} tok</span>
                    <span className="top-msg-preview" aria-hidden="true">{m.preview?.slice(0, 80)}</span>
                  </div>
                ))}
              </section>
            )}

            {alarmFired && (
              <div className={`alarm-banner${state.pct_used >= alarmPct ? ' alarm-active' : ''}`} role="alert" aria-live="assertive">
                ⚠️ Context budget alarm: {state.pct_used}% used (threshold {alarmPct}%)
                <button className="ghost alarm-dismiss" onClick={() => setAlarmFired(false)}>Dismiss</button>
              </div>
            )}

            <div className="alarm-control">
              <label className="alarm-label">
                🔔 Alarm at
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={alarmPct}
                  onChange={(e) => {
                    alarmFiredRef.current = false
                    setAlarmFired(false)
                    setAlarmPct(Number(e.target.value))
                  }}
                  className="alarm-input"
                />
                % context fill
              </label>
            </div>

            {state?.messages?.length > 1 && !replayActive && (
              <button type="button" className="ghost replay-launch-btn" onClick={enterReplay}
                title="Step through the conversation message by message">
                ⏪ Replay conversation
              </button>
            )}

            {replayActive && (
              <ReplayControls
                step={replayStep}
                total={state.messages.length}
                playing={replayPlaying}
                speed={replaySpeed}
                onStep={setReplayStep}
                onTogglePlay={setReplayPlaying}
                onSpeed={setReplaySpeed}
                onExit={exitReplay}
                addedTokens={replayState?.messages?.[replayStep]?.tokens ?? null}
                usedTokens={replayState?.used_tokens ?? null}
                windowTokens={window_}
                role={replayState?.messages?.[replayStep]?.role ?? null}
              />
            )}

            <TokenVelocity
              messages={displayState.messages}
              windowTokens={window_}
              replayStep={replayActive ? replayStep : null}
              allMessages={replayActive ? state.messages : null}
            />

            <TimestampTimeline messages={displayState.messages} selected={selected} onSelect={select} roleTheme={roleTheme} />

            <TimelineScrubber messages={displayMessages} selected={selected} onSelect={select} roleTheme={roleTheme} />

            {/* Only renders when the export carries more than one snapshot. */}
            <SnapshotScrubber state={state} roleTheme={roleTheme} />

            <ContextBar
              state={displayState}
              selected={selected}
              onSelect={select}
              roleTheme={roleTheme}
              annotations={annotations}
              onAnnotate={(idx) => { setEditingAnnotation(idx); setAnnotationDraft(annotations[idx] || '') }}
            />

            <AnnotationPanel
              messages={state.messages}
              annotations={annotations}
              onSelect={select}
              onAnnotate={(idx) => { setEditingAnnotation(idx); setAnnotationDraft(annotations[idx] || '') }}
            />

            <TokenDensityHeatmap messages={displayMessages} selected={selected} onSelect={select} />

            <CompactionPreview preview={preview} />

            <RangeCompare
              state={state}
              onSelectMsg={(idx) => { const m = state.messages.find((x) => x.index === idx); if (m) select(m) }}
            />

            <TrimToFit state={state} />

            <RetryPlanner
              state={state}
              pricePerKTok={pricePerKTok}
              onSelectMsg={(idx) => { const m = state.messages.find((x) => x.index === idx); if (m) select(m) }}
            />

            <ToolCallGraph
              messages={displayState.messages}
              onSelectMsg={(idx) => { const m = state.messages.find((x) => x.index === idx); if (m) select(m) }}
            />

            <CompactionPanel
              state={state}
              keepLastN={keepLastN}
              thresholdPct={thresholdPct}
              compaction={compaction}
              onKeepLastN={setKeepLastN}
              onThresholdPct={setThresholdPct}
              onSimulate={runCompaction}
            />

            <BookmarkPanel
              messages={displayMessages}
              bookmarks={bookmarks}
              onSelect={select}
              onToggle={toggleBookmark}
              onClear={clearBookmarks}
            />

            <MessageTimeline
              messages={displayMessages}
              selected={selected}
              onSelect={select}
              annotations={annotations}
              onAnnotate={(idx) => { setEditingAnnotation(idx); setAnnotationDraft(annotations[idx] || '') }}
              roleTheme={roleTheme}
              replayStep={replayActive ? replayStep : null}
              bookmarks={bookmarks}
              onBookmark={toggleBookmark}
              baseline={baseline?.messages ?? null}
            />

            {editingAnnotation !== null && (
              <div
                className="annotation-modal-overlay"
                role="presentation"
                onClick={() => setEditingAnnotation(null)}
                onKeyDown={(e) => { if (e.key === 'Escape') setEditingAnnotation(null) }}
              >
                <div
                  className="annotation-modal"
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="annotation-modal-title"
                  onClick={(e) => e.stopPropagation()}
                >
                  <h4 id="annotation-modal-title">📝 Note for message #{editingAnnotation}</h4>
                  {annotationsSidecarPath ? (
                    <div className="annotation-sidecar-badge" title={annotationsSidecarPath}>
                      💾 Saved to file — shared with other reviewers
                      <span className="annotation-sidecar-path">{annotationsSidecarPath}</span>
                    </div>
                  ) : (
                    <div className="annotation-local-badge">
                      🗃 Saved in browser only (load a file by path to persist to disk)
                    </div>
                  )}
                  <textarea
                    className="annotation-textarea"
                    value={annotationDraft}
                    onChange={(e) => setAnnotationDraft(e.target.value)}
                    placeholder="Add a note about this message…"
                    rows={4}
                    autoFocus
                  />
                  <div className="annotation-actions">
                    <button
                      className="primary"
                      disabled={annotationSaving}
                      onClick={async () => {
                        await saveAnnotation(editingAnnotation, annotationDraft, annotationsPath)
                        setEditingAnnotation(null)
                      }}
                    >
                      {annotationSaving ? 'Saving…' : 'Save'}
                    </button>
                    <button className="ghost" onClick={() => setEditingAnnotation(null)}>Cancel</button>
                    {annotations[editingAnnotation] && (
                      <button
                        className="ghost danger"
                        disabled={annotationSaving}
                        onClick={async () => {
                          await saveAnnotation(editingAnnotation, '', annotationsPath)
                          setEditingAnnotation(null)
                        }}
                      >
                        Delete note
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {selected && (
              <MessageDetail
                selected={{ ...selected, preview: redact(selected.preview) }}
                detail={detail ? { ...detail, text: redact(detail.text) } : detail}
                showTokens={showTokens}
                onToggleTokens={setShowTokens}
                rawText={detail?.text}
                onRetokenized={applyRetokenize}
              />
            )}
          </>
        )}
      </section>
    </ApiProvider>
  )
}
