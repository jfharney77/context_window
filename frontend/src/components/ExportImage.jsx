import { useState, useCallback } from 'react'
import { CATEGORY_META, fmt } from '../shared'

const W = 900
const PAD = 24
const BAR_X = PAD
const BAR_Y = 96
const BAR_W = W - PAD * 2
const BAR_H = 56

// Palette for each theme variant.
const THEMES = {
  light: {
    bg: '#ffffff',
    surface: '#f8fafc',
    border: '#cbd5e1',
    title: '#0f172a',
    sub: '#475569',
    legend: '#1e293b',
    axis: '#94a3b8',
    freeColor: '#e2e8f0',
  },
  dark: {
    bg: '#0d1117',
    surface: '#161b22',
    border: '#30363d',
    title: '#e6edf3',
    sub: '#8b949e',
    legend: '#c9d1d9',
    axis: '#484f58',
    freeColor: '#1f2937',
  },
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function catColor(cat, roleTheme, theme) {
  if (cat === 'free') return theme.freeColor
  return (roleTheme && roleTheme[cat]) || CATEGORY_META[cat]?.color || '#6b7280'
}

function legendEntries(state) {
  const out = []
  for (const [cat, meta] of Object.entries(CATEGORY_META)) {
    const total = cat === 'free' ? state.free_tokens : state.totals_by_category?.[cat]
    if (!total) continue
    out.push({ cat, label: meta.label, total })
  }
  return out
}

export function buildSvg(state, roleTheme, { dark = false } = {}) {
  const theme = dark ? THEMES.dark : THEMES.light
  const window_ = state.context_window_tokens || 0
  const used = state.used_tokens || 0
  const free = state.free_tokens || 0
  const pct = state.pct_used ?? 0

  const segs = []
  let x = BAR_X
  const scale = window_ > 0 ? BAR_W / window_ : 0
  for (const m of state.messages || []) {
    const w = Math.max(scale * (m.tokens || 0), 1)
    segs.push(
      `<rect x="${x.toFixed(2)}" y="${BAR_Y}" width="${w.toFixed(2)}" height="${BAR_H}" ` +
        `fill="${catColor(m.category, roleTheme, theme)}"><title>#${m.index} ${esc(m.role)}${
          m.tool_name ? ` (${esc(m.tool_name)})` : ''
        } — ${fmt(m.tokens)} tokens</title></rect>`
    )
    x += w
  }
  const freeW = Math.max(BAR_X + BAR_W - x, 0)
  segs.push(
    `<rect x="${x.toFixed(2)}" y="${BAR_Y}" width="${freeW.toFixed(2)}" height="${BAR_H}" ` +
      `fill="${catColor('free', roleTheme, theme)}"><title>Free space — ${fmt(free)} tokens</title></rect>`
  )

  const entries = legendEntries(state)
  const LEG_Y = BAR_Y + BAR_H + 34
  const COL_W = 220
  const ROW_H = 26
  const cols = Math.max(1, Math.floor(BAR_W / COL_W))
  const legend = entries
    .map((e, i) => {
      const col = i % cols
      const row = Math.floor(i / cols)
      const lx = BAR_X + col * COL_W
      const ly = LEG_Y + row * ROW_H
      return (
        `<rect x="${lx}" y="${ly - 11}" width="14" height="14" rx="3" fill="${catColor(e.cat, roleTheme, theme)}"/>` +
        `<text x="${lx + 22}" y="${ly}" class="leg">${esc(e.label)}: ${fmt(e.total)}</text>`
      )
    })
    .join('')
  const legRows = Math.ceil(entries.length / cols)
  const H = LEG_Y + legRows * ROW_H + PAD

  const subtitle =
    `${fmt(used)} / ${fmt(window_)} tokens used (${pct}%) · ${fmt(free)} free` +
    (state.tokenizer ? ` · ${esc(state.tokenizer)}` : '')

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="system-ui, -apple-system, Segoe UI, Roboto, sans-serif">
  <style>
    .title { font-size: 22px; font-weight: 700; fill: ${theme.title}; }
    .sub   { font-size: 13px; fill: ${theme.sub}; }
    .leg   { font-size: 13px; fill: ${theme.legend}; }
    .axis  { font-size: 11px; fill: ${theme.axis}; }
  </style>
  <rect x="0" y="0" width="${W}" height="${H}" fill="${theme.bg}"/>
  <text x="${PAD}" y="${PAD + 18}" class="title">Context window — ${esc(state.model || 'unknown model')}</text>
  <text x="${PAD}" y="${PAD + 42}" class="sub">${subtitle}</text>
  <rect x="${BAR_X - 1}" y="${BAR_Y - 1}" width="${BAR_W + 2}" height="${BAR_H + 2}" fill="none" stroke="${theme.border}" stroke-width="1"/>
  ${segs.join('\n  ')}
  <text x="${BAR_X}" y="${BAR_Y - 8}" class="axis">0</text>
  <text x="${BAR_X + BAR_W}" y="${BAR_Y - 8}" class="axis" text-anchor="end">${fmt(window_)} tok</text>
  ${legend}
</svg>`
}

// Rasterize the context-bar SVG to a PNG data URL. Used both by the PNG
// download button and by the "Export to Notion" flow (which ships the PNG to the
// backend to embed in the page). Resolves to a `data:image/png;base64,…` string.
export function buildPngDataUrl(state, roleTheme, { dark = false, scale = 2 } = {}) {
  return new Promise((resolve, reject) => {
    try {
      const svg = buildSvg(state, roleTheme, { dark })
      const svgBlob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
      const url = URL.createObjectURL(svgBlob)
      const img = new Image()
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas')
          canvas.width = img.width * scale
          canvas.height = img.height * scale
          const ctx = canvas.getContext('2d')
          ctx.fillStyle = dark ? THEMES.dark.bg : THEMES.light.bg
          ctx.fillRect(0, 0, canvas.width, canvas.height)
          ctx.setTransform(scale, 0, 0, scale, 0, 0)
          ctx.drawImage(img, 0, 0)
          resolve(canvas.toDataURL('image/png'))
        } catch (e) {
          reject(e)
        } finally {
          URL.revokeObjectURL(url)
        }
      }
      img.onerror = () => {
        URL.revokeObjectURL(url)
        reject(new Error('Could not rasterize the SVG'))
      }
      img.src = url
    } catch (e) {
      reject(e)
    }
  })
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

function baseName(state) {
  const model = (state.model || 'context').replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '')
  return `context-window-${model || 'export'}`
}

export default function ExportImage({ state, roleTheme }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)
  const [darkSvg, setDarkSvg] = useState(false)
  const [pngScale, setPngScale] = useState(2)
  // 'idle' | 'copied' | 'failed'
  const [copyState, setCopyState] = useState('idle')

  const svgString = useCallback(
    () => buildSvg(state, roleTheme, { dark: darkSvg }),
    [state, roleTheme, darkSvg]
  )

  const onSvg = useCallback(() => {
    setErr(null)
    try {
      triggerDownload(
        new Blob([svgString()], { type: 'image/svg+xml' }),
        `${baseName(state)}.svg`
      )
    } catch (e) {
      setErr(e.message)
    }
  }, [state, svgString])

  const onCopySvg = useCallback(async () => {
    setErr(null)
    try {
      const text = svgString()
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        // Fallback for non-secure contexts (plain HTTP dev server).
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        ta.remove()
      }
      setCopyState('copied')
    } catch (e) {
      setCopyState('failed')
      setErr(e.message)
    }
    setTimeout(() => setCopyState('idle'), 1800)
  }, [svgString])

  const onPng = useCallback(() => {
    setErr(null)
    setBusy(true)
    try {
      const svg = svgString()
      const svgBlob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
      const url = URL.createObjectURL(svgBlob)
      const img = new Image()
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas')
          canvas.width = img.width * pngScale
          canvas.height = img.height * pngScale
          const ctx = canvas.getContext('2d')
          ctx.fillStyle = darkSvg ? THEMES.dark.bg : THEMES.light.bg
          ctx.fillRect(0, 0, canvas.width, canvas.height)
          ctx.setTransform(pngScale, 0, 0, pngScale, 0, 0)
          ctx.drawImage(img, 0, 0)
          canvas.toBlob((blob) => {
            if (blob) triggerDownload(blob, `${baseName(state)}.png`)
            else setErr('PNG encoding failed')
            setBusy(false)
          }, 'image/png')
        } catch (e) {
          setErr(e.message)
          setBusy(false)
        } finally {
          URL.revokeObjectURL(url)
        }
      }
      img.onerror = () => {
        setErr('Could not rasterize the SVG')
        setBusy(false)
        URL.revokeObjectURL(url)
      }
      img.src = url
    } catch (e) {
      setErr(e.message)
      setBusy(false)
    }
  }, [state, svgString, pngScale, darkSvg])

  if (!state) return null

  const copyLabel = copyState === 'copied' ? '✓ Copied!' : copyState === 'failed' ? '✗ Failed' : '📋 Copy SVG'

  return (
    <span className="export-image">
      <label className="export-image-opt" title="Toggle dark/light background for the exported image">
        <input
          type="checkbox"
          checked={darkSvg}
          onChange={(e) => setDarkSvg(e.target.checked)}
        />
        {' '}Dark
      </label>
      <button
        type="button"
        className="ghost export-btn"
        onClick={onSvg}
        title="Download the context-window layout as a vector SVG"
      >
        ⬇ SVG
      </button>
      <button
        type="button"
        className="ghost export-btn export-btn-copy"
        onClick={onCopySvg}
        title="Copy the SVG source to clipboard (paste directly into GitHub issues, Notion, etc.)"
      >
        {copyLabel}
      </button>
      <select
        className="export-scale-select"
        value={pngScale}
        onChange={(e) => setPngScale(Number(e.target.value))}
        title="PNG resolution scale"
        aria-label="PNG resolution scale"
      >
        <option value={1}>1×</option>
        <option value={2}>2×</option>
        <option value={4}>4×</option>
      </select>
      <button
        type="button"
        className="ghost export-btn"
        onClick={onPng}
        disabled={busy}
        title={`Download the context-window layout as a ${pngScale}×-resolution PNG`}
      >
        {busy ? 'Rendering…' : '⬇ PNG'}
      </button>
      {err && <span className="export-image-err">{err}</span>}
    </span>
  )
}
