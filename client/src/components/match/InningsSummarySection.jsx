const CATEGORY_LABELS = {
  batting: 'Batting',
  bowling: 'Bowling',
  partnership: 'Partnership',
  wicket: 'Key Wicket',
  turning_point: 'Turning Point',
  over: 'Standout Over',
  finish: 'The Finish',
}

function formatSummaryTimestamp(isoString) {
  if (!isoString) return null
  const date = new Date(isoString)
  if (Number.isNaN(date.getTime())) return null
  try {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return null
  }
}

/**
 * Editorial AI Innings Summary ("THE INNINGS, DECODED").
 * Displays strictly three grounded highlights when completed, and honest
 * pending / generating / failed states otherwise. Clearly labeled as AI-generated
 * so readers distinguish editorial summaries from authoritative scorecard tables.
 */
export function InningsSummarySection({
  inningsNumber,
  teamName,
  summary,
  isOfflineSnapshot = false,
}) {
  if (!summary) return null

  const { status, highlights = [], evidence = {}, generatedAt, model } = summary
  if (status === 'not_ready') return null

  const formattedTime = formatSummaryTimestamp(generatedAt)
  const hasThreeHighlights =
    status === 'completed' && Array.isArray(highlights) && highlights.length === 3

  return (
    <section
      className="innings-decoded card"
      aria-labelledby={`decoded-heading-${inningsNumber}`}
    >
      <div className="decoded-header">
        <div>
          <p className="decoded-kicker">
            <span className="decoded-ai-pill">AI-Generated Summary</span>
            <span>Innings {inningsNumber}{teamName ? ` · ${teamName}` : ''}</span>
          </p>
          <h3 id={`decoded-heading-${inningsNumber}`} className="decoded-title">
            The Innings, Decoded
          </h3>
        </div>
        <div className="decoded-meta">
          {hasThreeHighlights ? (
            <>
              <span>
                {isOfflineSnapshot
                  ? 'Saved offline · grounded in stored stats'
                  : 'Grounded in persisted match stats'}
              </span>
              {formattedTime ? <span>Generated {formattedTime}</span> : null}
              {model ? <span className="decoded-model">{model}</span> : null}
            </>
          ) : isOfflineSnapshot ? (
            <span>Unavailable offline</span>
          ) : status === 'generating' ? (
            <span>Analyzing innings…</span>
          ) : status === 'pending' ? (
            <span>Queued for summary</span>
          ) : (
            <span>Summary unavailable</span>
          )}
        </div>
      </div>

      {hasThreeHighlights ? (
        <ol className="decoded-grid">
          {highlights.map((item, idx) => (
            <li key={`${item.category}-${idx}`} className="decoded-card">
              <div className="decoded-card-top">
                <span className="decoded-index">0{idx + 1}</span>
                <span className={`decoded-cat decoded-cat-${item.category}`}>
                  {CATEGORY_LABELS[item.category] || 'Highlight'}
                </span>
              </div>
              <h4 className="decoded-headline">{item.headline}</h4>
              <p className="decoded-body">{item.summary}</p>
              <div className="decoded-card-foot">
                <span className="decoded-subject">{item.subject}</span>
                <span className="decoded-stat">{item.statDetail}</span>
              </div>
              {Array.isArray(item.evidenceKeys) && item.evidenceKeys.length > 0 ? (
                <ul className="decoded-evidence-list" aria-label="Supporting match stats">
                  {item.evidenceKeys
                    .map((key) => evidence?.[key])
                    .filter((entry) => entry && (entry.label || entry.value))
                    .map((entry) => (
                      <li key={entry.key || `${entry.label}-${entry.value}`} className="decoded-evidence-item">
                        <strong>{entry.label}:</strong> {entry.value}
                      </li>
                    ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ol>
      ) : status === 'generating' || status === 'pending' ? (
        <div className="decoded-status-box" role="status" aria-live="polite">
          {isOfflineSnapshot
            ? 'Reconnect to load the three-highlight summary for this completed innings.'
            : status === 'generating'
              ? 'Generating three grounded highlights from the completed innings scorecard…'
              : 'Innings summary is queued and will appear automatically once ready.'}
        </div>
      ) : (
        <div className="decoded-status-box">
          We couldn’t generate a verified three-highlight summary for this innings right now.
          The factual scorecard below remains authoritative.
        </div>
      )}
    </section>
  )
}
