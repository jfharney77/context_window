import { useMemo } from 'react'
import { fmt } from '../shared'

const HEIGHT = 56
const WIDTH = 600

export default function TokenVelocity({ messages, windowTokens, replayStep = null, allMessages = null }) {
  const fullMessages = allMessages || messages

  const fullPoints = useMemo(() => {
    if (!fullMessages?.length) return ''
    let cum = 0
    const pts = fullMessages.map((m, i) => {
      cum += m.tokens
      const x = (i / Math.max(fullMessages.length - 1, 1)) * WIDTH
      const y = HEIGHT - (cum / Math.max(windowTokens, 1)) * HEIGHT
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    return pts.join(' ')
  }, [fullMessages, windowTokens])

  const points = useMemo(() => {
    if (!messages?.length) return ''
    let cum = 0
    const pts = messages.map((m, i) => {
      cum += m.tokens
      const x = (i / Math.max((fullMessages?.length ?? messages.length) - 1, 1)) * WIDTH
      const y = HEIGHT - (cum / Math.max(windowTokens, 1)) * HEIGHT
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    return pts.join(' ')
  }, [messages, fullMessages, windowTokens])

  const dotPos = useMemo(() => {
    if (replayStep === null || !fullMessages?.length) return null
    let cum = 0
    for (let i = 0; i <= replayStep && i < fullMessages.length; i++) cum += fullMessages[i].tokens
    const x = (replayStep / Math.max(fullMessages.length - 1, 1)) * WIDTH
    const y = HEIGHT - (cum / Math.max(windowTokens, 1)) * HEIGHT
    return { x, y }
  }, [replayStep, fullMessages, windowTokens])

  const lastCum = useMemo(() => {
    if (!messages?.length) return 0
    return messages.reduce((s, m) => s + m.tokens, 0)
  }, [messages])

  if (!messages?.length) return null

  const isReplaying = replayStep !== null && allMessages

  return (
    <section className="velocity-section">
      <h3 className="velocity-title">
        Token velocity
        <span className="velocity-sub">cumulative tokens vs. message index</span>
      </h3>
      <div className="velocity-wrap">
        <svg
          className="velocity-svg"
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          preserveAspectRatio="none"
          aria-label="Token velocity sparkline"
        >
          <line x1="0" y1={HEIGHT} x2={WIDTH} y2={HEIGHT} stroke="#30363d" strokeWidth="1" />
          <line x1="0" y1="0" x2="0" y2={HEIGHT} stroke="#30363d" strokeWidth="1" />
          {isReplaying && (
            <polyline
              points={fullPoints}
              fill="none"
              stroke="#30363d"
              strokeWidth="1.5"
              strokeDasharray="4 3"
              strokeLinejoin="round"
              opacity="0.5"
            />
          )}
          <polyline
            points={points}
            fill="none"
            stroke={isReplaying ? '#58a6ff' : '#38bdf8'}
            strokeWidth="2"
            strokeLinejoin="round"
          />
          {dotPos && (
            <circle
              cx={dotPos.x.toFixed(1)}
              cy={dotPos.y.toFixed(1)}
              r="4"
              fill="#f0883e"
              stroke="#0d1117"
              strokeWidth="1.5"
            />
          )}
        </svg>
        <div className="velocity-labels">
          <span className="velocity-label-left">0</span>
          <span className="velocity-label-right">{(fullMessages || messages).length} msgs</span>
        </div>
        <div className="velocity-labels velocity-labels-y">
          <span className="velocity-label-top">{fmt(lastCum)} tok</span>
          <span className="velocity-label-bottom">0</span>
        </div>
      </div>
    </section>
  )
}
