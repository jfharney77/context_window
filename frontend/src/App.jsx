import { useState, useRef, useEffect } from 'react'
import Workspace from './Workspace.jsx'
import LiveMonitor from './components/LiveMonitor'
import DiffView from './components/DiffView'
import BranchCompare from './components/BranchCompare'
import ModelCompare from './components/ModelCompare'
import AccessibilityAuditPanel from './components/AccessibilityAuditPanel'
import SettingsPanel from './components/SettingsPanel'

// Appearance theme (dark/night/light). On first visit we honour the OS
// prefers-color-scheme; once the user picks a theme it's persisted and the OS
// preference is no longer consulted.
const APPEARANCE_KEY = 'cv_appearance'
const APPEARANCE_CYCLE = ['dark', 'night', 'light']

function loadAppearance() {
  try {
    const v = localStorage.getItem(APPEARANCE_KEY)
    if (v === 'light' || v === 'dark' || v === 'night') return v
    if (typeof window !== 'undefined' && window.matchMedia) {
      return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
    }
    return 'dark'
  } catch {
    return 'dark'
  }
}

const APPEARANCE_ICON = { dark: '🌑', night: '🌙', light: '☀' }
const APPEARANCE_NAME = { dark: 'Dark', night: 'Night', light: 'Light' }
const APPEARANCE_TITLE = {
  dark: 'Dark mode — GitHub-dark palette',
  night: 'Night mode — extra-dim, warm-tinted for late-night viewing',
  light: 'Light mode — GitHub-light for daytime use',
}

// App shell: appearance, top-level tabs, and the cross-cutting comparison tools.
// The Analyzer tab hosts a Workspace of independent Viewer panels — one backend
// session per panel — so multiple agents' context windows can be open at once.
export default function App() {
  const [tab, setTab] = useState('analyzer') // 'analyzer' | 'live' | 'diff' | 'branches' | 'models'
  const [appearance, setAppearance] = useState(loadAppearance)
  const workspaceRef = useRef(null)

  useEffect(() => {
    document.documentElement.dataset.theme = appearance
    try { localStorage.setItem(APPEARANCE_KEY, appearance) } catch {}
  }, [appearance])

  useEffect(() => {
    const stored = (() => { try { return localStorage.getItem(APPEARANCE_KEY) } catch { return null } })()
    if (stored) return
    const mq = window.matchMedia?.('(prefers-color-scheme: light)')
    if (!mq) return
    const handler = (e) => setAppearance(e.matches ? 'light' : 'dark')
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [])

  // Freeze handoff from the Live Monitor: switch to the Analyzer and open a new
  // viewer panel pointed at the watched file so per-token drill-down works.
  function freezeFromLive(p) {
    setTab('analyzer')
    if (p) workspaceRef.current?.addPathViewer(p)
  }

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
        <button type="button" role="tab" aria-selected={tab === 'analyzer'} aria-controls="panel-analyzer" id="tab-analyzer"
          className={`tab ${tab === 'analyzer' ? 'active' : ''}`} onClick={() => setTab('analyzer')}>
          Analyzer
        </button>
        <button type="button" role="tab" aria-selected={tab === 'live'} aria-controls="panel-live" id="tab-live"
          className={`tab ${tab === 'live' ? 'active' : ''}`} onClick={() => setTab('live')}>
          Live Monitor
        </button>
        <button type="button" role="tab" aria-selected={tab === 'diff'} aria-controls="panel-diff" id="tab-diff"
          className={`tab ${tab === 'diff' ? 'active' : ''}`} onClick={() => setTab('diff')}>
          Diff
        </button>
        <button type="button" role="tab" aria-selected={tab === 'branches'} aria-controls="panel-branches" id="tab-branches"
          className={`tab ${tab === 'branches' ? 'active' : ''}`} onClick={() => setTab('branches')}>
          Branches
        </button>
        <button type="button" role="tab" aria-selected={tab === 'models'} aria-controls="panel-models" id="tab-models"
          className={`tab ${tab === 'models' ? 'active' : ''}`} onClick={() => setTab('models')}>
          Models
        </button>
      </nav>

      {tab === 'live' && <div id="panel-live" role="tabpanel" aria-labelledby="tab-live"><LiveMonitor onFreeze={freezeFromLive} /></div>}
      {tab === 'diff' && <div id="panel-diff" role="tabpanel" aria-labelledby="tab-diff"><DiffView /></div>}
      {tab === 'branches' && <div id="panel-branches" role="tabpanel" aria-labelledby="tab-branches"><BranchCompare /></div>}
      {tab === 'models' && <div id="panel-models" role="tabpanel" aria-labelledby="tab-models"><ModelCompare /></div>}

      {/* The Workspace stays mounted across tab switches so its panels keep their
          loaded state and session keep-alive; we just hide it on other tabs. */}
      <div id="panel-analyzer" role="tabpanel" aria-labelledby="tab-analyzer" hidden={tab !== 'analyzer'}>
        <Workspace ref={workspaceRef} />
      </div>

      <AccessibilityAuditPanel />
      <SettingsPanel />
    </div>
  )
}
