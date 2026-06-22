import { useState, useEffect } from 'react'

// WCAG 2.1 relative luminance for sRGB — IEC 61966-2-1 / WCAG 2.x formula
function relativeLuminance(rgb) {
  return rgb.reduce((sum, c, i) => {
    const s = c / 255
    const lin = s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
    return sum + lin * [0.2126, 0.7152, 0.0722][i]
  }, 0)
}

function hexToRgb(hex) {
  const h = hex.replace('#', '')
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}

function contrastRatio(a, b) {
  const La = relativeLuminance(hexToRgb(a))
  const Lb = relativeLuminance(hexToRgb(b))
  const [L1, L2] = La > Lb ? [La, Lb] : [Lb, La]
  return (L1 + 0.05) / (L2 + 0.05)
}

// WCAG 2.1: AA 4.5:1 normal / 3:1 large; AAA 7:1 normal / 4.5:1 large
// "large" = ≥18pt or ≥14pt bold
function wcagGrade(ratio, large = false) {
  const aa = large ? 3.0 : 4.5
  const aaa = large ? 4.5 : 7.0
  if (ratio >= aaa) return 'AAA'
  if (ratio >= aa) return 'AA'
  return 'FAIL'
}

// Every meaningful text-on-background pair in the three app themes.
// Colors are the literal hex values from styles.css CSS custom properties.
const COLOR_PAIRS = [
  // ── Dark (default) ─────────────────────────────────────────────────────────
  { theme: 'dark', label: 'Body text / page bg',         fg: '#e6edf3', bg: '#0d1117' },
  { theme: 'dark', label: 'Secondary text / page bg',    fg: '#c9d1d9', bg: '#0d1117' },
  { theme: 'dark', label: 'Muted text / page bg',        fg: '#8b949e', bg: '#0d1117' },
  { theme: 'dark', label: 'Muted text / surface',        fg: '#8b949e', bg: '#161b22' },
  { theme: 'dark', label: 'Faint text / page bg',        fg: '#848d97', bg: '#0d1117' },
  { theme: 'dark', label: 'Green severity / page bg',    fg: '#3fb950', bg: '#0d1117', large: true },
  { theme: 'dark', label: 'Red severity / page bg',      fg: '#f85149', bg: '#0d1117', large: true },
  { theme: 'dark', label: 'Amber severity / page bg',    fg: '#d29922', bg: '#0d1117', large: true },
  { theme: 'dark', label: 'Blue link / page bg',         fg: '#58a6ff', bg: '#0d1117' },
  { theme: 'dark', label: 'White text / green button',   fg: '#ffffff', bg: '#238636' },
  { theme: 'dark', label: 'Error text / error bg',       fg: '#ffa198', bg: '#3d1418' },
  { theme: 'dark', label: 'Approx badge / badge bg',     fg: '#ffd9a8', bg: '#2a1e0d' },
  // ── Night ──────────────────────────────────────────────────────────────────
  { theme: 'night', label: 'Body text / page bg',        fg: '#d4c4a4', bg: '#080a0c' },
  { theme: 'night', label: 'Secondary text / page bg',   fg: '#b8a882', bg: '#080a0c' },
  { theme: 'night', label: 'Muted text / page bg',       fg: '#7a6e56', bg: '#080a0c' },
  { theme: 'night', label: 'Muted text / surface',       fg: '#7a6e56', bg: '#0d1012' },
  { theme: 'night', label: 'Faint text / page bg',       fg: '#706555', bg: '#080a0c' },
  { theme: 'night', label: 'Green severity / page bg',   fg: '#3fb950', bg: '#080a0c', large: true },
  { theme: 'night', label: 'Red severity / page bg',     fg: '#f85149', bg: '#080a0c', large: true },
  { theme: 'night', label: 'Amber severity / page bg',   fg: '#d29922', bg: '#080a0c', large: true },
  { theme: 'night', label: 'Error text / error bg',      fg: '#e89490', bg: '#2a0e0c' },
  { theme: 'night', label: 'White text / green button',  fg: '#ffffff', bg: '#238636' },
  // ── Light ──────────────────────────────────────────────────────────────────
  { theme: 'light', label: 'Body text / page bg',        fg: '#1f2328', bg: '#ffffff' },
  { theme: 'light', label: 'Secondary text / page bg',   fg: '#32383f', bg: '#ffffff' },
  { theme: 'light', label: 'Muted text / page bg',       fg: '#636c76', bg: '#ffffff' },
  { theme: 'light', label: 'Muted text / surface',       fg: '#636c76', bg: '#f6f8fa' },
  { theme: 'light', label: 'Faint text / page bg',       fg: '#818b98', bg: '#ffffff' },
  { theme: 'light', label: 'Active tab / accent bg',     fg: '#0969da', bg: '#ddf4ff' },
  { theme: 'light', label: 'White text / green button',  fg: '#ffffff', bg: '#238636' },
  { theme: 'light', label: 'Error text / error bg',      fg: '#cf222e', bg: '#ffebe9' },
  { theme: 'light', label: 'Green savings / savings bg', fg: '#1a7f37', bg: '#dafbe1' },
  { theme: 'light', label: 'Amber badge / badge bg',     fg: '#7d4e00', bg: '#fff8c5' },
]

