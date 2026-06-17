import { CATEGORY_META, fmt, segWidth } from '../shared'

// Compaction simulator: keep-last-N / threshold controls, a before/after bar
// comparison, and the reclaimed-token summary.
export default function CompactionPanel({
  state,
  keepLastN,
  thresholdPct,
  compaction,
  onKeepLastN,
  onThresholdPct,
  onSimulate,
}) {
  const window_ = state.context_window_tokens ?? 0

  return (
    <section className="compaction">
      <h2>Compaction preview — what a refresh reclaims</h2>
      <p className="hint">
        Simulate a context refresh: keep the system prompt and the last N messages, collapse
        the older middle into one summary block.
      </p>
      <div className="controls">
        <label>
          Keep last <strong>{keepLastN}</strong> messages
          <input
            type="range"
            min="0"
            max={state.messages.length}
            value={keepLastN}
            onChange={(e) => onKeepLastN(Number(e.target.value))}
          />
        </label>
        <label>
          Compact at <strong>{thresholdPct}%</strong> full
          <input
            type="range"
            min="10"
            max="100"
            value={thresholdPct}
            onChange={(e) => onThresholdPct(Number(e.target.value))}
          />
        </label>
        <button type="button" onClick={() => onSimulate(keepLastN, thresholdPct)}>
          Simulate refresh
        </button>
      </div>

      {compaction && (
        <>
          <div className={`compact-status ${compaction.triggered ? 'hot' : ''}`}>
            {compaction.triggered
              ? `Window is ${compaction.before.pct_used}% full — over the ${compaction.threshold_pct}% threshold, a refresh would trigger.`
              : `Window is ${compaction.before.pct_used}% full — under the ${compaction.threshold_pct}% threshold. Preview shown anyway.`}
          </div>

          <div className="ba-row">
            <span className="ba-label">Before</span>
            <div className="bar small">
              {state.messages.map((m) => (
                <div
                  key={m.index}
                  className="seg"
                  style={{ width: segWidth(m.tokens, window_), background: CATEGORY_META[m.category].color }}
                  title={`#${m.index} ${m.role} — ${fmt(m.tokens)} tokens`}
                />
              ))}
              <div
                className="seg free"
                style={{ width: segWidth(state.free_tokens, window_), background: CATEGORY_META.free.color }}
              />
            </div>
            <span className="ba-num">{compaction.before.pct_used}%</span>
          </div>

          <div className="ba-row">
            <span className="ba-label">After</span>
            <div className="bar small">
              {compaction.after_messages.map((m, i) => (
                <div
                  key={i}
                  className="seg"
                  style={{ width: segWidth(m.tokens, window_), background: CATEGORY_META[m.category].color }}
                  title={`${m.role}${m.index != null ? ` #${m.index}` : ''} — ${fmt(m.tokens)} tokens\n${m.preview}`}
                />
              ))}
              <div
                className="seg free"
                style={{ width: segWidth(compaction.after.free_tokens, window_), background: CATEGORY_META.free.color }}
              />
            </div>
            <span className="ba-num">{compaction.after.pct_used}%</span>
          </div>

          <div className="savings">
            <div>
              <span className="big">{fmt(compaction.freed_tokens)}</span>
              <span className="lbl">tokens freed</span>
            </div>
            <div>
              <span className="big">{compaction.pct_reclaimed}%</span>
              <span className="lbl">of window reclaimed</span>
            </div>
            <div>
              <span className="big">{compaction.collapsed_message_count}</span>
              <span className="lbl">
                messages collapsed → 1 summary (~{fmt(compaction.summary_tokens)} tok)
              </span>
            </div>
          </div>
        </>
      )}
    </section>
  )
}
