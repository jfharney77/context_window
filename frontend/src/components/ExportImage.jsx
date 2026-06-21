import { useState, useCallback } from 'react'
import { CATEGORY_META, fmt } from '../shared'

// Export the context-window layout as a standalone PNG or SVG, for dropping into
// docs / issues / slides. Rather than screenshotting the live DOM (which needs a
// heavyweight html2canvas-style dependency and inherits the page's dark theme),
// we render a clean, self-contained SVG straight from the state data. The SVG is
// downloadable as-is (crisp, editable vector) or rasterized to PNG through a
// canvas at a configurable scale for slide-deck-friendly bitmaps.

const W = 900 // SVG canvas width (px)
const PAD = 24 // outer padding
const BAR_X = PAD
const BAR_Y = 96
const BAR_W = W - PAD * 2
const BAR_H = 56

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function catColor(cat, roleTheme) {
  return (roleTheme && roleTheme[cat]) || CATEGORY_META[cat]?.color || '#6b7280'
}

// Build the legend rows the layout actually uses, in CATEGORY_META order, so the
// exported image matches what ContextBar shows on screen.
function legendEntries(state) {
  const out = []
  for (const [cat, meta] of Object.entries(CATEGORY_META)) {
    const total = cat === 'free' ? state.free_tokens : state.totals_by_category?.[cat]
    if (!total) continue
    out.push({ cat, label: meta.label, total })
  }
  return out
}

// Render the whole figure as an SVG document string. Pure function of the data,
// so the same markup backs both the SVG download and the PNG raster.
export function buildSvg(state, roleTheme) {
  const window_ = state.context_window_tokens || 0
  const used = state.used_tokens || 0
  const free = state.free_tokens || 0
  const pct = state.pct_used ?? 0

  // Segments: one rect per message (min 1px so tiny messages stay visible),
  // then the trailing free block. Widths are token-proportional to the window.
  const segs = []
  let x = BAR_X
  const scale = window_ > 0 ? BAR_W / window_ : 0
  for (const m of state.messages || []) {
    const w = Math.max(scale * (m.tokens || 0), 1)
    segs.push(
      `<rect x="${x.toFixed(2)}" y="${BAR_Y}" width="${w.toFixed(2)}" height="${BAR_H}" ` +
        `fill="${catColor(m.category, roleTheme)}"><title>#${m.index} ${esc(m.role)}${
          m.tool_name ? ` (${esc(m.tool_name)})` : ''
        } — ${fmt(m.tokens)} tokens</title></rect>`
    )
    x += w
  }
  // Free space fills the remainder so the bar always spans BAR_W exactly.
  const freeW = Math.max(BAR_X + BAR_W - x, 0)
  segs.push(
    `<rect x="${x.toFixed(2)}" y="${BAR_Y}" width="${freeW.toFixed(2)}" height="${BAR_H}" ` +
      `fill="${catColor('free', roleTheme)}"><title>Free space — ${fmt(free)} tokens</title></rect>`
  )

  // Legend, wrapped across as many rows as needed beneath the bar.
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
        `<rect x="${lx}" y="${ly - 11}" width="14" height="14" rx="3" fill="${catColor(e.cat, roleTheme)}"/>` +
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
    .title { font-size: 22px; font-weight: 700; fill: #0f172a; }
    .sub { font-size: 13px; fill: #475569; }
    .leg { font-size: 13px; fill: #1e293b; }
    .axis { font-size: 11px; fill: #94a3b8; }
  </style>
  <rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff"/>
  <text x="${PAD}" y="${PAD + 18}" class="title">Context window — ${esc(state.model || 'unknown model')}</text>
  <text x="${PAD}" y="${PAD + 42}" class="sub">${subtitle}</text>
  <rect x="${BAR_X - 1}" y="${BAR_Y - 1}" width="${BAR_W + 2}" height="${BAR_H + 2}" fill="none" stroke="#cbd5e1" stroke-width="1"/>
  ${segs.join('\n  ')}
  <text x="${BAR_X}" y="${BAR_Y - 8}" class="axis">0</text>
  <text x="${BAR_X + BAR_W}" y="${BAR_Y - 8}" class="axis" text-anchor="end">${fmt(window_)} tok</text>
  ${legend}
</svg>`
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

// Filenames derive from the model so a batch of exports stays self-describing.
function baseName(state) {
  const model = (state.model || 'context').replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '')
  return `context-window-${model || 'export'}`
}

export default function ExportImage({ state, roleTheme }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)

  const onSvg = useCallback(() => {
    setErr(null)
    try {
      const svg = buildSvg(state, roleTheme)
      triggerDownload(new Blob([svg], { type: 'image/svg+xml' }), `${baseName(state)}.svg`)
    } catch (e) {
      setErr(e.message)
    }
  }, [state, roleTheme])

  // PNG: paint the SVG onto a 2×-DPI canvas, then export the canvas. Drawing an
  // <img> from an SVG blob keeps this dependency-free and pixel-faithful to the
  // vector. We await the image load before toBlob so the canvas isn't blank.
  const onPng = useCallback(
    (scale = 2) => {
      setErr(null)
      setBusy(true)
      try {
        const svg = buildSvg(state, roleTheme)
        const svgBlob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
        const url = URL.createObjectURL(svgBlob)
        const img = new Image()
        img.onload = () => {
          try {
            const canvas = document.createElement('canvas')
            canvas.width = img.width * scale
            canvas.height = img.height * scale
            const ctx = canvas.getContext('2d')
            ctx.fillStyle = '#ffffff'
            ctx.fillRect(0, 0, canvas.width, canvas.height)
            ctx.setTransform(scale, 0, 0, scale, 0, 0)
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
    },
    [state, roleTheme]
  )

  if (!state) return null

  return (
    <span className="export-image">
      <button
        type="button"
        className="ghost export-btn"
        onClick={onSvg}
        title="Download the context-window layout as a vector SVG"
      >
        🖼 Export SVG
      </button>
      <button
        type="button"
        className="ghost export-btn"
        onClick={() => onPng(2)}
        disabled={busy}
        title="Download the context-window layout as a 2×-resolution PNG"
      >
        {busy ? 'Rendering…' : '🖼 Export PNG'}
      </button>
      {err && <span className="export-image-err">{err}</span>}
    </span>
  )
}