const KEYBOARD_CHECKS = [
  { pass: true,  text: 'Ctrl/Cmd+L focuses and selects the path input from anywhere on the Analyzer tab' },
  { pass: true,  text: '←/→ arrow keys step through context-bar segments (ignored in form fields)' },
  { pass: true,  text: 'B key toggles bookmark on the currently selected message' },
  { pass: true,  text: 'Space/Enter activate the drop-zone button' },
  { pass: true,  text: 'Escape closes the annotation modal (via onKeyDown on the overlay)' },
  { pass: true,  text: ':focus-visible ring on bar segments, scrubber track, heatmap cells, top-message rows' },
  { pass: true,  text: 'Replay controls: ←/→ step, Space play/pause, Esc exit (wired in ReplayControls)' },
  { pass: false, text: 'No skip-to-main-content link — every page load forces tab through header controls' },
  { pass: false, text: 'Space for replay play/pause conflicts with browser scroll; not suppressed consistently' },
]

const ARIA_CHECKS = [
  { pass: true,  text: 'Tab bar: role="tablist", role="tab", aria-selected, aria-controls, matching id per panel' },
  { pass: true,  text: 'Tab panels: role="tabpanel" + aria-labelledby wired to the tab id' },
  { pass: true,  text: 'Theme switcher: role="group" + aria-label="Color theme"' },
  { pass: true,  text: 'Load progress: role="progressbar" + aria-valuemin / aria-valuemax / aria-valuenow' },
  { pass: true,  text: 'Error banner: role="alert" (live region, announced immediately)' },
  { pass: true,  text: 'Token-budget alarm: role="alert" + aria-live="assertive"' },
  { pass: true,  text: 'Annotation modal: role="dialog", aria-modal="true", aria-labelledby matching h4 id' },
  { pass: true,  text: 'Context-bar segments: <div tabIndex=0>, aria-label with full token detail, aria-pressed' },
  { pass: true,  text: 'Top-message rows: role="button", tabIndex=0, aria-label includes role/tool/tokens' },
  { pass: true,  text: 'Density heatmap cells: <button> elements with per-message aria-label' },
  { pass: true,  text: 'Drop zone: role="button", tabIndex=0, keyboard Enter/Space open file picker' },
  { pass: false, text: 'Replay step readout is visual only — no aria-live region announces current step to screen readers' },
  { pass: false, text: 'Legend tooltips are CSS ::after pseudo-elements — screen readers cannot access them' },
  { pass: false, text: 'Timeline filter inputs (<input placeholder=…>) have no <label> or aria-label' },
  { pass: false, text: 'Scrubber tooltip (readout overlay) is positioned by JS but not wired to aria-describedby' },
]

