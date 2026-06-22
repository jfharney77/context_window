import { useState, useRef, useEffect, useMemo, useCallback } from 'react'
import { fmt } from './shared'
import { withSession } from './session.js'
import ContextBar from './components/ContextBar'
import MessageTimeline from './components/MessageTimeline'
import MessageDetail from './components/MessageDetail'
import CompactionPanel from './components/CompactionPanel'
import CompactionPreview from './components/CompactionPreview'
import LiveMonitor from './components/LiveMonitor'
import DiffView from './components/DiffView'
import BranchCompare from './components/BranchCompare'
import ModelCompare from './components/ModelCompare'
import TrimToFit from './components/TrimToFit'
import TokenVelocity from './components/TokenVelocity'
import TimestampTimeline from './components/TimestampTimeline'
import TimelineScrubber from './components/TimelineScrubber'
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
import AccessibilityAuditPanel from './components/AccessibilityAuditPanel'
import SettingsPanel from './components/SettingsPanel'

const RECENTS_KEY = 'cv_recent_paths'
const RECENTS_MAX = 8
const ANNOTATIONS_KEY = 'cv_annotations'
const THEME_KEY = 'cv_role_theme'
const BOOKMARKS_KEY = 'cv_bookmarks'
const SLACK_WEBHOOK_KEY = 'cv_slack_webhook'

// Color the "Used (X%)" readout by how full the context window is: comfortable
// (green) under 75%, getting tight (amber) at 75–90%, and near-overflow (red)
// at 90%+. Reuses the shared sev-{green,amber,red} palette.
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

// Appearance theme (dark/night/light). On first visit we honour the OS
// prefers-color-scheme: 'light' OS → 'light', dark OS → 'dark'. Once the user
// picks a theme it's persisted and the OS preference is no longer consulted.
const APPEARANCE_KEY = 'cv_appearance'
const APPEARANCE_CYCLE = ['dark', 'night', 'light']

function loadAppearance() {
  try {
    const v = localStorage.getItem(APPEARANCE_KEY)
    if (v === 'light' || v === 'dark' || v === 'night') return v
    // First visit: mirror the OS preference.
    if (typeof window !== 'undefined' && window.matchMedia) {
      return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
    }
    return 'dark'
  } catch {
    return 'dark'
  }
}

