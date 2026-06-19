import { CATEGORY_META, fmt } from '../shared'

// Proactive compaction preview: lists the messages that would be summarised
// first (oldest middle messages, in eviction order) once context usage crosses
// the configured threshold, so the user can decide whether to act before a run
// hits the limit. Driven by the same keep-last-N / threshold controls as the
// CompactionPanel simulator below it.
export default function CompactionPreview({ preview }) {
  if (!preview) return null

  const {
    triggered,
    threshold_pct,
    pct_used,
    over_tokens,
    candidate_count,
    reclaimable_tokens,
    recommended_drop_count,
    plan,
  } = preview

  // Show only the messages at risk: the recommended set when triggered, else the
  // first handful so the user can still see what's first in line.
  const recCount = recommended_drop_count ?? 0
  const visible = triggered && recCount > 0 ? plan.slice(0, recCount) : plan.slice(0, 5)
  const remaining = plan.length - visible.length

  return (
    <section className="compaction preview">
      <h2>Compaction preview — what gets summarised first</h2>

      <div className={`compact-status ${triggered ? 'hot' : ''}`}>
        {triggered ? (
          recommended_drop_count ? (
            <>
              Window is <strong>{pct_used}%</strong> full — over the {threshold_pct}% threshold by{' '}
              <strong>{fmt(over_tokens)}</strong> tokens. Summarising the{' '}
              <strong>{recommended_drop_count}</strong> oldest message
              {recommended_drop_count === 1 ? '' : 's'} below would bring it back under.
            </>
          ) : (
            <>
              Window is <strong>{pct_used}%</strong> full — over the {threshold_pct}% threshold, but
              even summarising every eligible message wouldn't get back under it. Consider raising
              the threshold or keeping fewer recent messages.
            </>
          )
        ) : (
          <>
            Window is <strong>{pct_used}%</strong> full — under the {threshold_pct}% threshold. These
            are the messages that would be summarised first if it crosses.
          </>
        )}
      </div>

      {candidate_count === 0 ? (
        <p className="hint">
          Nothing to summarise yet — every message is either the system prompt or within the
          “keep last N” window.
        </p>
      ) : (
        <>
          <ol className="evict-list">
            {visible.map((m) => {
              const meta = CATEGORY_META[m.category] || CATEGORY_META.other
              return (
                <li
                  key={m.index}
                  className={`evict-row ${m.in_recommended_set ? 'recommended' : ''}`}
                  title={m.preview}
                >
                  <span className="evict-dot" style={{ background: meta.color }} />
                  <span className="evict-idx">#{m.index}</span>
                  <span className="evict-cat">{meta.label}</span>
                  {m.tool_name && <span className="evict-tool">{m.tool_name}</span>}
                  <span className="evict-preview">{m.preview || '(empty)'}</span>
                  <span className="evict-tokens">{fmt(m.tokens)} tok</span>
                  <span className="evict-after" title="Projected window usage after summarising up to here">
                    → {m.pct_used_after}%
                  </span>
                </li>
              )
            })}
          </ol>
          {remaining > 0 && (
            <p className="hint">
              + {remaining} more eligible message{remaining === 1 ? '' : 's'} ({fmt(reclaimable_tokens)}{' '}
              tokens reclaimable in total).
            </p>
          )}
        </>
      )}
    </section>
  )
}