function scanDom() {
  const results = []

  // Buttons with no accessible name
  const buttons = document.querySelectorAll('button')
  const noName = [...buttons].filter(b => {
    return !(b.textContent?.trim() || b.getAttribute('aria-label') || b.getAttribute('title'))
  }).length
  results.push(noName > 0
    ? { pass: false, text: `${noName} of ${buttons.length} button(s) have no accessible name (empty text + no aria-label/title)` }
    : { pass: true,  text: `All ${buttons.length} button(s) have an accessible name` })

  // Inputs without labels
  const inputs = document.querySelectorAll('input:not([type="hidden"]):not([type="file"])')
  let unlabelled = 0
  inputs.forEach(inp => {
    const id = inp.id
    const hasFor = id && document.querySelector(`label[for="${CSS.escape(id)}"]`)
    const hasAria = inp.getAttribute('aria-label') || inp.getAttribute('aria-labelledby')
    const inLabel = inp.closest('label')
    if (!hasFor && !hasAria && !inLabel) unlabelled++
  })
  results.push(unlabelled > 0
    ? { pass: false, text: `${unlabelled} of ${inputs.length} input(s) lack a <label> or aria-label — placeholder text is not a label` }
    : { pass: true,  text: `All ${inputs.length} visible input(s) have associated labels` })

  // Images
  const imgs = document.querySelectorAll('img')
  if (imgs.length === 0) {
    results.push({ pass: true, text: 'No <img> elements found — app uses emoji/SVG/CSS for icons (expected)' })
  } else {
    const noAlt = [...imgs].filter(i => i.getAttribute('alt') === null).length
    results.push(noAlt > 0
      ? { pass: false, text: `${noAlt} image(s) missing alt attribute` }
      : { pass: true,  text: `All ${imgs.length} image(s) have alt attributes` })
  }

  // Positive tabindex
  const posTabs = document.querySelectorAll('[tabindex]:not([tabindex="-1"]):not([tabindex="0"])')
  results.push(posTabs.length > 0
    ? { pass: false, text: `${posTabs.length} element(s) have positive tabindex — disrupts natural DOM tab order` }
    : { pass: true,  text: 'No positive tabindex values found — natural DOM tab order preserved' })

  // Open dialogs
  const dialogs = document.querySelectorAll('[role="dialog"]')
  if (dialogs.length === 0) {
    results.push({ pass: true, text: 'No dialogs currently open (annotation modal wired correctly when open)' })
  } else {
    const bad = [...dialogs].filter(d =>
      d.getAttribute('aria-modal') !== 'true' || !d.getAttribute('aria-labelledby')
    ).length
    results.push(bad > 0
      ? { pass: false, text: `${bad} open dialog(s) missing aria-modal="true" or aria-labelledby` }
      : { pass: true,  text: `All ${dialogs.length} open dialog(s) are properly labelled` })
  }

  return results
}