const APPEARANCE_ICON  = { dark: '🌑', night: '🌙', light: '☀' }
const APPEARANCE_NAME  = { dark: 'Dark', night: 'Night', light: 'Light' }
const APPEARANCE_TITLE = {
  dark:  'Dark mode — GitHub-dark palette',
  night: 'Night mode — extra-dim, warm-tinted for late-night viewing',
  light: 'Light mode — GitHub-light for daytime use',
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

function loadBookmarks() {
  try {
    const raw = localStorage.getItem(BOOKMARKS_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(arr) ? arr : [])
  } catch {
    return new Set()
  }
}

function saveBookmarks(set) {
  try { localStorage.setItem(BOOKMARKS_KEY, JSON.stringify([...set])) } catch {}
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

export default function App() {
  const [path, setPath] = useState('')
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
  const [tab, setTab] = useState('analyzer') // 'analyzer' | 'live' | 'diff' | 'branches' | 'models'
  const [siblingRuns, setSiblingRuns] = useState(null) // null = not loaded yet
  const [siblingLoading, setSiblingLoading] = useState(false)
  // Baseline pinning: capture any loaded state as a reference, then all
  // per-message token counts in the timeline show ±diff vs that snapshot.
  const [baseline, setBaseline] = useState(null) // {model, used_tokens, messages: {[idx]: tokens}}
  // Token budget alarm
  const [alarmPct, setAlarmPct] = useState(80)
  const [alarmFired, setAlarmFired] = useState(false)
  const alarmFiredRef = useRef(false)
  // Message cost estimator
  const [showCost, setShowCost] = useState(true)
  // Top-5 most expensive messages sidebar
  const [showTopMessages, setShowTopMessages] = useState(false)
  // "Share via Gist" status: null | {msg, url, ok} for a transient confirmation.
  const [gistStatus, setGistStatus] = useState(null)
  const [gistBusy, setGistBusy] = useState(false)
  // "Export to Notion" status: null | {ok, msg, url?} for a transient confirmation.
  const [notionStatus, setNotionStatus] = useState(null)
  const [notionBusy, setNotionBusy] = useState(false)
  // "Share to Slack" — webhook URL lives in localStorage (per the team), the
  // status is a transient confirmation, and `slackEditing` toggles the inline
  // webhook-URL field.
  const [slackWebhook, setSlackWebhook] = useState(() => {
    try { return localStorage.getItem(SLACK_WEBHOOK_KEY) || '' } catch { return '' }
  })
  const [slackEditing, setSlackEditing] = useState(false)
  const [slackStatus, setSlackStatus] = useState(null)
  const [slackBusy, setSlackBusy] = useState(false)
  // Bookmarks — pinned message indices for quick jump navigation.
  const [bookmarks, setBookmarks] = useState(loadBookmarks)
  // Annotation layer
  const [annotations, setAnnotations] = useState(loadAnnotations)
  const [editingAnnotation, setEditingAnnotation] = useState(null) // message index
  const [annotationDraft, setAnnotationDraft] = useState('')
  // When a file is loaded by path the annotations are persisted to a sidecar
  // file on the server (path = the state.json path, null = localStorage-only).
  const [annotationsPath, setAnnotationsPath] = useState(null)
  const [annotationsSidecarPath, setAnnotationsSidecarPath] = useState(null)
  const [annotationSaving, setAnnotationSaving] = useState(false)
  // Role colour theme
  const [roleTheme, setRoleTheme] = useState(loadTheme)
  // Appearance theme (dark/light) — applied to <html> so CSS variables flip.
  const [appearance, setAppearance] = useState(loadAppearance)
  // Regex redactor
  const { patterns: redactPatterns, updatePatterns: updateRedactPatterns, active: redactActive, setActive: setRedactActive, redact } = useRedactor()
  // Replay / time-travel
  const [replayActive, setReplayActive] = useState(false)
  const [replayStep, setReplayStep] = useState(0)
  const [replayPlaying, setReplayPlaying] = useState(false)
  const [replaySpeed, setReplaySpeed] = useState(1)
  const [replayState, setReplayState] = useState(null)
  // Drag-and-drop: highlight the drop zone while a file hovers over it.
  const [dragOver, setDragOver] = useState(false)
  const dragDepth = useRef(0) // balances enter/leave so child elements don't flicker
  const inputRef = useRef(null)
  const fileRef = useRef(null)
  const slackInputRef = useRef(null)

  // Reflect the chosen appearance on <html data-theme> and persist it. Setting
  // it on the document root lets the CSS-variable palettes flip everything.
  useEffect(() => {
    document.documentElement.dataset.theme = appearance
    try { localStorage.setItem(APPEARANCE_KEY, appearance) } catch {}
  }, [appearance])

  // On first render, mirror the OS prefers-color-scheme live if the user
  // hasn't stored an explicit choice yet. This handles the case where someone
  // opens the app at night (OS dark) vs. midday (OS light) without having ever
  // touched the toggle.
  useEffect(() => {
    const stored = (() => { try { return localStorage.getItem(APPEARANCE_KEY) } catch { return null } })()
    if (stored) return // user has made an explicit choice — leave it alone
    const mq = window.matchMedia?.('(prefers-color-scheme: light)')
    if (!mq) return
    const handler = (e) => setAppearance(e.matches ? 'light' : 'dark')
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Cmd/Ctrl+L focuses the load-path input for faster repeated analysis.
  useEffect(() => {
    function onKeyDown(e) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'l') {
        e.preventDefault()
        inputRef.current?.focus()
        inputRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Left/Right arrows step the drill-down selection through the context-bar
  // segments without clicking. Only active on the Analyzer tab with a loaded
  // state, and ignored while typing in a form field. B toggles bookmark on the
  // currently selected message.
  useEffect(() => {
    if (tab !== 'analyzer' || !state?.messages?.length) return
    function onArrow(e) {
      const tag = e.target?.tagName
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return
      if (e.key === 'b' || e.key === 'B') {
        if (e.metaKey || e.ctrlKey || e.altKey) return
        if (selected) { e.preventDefault(); toggleBookmark(selected.index) }
        return
      }
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const msgs = state.messages
      const cur = selected ? msgs.findIndex((m) => m.index === selected.index) : -1
      let next
      if (cur === -1) {
        // No selection yet: Right starts at the first block, Left at the last.
        next = e.key === 'ArrowRight' ? 0 : msgs.length - 1
      } else {
        next = e.key === 'ArrowRight' ? cur + 1 : cur - 1
        if (next < 0 || next >= msgs.length) return // stop at the ends
      }
      e.preventDefault()
      select(msgs[next])
    }
    window.addEventListener('keydown', onArrow)
    return () => window.removeEventListener('keydown', onArrow)
  }, [tab, state, selected, bookmarks])

  // Keep the compaction preview in sync with the loaded state and the
  // keep-last-N / threshold controls. Only runs once a load has fully committed
  // (guarded on !loading so streaming partial frames don't query stale backend
  // state), debounced so dragging the sliders doesn't spam the endpoint.
  useEffect(() => {
    if (!state || loading) {
      setPreview(null)
      return
    }
    const ctrl = new AbortController()
    const t = setTimeout(async () => {
      try {
        const res = await fetch('/api/compaction_preview', {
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
  }, [state, loading, keepLastN, thresholdPct])

  function rememberRecent(p) {
    setRecents((prev) => {
      const next = [p, ...prev.filter((x) => x !== p)].slice(0, RECENTS_MAX)
      try {
        localStorage.setItem(RECENTS_KEY, JSON.stringify(next))
      } catch {
        // ignore storage failures (private mode, quota, etc.)
      }
      return next
    })
  }

  // Reset the inspection view before a (re)load; shared by both entry points.
  function beginLoad() {
    setLoading(true)
    setError(null)
    setSelected(null)
    setDetail(null)
    setShowTokens(false)
    setLoadProgress(null)
    setBookmarks(new Set())
    saveBookmarks(new Set())
  }

  function applyLoaded(data) {
    setState(data)
    setCompaction(null)
    setReplayActive(false)
    setReplayStep(0)
    setReplayPlaying(false)
    setReplayState(null)
  }

  async function fetchServerAnnotations(p) {
    try {
      const res = await fetch(`/api/annotations?path=${encodeURIComponent(p)}`)
      if (!res.ok) return
      const data = await res.json()
      // Convert string keys from JSON to integers (JS coerces them anyway,
      // but being explicit avoids any subtle lookup mismatches).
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

  // Size pre-check: warn before parsing a large transcript so a multi-megabyte
  // file can't silently freeze the page. `info` is the /api/precheck shape (or
  // the locally-computed equivalent for uploads). Returns true to proceed, false
  // if the user cancels (or, when `hardBlock`, the file is over the hard limit).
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

  // Compute the size pre-check locally for an uploaded File (whose byte size we
  // already know) using the server's published threshold + parse calibration, so
  // we can warn without first reading the whole file into memory. Returns null
  // (no warning) on a small file or if the settings fetch fails.
  async function precheckUpload(file) {
    try {
      const res = await fetch(withSession('/api/settings/size_precheck'))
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
      const res = await fetch('/api/load', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      applyLoaded(data)
      rememberRecent(p)
      fetchServerAnnotations(p)
    } catch (e) {
      setError(e.message)
      setState(null)
    } finally {
      setLoading(false)
    }
  }

  // Progressive load: stream the server-side parse+tokenize over SSE so a large
  // state.json fills the context bar as it's processed instead of blocking on a
  // single big response. Falls back to the blocking `load` if SSE never yields a
  // usable frame (proxy/transport issue). The matching `/api/load_stream`
  // endpoint commits the same singleton state `/api/load` does, so per-token
  // drill-down works once the stream completes.
  async function loadStream(p) {
    // Stat the file first so we can warn on a large transcript before kicking off
    // the parse. The pre-check is advisory — if it fails, we just proceed.
    try {
      const res = await fetch(withSession(`/api/precheck?path=${encodeURIComponent(p)}`))
      if (res.ok && !confirmLargeLoad(await res.json())) return
    } catch { /* precheck unavailable — proceed to load */ }
    beginLoad()
    let partial = null
    let done = false // set on complete/error so onerror knows not to re-load
    const es = new EventSource(withSession(`/api/load_stream?path=${encodeURIComponent(p)}`))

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
      // Stream broke before completing — fall back to the blocking loader so the
      // user still gets a result.
      load(p)
    }
  }

  // File-upload alternative to typing an absolute path: read the file in the
  // browser and POST its text to /api/load_content (no server-visible path).
  async function loadFile(file) {
    if (!file) return
    if (!confirmLargeLoad(await precheckUpload(file), { hardBlock: true })) return
    beginLoad()
    try {
      const text = await file.text()
      const res = await fetch('/api/load_content', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, filename: file.name }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      applyLoaded(data)
      setPath(file.name)
      setAnnotationsPath(null)
      setAnnotationsSidecarPath(null)
      // For uploads, start fresh from localStorage so previous path's notes don't bleed in.
      setAnnotations(loadAnnotations())
    } catch (e) {
      setError(e.message)
      setState(null)
    } finally {
      setLoading(false)
    }
  }

  // Drag-and-drop: accept a state.json dropped anywhere on the zone. We track a
  // depth counter because dragenter/dragleave also fire when the cursor crosses
  // child elements, which would otherwise make the highlight flicker.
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

  // Freeze handoff from the Live Monitor: switch to the Analyzer and load the
  // watched file server-side so per-token drill-down works on the pinned frame.
  function freezeFromLive(p) {
    setTab('analyzer')
    if (p) {
      setPath(p)
      loadStream(p)
    }
  }

  async function loadSiblingRuns() {
    setSiblingLoading(true)
    try {
      const res = await fetch('/api/sibling_runs')
      const data = await res.json()
      setSiblingRuns(data.files ?? [])
    } catch {
      setSiblingRuns([])
    } finally {
      setSiblingLoading(false)
    }
  }

  // One-click export: ask the backend to render the loaded context window as a
  // markdown transcript, then trigger a browser download of the returned text.
  async function exportMarkdown() {
    try {
      const res = await fetch('/api/export_markdown', {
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

  // One-click share: POST the loaded state to the backend, which creates a
  // GitHub Gist (server-side token) and returns its URL. We copy the URL to the
  // clipboard so it's ready to paste. `mode` is 'summary' (sanitised, no message
  // bodies) or 'full' (raw state.json).
  async function shareGist(mode = 'summary') {
    setGistBusy(true)
    setGistStatus(null)
    try {
      const res = await fetch('/api/export_gist', {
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

  // One-click "Export to Notion": rasterise the context bar to a PNG in the
  // browser, then POST it (plus the loaded state) to the backend, which creates
  // a Notion page with a summary table and the embedded screenshot. The Notion
  // token + parent page live server-side. Returns the new page URL.
  async function exportNotion() {
    setNotionBusy(true)
    setNotionStatus(null)
    try {
      let image_png_base64 = null
      try {
        image_png_base64 = await buildPngDataUrl(state, roleTheme, { dark: true, scale: 2 })
      } catch { /* screenshot is best-effort; the page still gets the table */ }
      const res = await fetch('/api/export_notion', {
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
      } catch { /* clipboard blocked — still show the URL below */ }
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

  // One-click "Share to Slack": POST the model / fill-% / top-3 heaviest
  // messages as a Block Kit card to the team's incoming webhook. The webhook
  // URL lives in localStorage; the backend proxies the POST (Slack's webhook
  // host blocks browser CORS) and never stores the URL.
  async function shareSlack() {
    const url = (slackWebhook || '').trim()
    if (!url) { setSlackEditing(true); return }
    setSlackBusy(true)
    setSlackStatus(null)
    try {
      const res = await fetch('/api/export_slack', {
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
      const res = await fetch('/api/compact', {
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
      const res = await fetch(`/api/message/${msg.index}`)
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || res.statusText)
      setDetail(data)
    } catch (e) {
      setError(e.message)
    }
  }

  // Apply a /api/retokenize result to local state without a full reload.
  // The backend re-encoded only the edited span server-side; here we mirror its
  // bookkeeping on our copy: update the edited message, re-derive the running
  // `start` offsets every downstream message depends on, and refresh the window
  // totals from the authoritative numbers the endpoint returned.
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
      // Browser notification (requires permission).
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

  // Derived: top-5 most expensive messages.
  const top5Messages = useMemo(() => {
    if (!state?.messages) return []
    return [...state.messages].sort((a, b) => b.tokens - a.tokens).slice(0, 5)
  }, [state?.messages])

  // Derived: estimated cost for currently loaded model.
  const estimatedCost = useMemo(() => {
    if (!state) return null
    const rate = pricePerKTok(state.model)
    if (rate === null) return null
    return (state.used_tokens / 1000) * rate
  }, [state?.used_tokens, state?.model])

  // Annotation helpers.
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
    fetch(`/api/replay/${replayStep}`, { signal: ctrl.signal })
      .then((r) => r.json())
      .then((data) => { if (data.messages) setReplayState(data) })
      .catch(() => {})
    return () => ctrl.abort()
  }, [replayActive, replayStep])

  const saveAnnotation = useCallback(async (idx, text, currentPath) => {
    if (currentPath) {
      setAnnotationSaving(true)
      try {
        const res = await fetch('/api/annotations', {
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
    // localStorage fallback (uploads or backend error).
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
  }, [])

  function toggleBookmark(idx) {
    setBookmarks((prev) => {
      const next = new Set(prev)
      if (next.has(idx)) {
        next.delete(idx)
      } else {
        next.add(idx)
      }
      saveBookmarks(next)
      return next
    })
  }

  function clearBookmarks() {
    setBookmarks(new Set())
    saveBookmarks(new Set())
  }

  function pinBaseline() {
    if (!state) return
    const tokenMap = {}
    for (const m of state.messages) tokenMap[m.index] = m.tokens
    setBaseline({ model: state.model, used_tokens: state.used_tokens, messages: tokenMap })
  }

  function clearBaseline() { setBaseline(null) }

  const displayState = replayActive && replayState ? replayState : state

  const displayMessages = useMemo(() => {
    const msgs = displayState?.messages ?? []
    if (!redactActive) return msgs
    return msgs.map((m) => ({ ...m, preview: redact(m.preview) }))
  }, [displayState, redactActive, redact])
  const window_ = displayState?.context_window_tokens ?? 0

  return (
    <div className="app">
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
        <div>
          <h1>Context Visualizer</h1>
          <p className="sub">Agent Context (LangGraph + Ollama) — load a state.json exported by cv_export.py</p>
        </div>
        <div className="theme-switcher" role="group" aria-label="Color theme">
          {APPEARANCE_CYCLE.map((t) => (
            <button
              key={t}
              type="button"
              className={`theme-switcher-btn${appearance === t ? ' active' : ''}`}
              onClick={() => setAppearance(t)}
              title={APPEARANCE_TITLE[t]}
              aria-pressed={appearance === t}
            >
              {APPEARANCE_ICON[t]} {APPEARANCE_NAME[t]}
            </button>
          ))}
        </div>
      </header>

      <nav className="tabs" role="tablist" aria-label="Main sections">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'analyzer'}
          aria-controls="panel-analyzer"
          id="tab-analyzer"
          className={`tab ${tab === 'analyzer' ? 'active' : ''}`}
          onClick={() => setTab('analyzer')}
        >
          Analyzer
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'live'}
          aria-controls="panel-live"
          id="tab-live"
          className={`tab ${tab === 'live' ? 'active' : ''}`}
          onClick={() => setTab('live')}
        >
          Live Monitor
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'diff'}
          aria-controls="panel-diff"
          id="tab-diff"
          className={`tab ${tab === 'diff' ? 'active' : ''}`}
          onClick={() => setTab('diff')}
        >
          Diff
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'branches'}
          aria-controls="panel-branches"
          id="tab-branches"
          className={`tab ${tab === 'branches' ? 'active' : ''}`}
          onClick={() => setTab('branches')}
        >
          Branches
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'models'}
          aria-controls="panel-models"
          id="tab-models"
          className={`tab ${tab === 'models' ? 'active' : ''}`}
          onClick={() => setTab('models')}
        >
          Models
        </button>
      </nav>

      {tab === 'live' && <div id="panel-live" role="tabpanel" aria-labelledby="tab-live"><LiveMonitor onFreeze={freezeFromLive} /></div>}

      {tab === 'diff' && <div id="panel-diff" role="tabpanel" aria-labelledby="tab-diff"><DiffView /></div>}

      {tab === 'branches' && <div id="panel-branches" role="tabpanel" aria-labelledby="tab-branches"><BranchCompare /></div>}

      {tab === 'models' && <div id="panel-models" role="tabpanel" aria-labelledby="tab-models"><ModelCompare /></div>}

      {tab === 'analyzer' && (
        <div id="panel-analyzer" role="tabpanel" aria-labelledby="tab-analyzer">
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
                  if (p) {
                    setPath(p)
                    loadStream(p)
                  }
                }}
                title="Recently loaded files"
              >
                <option value="">Recent…</option>
                {recents.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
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
            <input
              ref={fileRef}
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0]
                loadFile(file)
                e.target.value = '' // allow re-selecting the same file
              }}
            />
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
          <p className="loader-hint">
            Tip: press <kbd>{navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'}</kbd>+<kbd>L</kbd>{' '}
            to jump to the path field, or <strong>Upload file…</strong> to pick a state.json from disk.
          </p>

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

          {error && <div className="error" role="alert">{error}</div>}

          {state && (
            <>
              <section className="meta">
                <div>
                  <span className="k">Model</span> {state.model}
                </div>
                <div>
                  <span className="k">Window</span> {fmt(window_)} tokens
                </div>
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
                <div>
                  <span className="k">Free</span> {fmt(state.free_tokens)}
                </div>
                <div>
                  <span className="k">Tokenizer</span>{' '}
                  <span className={state.tokenizer_approximate ? 'approx' : ''}>
                    {state.tokenizer}
                  </span>
                  {state.tokenizer_approximate && <span className="approx-tag">approx</span>}
                </div>
                {state.tools?.length > 0 && (
                  <div>
                    <span className="k">Tools</span> {state.tools.join(', ')}
                  </div>
                )}
                {baseline ? (
                  <div className="baseline-banner" role="status">
                    <span className="baseline-banner-label">
                      📌 Baseline: {baseline.model} — {fmt(baseline.used_tokens)} tok
                    </span>
                    <button
                      type="button"
                      className="ghost baseline-clear-btn"
                      onClick={clearBaseline}
                      title="Remove the pinned baseline"
                    >
                      Clear
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="ghost export-btn"
                    onClick={pinBaseline}
                    title="Pin this state as a baseline — reload a different state to compare ±token counts per message"
                  >
                    📌 Pin as baseline
                  </button>
                )}
                <button
                  type="button"
                  className="ghost export-btn"
                  onClick={exportMarkdown}
                  title="Download this context window as a markdown transcript"
                >
                  ⬇ Export Markdown
                </button>
                <a
                  className="ghost export-btn"
                  href={withSession('/api/export_csv')}
                  download
                  title="Download message stats as CSV"
                >
                  ⬇ Export CSV
                </a>
                <ExportImage state={state} roleTheme={roleTheme} />
                <button
                  type="button"
                  className="ghost export-btn"
                  onClick={() => shareGist('summary')}
                  disabled={gistBusy}
                  title="Create a secret GitHub Gist with a sanitised summary (no message bodies) and copy its URL to the clipboard"
                >
                  {gistBusy ? '… Sharing' : '🔗 Share via Gist'}
                </button>
                {gistStatus && (
                  <span
                    className={`gist-status ${gistStatus.ok ? 'ok' : 'err'}`}
                    role="status"
                  >
                    {gistStatus.msg}
                    {gistStatus.url && (
                      <>
                        {' '}
                        <a href={gistStatus.url} target="_blank" rel="noopener noreferrer">
                          {gistStatus.url}
                        </a>
                      </>
                    )}
                  </span>
                )}
                <button
                  type="button"
                  className="ghost export-btn"
                  onClick={exportNotion}
                  disabled={notionBusy}
                  title="Create a Notion page with a summary table (role · tokens · preview) and the context-bar screenshot"
                >
                  {notionBusy ? '… Exporting' : '📝 Export to Notion'}
                </button>
                {notionStatus && (
                  <span
                    className={`gist-status ${notionStatus.ok ? 'ok' : 'err'}`}
                    role="status"
                  >
                    {notionStatus.msg}
                    {notionStatus.url && (
                      <>
                        {' '}
                        <a href={notionStatus.url} target="_blank" rel="noopener noreferrer">
                          Open page
                        </a>
                      </>
                    )}
                  </span>
                )}
                <button
                  type="button"
                  className="ghost export-btn"
                  onClick={shareSlack}
                  disabled={slackBusy}
                  title={slackWebhook
                    ? 'Post model · fill% · top-3 heaviest messages as a Block Kit card to your Slack webhook'
                    : 'Set a Slack incoming-webhook URL, then post the context-health card to your channel'}
                >
                  {slackBusy ? '… Posting' : '💬 Share to Slack'}
                </button>
                <button
                  type="button"
                  className="ghost export-btn slack-config-btn"
                  onClick={() => setSlackEditing((v) => !v)}
                  title="Configure the Slack incoming-webhook URL (stored in this browser)"
                  aria-label="Configure Slack webhook"
                  aria-expanded={slackEditing}
                >
                  ⚙
                </button>
                {slackStatus && (
                  <span
                    className={`gist-status ${slackStatus.ok ? 'ok' : 'err'}`}
                    role="status"
                  >
                    {slackStatus.msg}
                  </span>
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
                    <button
                      type="button"
                      className="ghost export-btn"
                      onClick={() => { saveSlackWebhook(slackInputRef.current?.value); setSlackEditing(false) }}
                    >
                      Save
                    </button>
                    {slackWebhook && (
                      <button
                        type="button"
                        className="ghost export-btn"
                        onClick={() => { saveSlackWebhook(''); if (slackInputRef.current) slackInputRef.current.value = '' }}
                        title="Forget the saved webhook URL"
                      >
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
                <button
                  type="button"
                  className="ghost export-btn"
                  onClick={() => setShowTopMessages((v) => !v)}
                  title="Show/hide the 5 most expensive messages"
                >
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
                <div
                  className={`alarm-banner${state.pct_used >= alarmPct ? ' alarm-active' : ''}`}
                  role="alert"
                  aria-live="assertive"
                >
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
                <button
                  type="button"
                  className="ghost replay-launch-btn"
                  onClick={enterReplay}
                  title="Step through the conversation message by message"
                >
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
                  addedTokens={
                    replayState?.messages?.[replayStep]?.tokens ?? null
                  }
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

              <TimestampTimeline
                messages={displayState.messages}
                selected={selected}
                onSelect={select}
                roleTheme={roleTheme}
              />

              <TimelineScrubber
                messages={displayMessages}
                selected={selected}
                onSelect={select}
                roleTheme={roleTheme}
              />

              <ContextBar
                state={displayState}
                selected={selected}
                onSelect={select}
                roleTheme={roleTheme}
                annotations={annotations}
                onAnnotate={(idx) => {
                  setEditingAnnotation(idx)
                  setAnnotationDraft(annotations[idx] || '')
                }}
              />

              <AnnotationPanel
                messages={state.messages}
                annotations={annotations}
                onSelect={select}
                onAnnotate={(idx) => {
                  setEditingAnnotation(idx)
                  setAnnotationDraft(annotations[idx] || '')
                }}
              />

              <TokenDensityHeatmap
                messages={displayMessages}
                selected={selected}
                onSelect={select}
              />

              <CompactionPreview preview={preview} />

              <RangeCompare
                state={state}
                onSelectMsg={(idx) => {
                  const m = state.messages.find((x) => x.index === idx)
                  if (m) select(m)
                }}
              />

              <TrimToFit state={state} />

              <RetryPlanner
                state={state}
                pricePerKTok={pricePerKTok}
                onSelectMsg={(idx) => {
                  const m = state.messages.find((x) => x.index === idx)
                  if (m) select(m)
                }}
              />

              <ToolCallGraph
                messages={displayState.messages}
                onSelectMsg={(idx) => {
                  const m = state.messages.find((x) => x.index === idx)
                  if (m) select(m)
                }}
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
                onAnnotate={(idx) => {
                  setEditingAnnotation(idx)
                  setAnnotationDraft(annotations[idx] || '')
                }}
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
        </div>
      )}

      <AccessibilityAuditPanel />
      <SettingsPanel />
    </div>
  )
}
