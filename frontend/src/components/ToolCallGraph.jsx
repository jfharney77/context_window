import { useMemo, useState } from 'react'
import { fmt } from '../shared'

/**
 * Parse all tool calls and tool results from the message list and build a
 * lightweight DAG.  Each node is one tool invocation.  An edge is drawn from
 * tool-result message N to the *next* tool-call message that appears after it,
 * representing the dependency "result of N fed into next call".
 */
function buildGraph(messages) {
  const nodes = []
  const edges = []

  // Collect tool-call messages (role=assistant with tool_calls) and tool-result
  // messages (role=tool / category=tool).
  for (const m of messages) {
    if (m.tool_calls?.length) {
      for (const tc of m.tool_calls) {
        nodes.push({ id: `call-${m.index}-${tc.name}`, msgIndex: m.index, name: tc.name, kind: 'call', tokens: m.tokens })
      }
    }
    if (m.category === 'tool' || m.role === 'tool') {
      nodes.push({ id: `result-${m.index}`, msgIndex: m.index, name: m.tool_name || 'result', kind: 'result', tokens: m.tokens })
    }
  }

  // Simple heuristic: each result node feeds into the next call node
  // that appears later in the message stream.
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].kind === 'result') {
      const nextCall = nodes.slice(i + 1).find((n) => n.kind === 'call')
      if (nextCall) edges.push({ from: nodes[i].id, to: nextCall.id })
    }
  }

  return { nodes, edges }
}

const NODE_W = 140
const NODE_H = 36
const COL_GAP = 60
const ROW_GAP = 14

export default function ToolCallGraph({ messages, onSelectMsg }) {
  const [open, setOpen] = useState(false)

  const { nodes, edges } = useMemo(() => buildGraph(messages || []), [messages])

  // Layout: calls in left column, results in right column, ordered by msgIndex
  const layout = useMemo(() => {
    const callNodes = nodes.filter((n) => n.kind === 'call')
    const resultNodes = nodes.filter((n) => n.kind === 'result')
    const positions = {}

    callNodes.forEach((n, i) => {
      positions[n.id] = { x: 0, y: i * (NODE_H + ROW_GAP) }
    })
    resultNodes.forEach((n, i) => {
      positions[n.id] = { x: NODE_W + COL_GAP, y: i * (NODE_H + ROW_GAP) }
    })

    const maxY = Math.max(
      callNodes.length * (NODE_H + ROW_GAP),
      resultNodes.length * (NODE_H + ROW_GAP),
      1,
    )
    return { positions, svgW: NODE_W * 2 + COL_GAP, svgH: maxY }
  }, [nodes])

  if (nodes.length === 0) return null

  return (
    <section className="tool-graph-section">
      <button type="button" className="ghost tool-graph-toggle" onClick={() => setOpen((v) => !v)}>
        {open ? '▼' : '▶'} Tool-call dependency graph ({nodes.length} nodes)
      </button>
      {open && (
        <div className="tool-graph-wrap">
          <svg
            width={layout.svgW + 4}
            height={layout.svgH + 4}
            className="tool-graph-svg"
            style={{ overflow: 'visible' }}
          >
            <defs>
              <marker id="arrow" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">
                <path d="M0,0 L0,6 L8,3 z" fill="#388bfd" />
              </marker>
            </defs>

            {edges.map((e, i) => {
              const from = layout.positions[e.from]
              const to = layout.positions[e.to]
              if (!from || !to) return null
              const x1 = from.x + NODE_W
              const y1 = from.y + NODE_H / 2
              const x2 = to.x
              const y2 = to.y + NODE_H / 2
              const cx = (x1 + x2) / 2
              return (
                <path
                  key={i}
                  d={`M${x1},${y1} C${cx},${y1} ${cx},${y2} ${x2},${y2}`}
                  fill="none"
                  stroke="#388bfd"
                  strokeWidth="1.5"
                  markerEnd="url(#arrow)"
                  opacity="0.7"
                />
              )
            })}

            {nodes.map((n) => {
              const pos = layout.positions[n.id]
              if (!pos) return null
              const fill = n.kind === 'call' ? '#1f3d5c' : '#1a3a2a'
              const stroke = n.kind === 'call' ? '#388bfd' : '#3fb950'
              return (
                <g
                  key={n.id}
                  transform={`translate(${pos.x},${pos.y})`}
                  className="tool-graph-node"
                  onClick={() => onSelectMsg && onSelectMsg(n.msgIndex)}
                  style={{ cursor: 'pointer' }}
                >
                  <rect width={NODE_W} height={NODE_H} rx="6" fill={fill} stroke={stroke} strokeWidth="1.5" />
                  <text x={NODE_W / 2} y={NODE_H / 2 - 4} textAnchor="middle" fill="#c9d1d9" fontSize="11" fontWeight="600">
                    {n.name.length > 16 ? n.name.slice(0, 15) + '…' : n.name}
                  </text>
                  <text x={NODE_W / 2} y={NODE_H / 2 + 9} textAnchor="middle" fill="#8b949e" fontSize="10">
                    #{n.msgIndex} · {fmt(n.tokens)} tok
                  </text>
                </g>
              )
            })}
          </svg>
          <div className="tool-graph-legend">
            <span style={{ color: '#388bfd' }}>■ Tool call</span>
            <span style={{ color: '#3fb950' }}>■ Tool result</span>
            <span style={{ color: '#8b949e' }}>Click a node to jump to that message</span>
          </div>
        </div>
      )}
    </section>
  )
}