function ContrastTable({ pairs }) {
  return (
    <div className="a11y-table-scroll">
      <table className="a11y-table" aria-label="Color contrast audit">
        <thead>
          <tr>
            <th scope="col">Colors</th>
            <th scope="col">Sample</th>
            <th scope="col">Pair</th>
            <th scope="col">Ratio</th>
            <th scope="col">WCAG</th>
          </tr>
        </thead>
        <tbody>
          {pairs.map((p, i) => {
            const ratio = contrastRatio(p.fg, p.bg)
            const g = wcagGrade(ratio, p.large)
            return (
              <tr key={i} className={`a11y-cr-${g.toLowerCase()}`}>
                <td aria-hidden="true">
                  <span className="a11y-swatches">
                    <span className="a11y-swatch" style={{ background: p.bg }} title={p.bg} />
                    <span className="a11y-swatch" style={{ background: p.fg }} title={p.fg} />
                  </span>
                </td>
                <td aria-hidden="true">
                  <span className="a11y-sample-text" style={{ color: p.fg, background: p.bg }}>Aa</span>
                </td>
                <td>
                  {p.label}
                  {p.large && <span className="a11y-large-tag"> (large text)</span>}
                </td>
                <td className="a11y-ratio">{ratio.toFixed(2)}:1</td>
                <td>
                  <span className={`a11y-grade a11y-grade-${g.toLowerCase()}`}>{g}</span>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function StaticChecklist({ items }) {
  return (
    <ul className="a11y-checklist">
      {items.map((item, i) => (
        <li key={i} className={`a11y-check-item ${item.pass ? 'a11y-pass' : 'a11y-gap'}`}>
          <span className="a11y-check-icon" aria-hidden="true">{item.pass ? '✓' : '△'}</span>
          <span>{item.text}</span>
        </li>
      ))}
    </ul>
  )
}

function DomChecklist({ items }) {
  return (
    <ul className="a11y-checklist">
      {items.map((item, i) => (
        <li key={i} className={`a11y-check-item ${item.pass ? 'a11y-pass' : 'a11y-fail'}`}>
          <span className="a11y-check-icon" aria-hidden="true">{item.pass ? '✓' : '✗'}</span>
          <span>{item.text}</span>
        </li>
      ))}
    </ul>
  )
}

export default function AccessibilityAuditPanel() {
  const [open, setOpen] = useState(false)
  const [activeTheme, setActiveTheme] = useState('dark')
  const [domResults, setDomResults] = useState(null)

  useEffect(() => {
    if (!open) return
    setActiveTheme(document.documentElement.dataset.theme || 'dark')
    setDomResults(scanDom())
  }, [open])

  const themePairs = COLOR_PAIRS.filter(p => p.theme === activeTheme)
  const failsInTheme = themePairs.filter(p => wcagGrade(contrastRatio(p.fg, p.bg), p.large) === 'FAIL').length

  const themeMeta = ['dark', 'night', 'light'].map(t => ({
    t,
    fails: COLOR_PAIRS.filter(p => p.theme === t && wcagGrade(contrastRatio(p.fg, p.bg), p.large) === 'FAIL').length,
  }))

  return (
    <section className="a11y-audit-section" aria-label="WCAG 2.1 Accessibility Audit">
      <button
        type="button"
        className="ghost a11y-toggle"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        aria-controls="a11y-audit-body"
      >
        <span aria-hidden="true">{open ? '▼' : '▶'}</span>
        {' '}♿ WCAG 2.1 Accessibility Self-Report
        {!open && failsInTheme > 0 && (
          <span className="a11y-header-badge">
            {failsInTheme} contrast fail{failsInTheme !== 1 ? 's' : ''} in {activeTheme} theme
          </span>
        )}
      </button>

      {open && (
        <div id="a11y-audit-body" className="a11y-audit-body">
          <p className="a11y-intro">
            Self-report against <strong>WCAG 2.1 Level AA</strong>. Covers color contrast across all
            three themes, keyboard shortcuts, ARIA/screen-reader wiring, and a live DOM scan.
            Items marked <strong>△</strong> are known gaps; <strong>✗</strong> items were detected
            live in the current DOM.
          </p>

          {/* ── 1. Color contrast ── */}
          <h3 className="a11y-section-head">1. Color Contrast</h3>
          <div className="a11y-theme-picker" role="group" aria-label="Select theme to audit">
            {themeMeta.map(({ t, fails }) => (
              <button
                key={t}
                type="button"
                className={`a11y-theme-btn${activeTheme === t ? ' active' : ''}`}
                onClick={() => setActiveTheme(t)}
                aria-pressed={activeTheme === t}
              >
                {t.charAt(0).toUpperCase() + t.slice(1)}
                {fails > 0 && (
                  <span className="a11y-fail-badge" aria-label={`${fails} failures`}>{fails}</span>
                )}
              </button>
            ))}
          </div>

          <ContrastTable pairs={themePairs} />

          {/* ── 2. Keyboard navigation ── */}
          <h3 className="a11y-section-head">2. Keyboard Navigation</h3>
          <StaticChecklist items={KEYBOARD_CHECKS} />

          {/* ── 3. Screen reader & ARIA ── */}
          <h3 className="a11y-section-head">3. Screen Reader & ARIA</h3>
          <StaticChecklist items={ARIA_CHECKS} />

          {/* ── 4. Live DOM scan ── */}
          <h3 className="a11y-section-head">4. Live DOM Scan</h3>
          <p className="a11y-dom-note">
            Snapshot taken when this panel opened. Re-open to re-scan (e.g. after loading a file).
          </p>
          {domResults && <DomChecklist items={domResults} />}
        </div>
      )}
    </section>
  )
}
