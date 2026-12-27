import { useId, useMemo, useState } from 'react'
import { EmptyState, ErrorState, LoadingSkeleton } from '../AsyncState.jsx'

const CHART_HEIGHT = 252
const PAD_TOP = 28
const PAD_BOTTOM = 44
const PAD_LEFT = 42
const PAD_RIGHT = 18
const PLOT_HEIGHT = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM
const HALF_HEIGHT = PLOT_HEIGHT / 2
const ZERO_Y = PAD_TOP + HALF_HEIGHT
const SLOT_WIDTH = 28
const MIN_PLOT_WIDTH = 260

const UNAVAILABLE_REASONS = {
  no_result: 'This match ended with no result, so no win probability is available.',
  missing_result: 'The completed match does not have a confirmed result recorded.',
  missing_target: 'A second-innings target has not been recorded yet.',
  missing_active_innings: 'No active innings state is available for this live match.',
  invalid_match_state: 'The current match state cannot produce a valid probability.',
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function yForScore(score) {
  const safe = Number.isFinite(score) ? clamp(score, -100, 100) : 0
  return ZERO_Y - (safe / 100) * HALF_HEIGHT
}

function getTeamLabel(match, side) {
  if (side === 'A') return match.teamA?.name || match.teamA?.short || 'Team A'
  if (side === 'B') return match.teamB?.name || match.teamB?.short || 'Team B'
  return 'Level'
}

function getTeamShort(match, side) {
  if (side === 'A') return match.teamA?.short || 'A'
  if (side === 'B') return match.teamB?.short || 'B'
  return 'Even'
}

function formatScore(score) {
  if (!Number.isFinite(score)) return '0.0'
  if (score > 0) return `+${score.toFixed(1)}`
  return score.toFixed(1)
}

function momentumPointKey(pt) {
  return `${pt.inningsNumber}-${pt.overNumber}`
}

function WinProbabilityCard({ match, winProbability }) {
  if (!winProbability) return null

  const state = winProbability.state
  const isFinal = state === 'final'
  const isEstimate = Boolean(winProbability.isEstimate) && !isFinal
  const teamAPct = winProbability.teamA?.probability
  const teamBPct = winProbability.teamB?.probability
  const hasValidProbs = Number.isFinite(teamAPct) && Number.isFinite(teamBPct)
  const parRunRate = winProbability.methodology?.parRunRate
  const hasValidParRunRate = Number.isFinite(parRunRate)
  const teamAName = match.teamA?.name || winProbability.teamA?.short || 'Team A'
  const teamBName = match.teamB?.name || winProbability.teamB?.short || 'Team B'
  const teamAShort = winProbability.teamA?.short || match.teamA?.short || 'A'
  const teamBShort = winProbability.teamB?.short || match.teamB?.short || 'B'

  const stateBadge =
    state === 'final'
      ? { label: 'Final result', className: 'pill pill-completed' }
      : state === 'live'
        ? { label: 'Heuristic estimate', className: 'pill pill-estimate' }
        : state === 'pre_match'
          ? { label: 'Pre-match estimate', className: 'pill pill-estimate' }
          : { label: 'Unavailable', className: 'pill pill-simulated' }

  const reasonText =
    UNAVAILABLE_REASONS[winProbability.reason] ||
    'Win probability is currently unavailable for this match state.'

  const inputs = winProbability.inputs

  return (
    <section className="card analytics-card" aria-label="Win probability">
      <div className="analytics-card-header">
        <div>
          <p className="page-kicker">
            {isFinal ? 'Confirmed Outcome' : 'Model Output'}
          </p>
          <h2 className="analytics-card-title">Win Probability</h2>
        </div>
        <div className="pill-group">
          <span className={stateBadge.className}>{stateBadge.label}</span>
          {winProbability.methodologyVersion ? (
            <span className="pill pill-simulated">{winProbability.methodologyVersion}</span>
          ) : null}
        </div>
      </div>

      {!winProbability.available || !hasValidProbs ? (
        <div className="analytics-unavailable" role="status">
          <p className="state-body">{reasonText}</p>
        </div>
      ) : (
        <>
          <div className="wp-teams-row">
            <div className="wp-team wp-team-a">
              <div className="wp-team-meta">
                <span className="wp-swatch wp-swatch-a" aria-hidden="true" />
                <span className="wp-team-short">{teamAShort}</span>
                <span className="wp-team-name">{teamAName}</span>
              </div>
              <span className="wp-pct">{teamAPct.toFixed(1)}%</span>
            </div>

            <div className="wp-team wp-team-b">
              <div className="wp-team-meta">
                <span className="wp-team-name">{teamBName}</span>
                <span className="wp-team-short">{teamBShort}</span>
                <span className="wp-swatch wp-swatch-b" aria-hidden="true" />
              </div>
              <span className="wp-pct">{teamBPct.toFixed(1)}%</span>
            </div>
          </div>

          <div
            className="wp-bar"
            role="img"
            aria-label={`${teamAName} ${teamAPct.toFixed(1)} percent, ${teamBName} ${teamBPct.toFixed(1)} percent${isFinal ? ' (final result)' : ' (heuristic estimate)'}`}
          >
            <div
              className="wp-segment wp-segment-a"
              style={{ width: `${clamp(teamAPct, 0, 100)}%` }}
            >
              {teamAPct >= 18 ? <span>{teamAShort}</span> : null}
            </div>
            <div
              className="wp-segment wp-segment-b"
              style={{ width: `${clamp(teamBPct, 0, 100)}%` }}
            >
              {teamBPct >= 18 ? <span>{teamBShort}</span> : null}
            </div>
          </div>

          <p className="analytics-note">
            {isFinal
              ? 'Match completed. Percentages reflect the confirmed final result, not a model estimate.'
              : isEstimate
                ? state === 'pre_match'
                  ? 'Pre-match 50/50 baseline estimate before the first delivery. Not a calibrated forecast or guarantee.'
                  : 'Live heuristic estimate derived from persisted match state. Not historically validated or guaranteed.'
                : null}
          </p>

          {inputs ? (
            <dl className="wp-inputs-grid">
              <div>
                <dt>Score</dt>
                <dd>
                  {inputs.runs}/{inputs.wickets}
                </dd>
              </div>
              <div>
                <dt>Balls Left</dt>
                <dd>{inputs.ballsRemaining}</dd>
              </div>
              <div>
                <dt>CRR</dt>
                <dd>
                  {Number.isFinite(inputs.currentRunRate)
                    ? inputs.currentRunRate.toFixed(2)
                    : '—'}
                </dd>
              </div>
              {inputs.targetRuns !== null ? (
                <div>
                  <dt>Target</dt>
                  <dd>{inputs.targetRuns}</dd>
                </div>
              ) : null}
              {inputs.runsNeeded !== null ? (
                <div>
                  <dt>Runs Needed</dt>
                  <dd>{inputs.runsNeeded}</dd>
                </div>
              ) : null}
              {Number.isFinite(inputs.requiredRunRate) ? (
                <div>
                  <dt>RRR</dt>
                  <dd>{inputs.requiredRunRate.toFixed(2)}</dd>
                </div>
              ) : null}
            </dl>
          ) : null}
        </>
      )}

      {winProbability.methodology ? (
        <details className="analytics-details">
          <summary className="analytics-details-summary">
            Methodology &amp; limitations ({winProbability.methodology.label})
          </summary>
          <div className="analytics-details-body">
            <p>
              <strong>Version:</strong> {winProbability.methodologyVersion}
              {hasValidParRunRate ? (
                <>
                  {' · '}
                  <strong>Benchmark par run rate:</strong> {parRunRate.toFixed(1)} rpo
                </>
              ) : null}
            </p>
            {Array.isArray(winProbability.methodology.factors) &&
            winProbability.methodology.factors.length > 0 ? (
              <p>
                <strong>Inputs considered:</strong>{' '}
                {winProbability.methodology.factors.join(', ')}
              </p>
            ) : null}
            {Array.isArray(winProbability.methodology.limitations) &&
            winProbability.methodology.limitations.length > 0 ? (
              <ul className="analytics-limitations">
                {winProbability.methodology.limitations.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            ) : null}
          </div>
        </details>
      ) : null}
    </section>
  )
}

function MomentumChartCard({ match, momentum }) {
  const hatchId = useId().replace(/:/g, '')
  const points = useMemo(
    () => (Array.isArray(momentum?.points) ? momentum.points : []),
    [momentum],
  )
  const [selectedKey, setSelectedKey] = useState(null)

  const teamAShort = match.teamA?.short || 'A'
  const teamBShort = match.teamB?.short || 'B'

  const activePoint = useMemo(() => {
    if (points.length === 0) return null
    if (selectedKey) {
      const found = points.find((pt) => momentumPointKey(pt) === selectedKey)
      if (found) return found
    }
    return points[points.length - 1]
  }, [points, selectedKey])

  if (points.length === 0) {
    return (
      <section className="card analytics-card" aria-label="Match momentum">
        <div className="analytics-card-header">
          <div>
            <p className="page-kicker">Over-by-Over Swing</p>
            <h2 className="analytics-card-title">Match Momentum</h2>
          </div>
          {momentum?.methodologyVersion ? (
            <span className="pill pill-simulated">{momentum.methodologyVersion}</span>
          ) : null}
        </div>
        <EmptyState
          title="No momentum data yet"
          body="Momentum points are computed per over strictly from persisted deliveries. Start or simulate deliveries to populate the chart."
        />
      </section>
    )
  }

  const plotWidth = Math.max(MIN_PLOT_WIDTH, points.length * SLOT_WIDTH)
  const svgWidth = PAD_LEFT + plotWidth + PAD_RIGHT
  const stepX = points.length === 1 ? plotWidth / 2 : plotWidth / points.length
  const barWidth = clamp(Math.floor(stepX * 0.62), 10, 24)

  const xForIndex = (idx) => {
    if (points.length === 1) return PAD_LEFT + plotWidth / 2
    return PAD_LEFT + idx * stepX + stepX / 2
  }

  const dividerIndex = momentum?.inningsDividerAfter
    ? points.findIndex((pt) => pt.label === momentum.inningsDividerAfter)
    : -1

  const gridTicks = [100, 50, 0, -50, -100]

  return (
    <section className="card analytics-card" aria-label="Match momentum">
      <div className="analytics-card-header">
        <div>
          <p className="page-kicker">Over-by-Over Swing</p>
          <h2 className="analytics-card-title">Match Momentum</h2>
        </div>
        <div className="pill-group">
          <span className="pill pill-estimate">Heuristic estimate</span>
          {momentum?.methodologyVersion ? (
            <span className="pill pill-simulated">{momentum.methodologyVersion}</span>
          ) : null}
        </div>
      </div>

      <div className="momentum-legend" aria-label="Momentum chart legend">
        <span className="momentum-legend-item">
          <span className="wp-swatch wp-swatch-a" aria-hidden="true" />
          {teamAShort} (+)
        </span>
        <span className="momentum-legend-item">
          <span className="wp-swatch wp-swatch-b" aria-hidden="true" />
          {teamBShort} (−)
        </span>
        <span className="momentum-legend-item">
          <span className="wicket-diamond-swatch" aria-hidden="true" />
          Wicket in over
        </span>
      </div>

      <div className="analytics-chart-scroll">
        <svg
          className="momentum-svg"
          viewBox={`0 0 ${svgWidth} ${CHART_HEIGHT}`}
          width={svgWidth}
          height={CHART_HEIGHT}
          role="img"
          aria-label={`Match momentum chart from minus 100 (${teamBShort}) to plus 100 (${teamAShort}) across ${points.length} over ${points.length === 1 ? 'point' : 'points'}. Use Tab to inspect individual overs.`}
        >
          <defs>
            <pattern
              id={hatchId}
              width="6"
              height="6"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <rect width="6" height="6" fill="var(--color-secondary)" />
              <line
                x1="0"
                y1="0"
                x2="0"
                y2="6"
                stroke="var(--color-canvas)"
                strokeWidth="1.5"
                strokeOpacity="0.35"
              />
            </pattern>
          </defs>

          {/* Horizontal scale gridlines */}
          {gridTicks.map((tick) => {
            const y = yForScore(tick)
            const isZero = tick === 0
            return (
              <g key={tick}>
                <line
                  x1={PAD_LEFT}
                  y1={y}
                  x2={svgWidth - PAD_RIGHT}
                  y2={y}
                  stroke={isZero ? 'var(--color-text-muted)' : 'var(--color-border)'}
                  strokeWidth={isZero ? 1.5 : 1}
                  strokeDasharray={isZero ? undefined : '2 3'}
                />
                <text
                  x={PAD_LEFT - 6}
                  y={y + 4}
                  textAnchor="end"
                  className="momentum-axis-label"
                >
                  {tick > 0 ? `+${tick}` : String(tick)}
                </text>
              </g>
            )
          })}

          {/* Innings 1 / Innings 2 divider */}
          {dividerIndex >= 0 && dividerIndex < points.length - 1 ? (
            <g>
              <line
                x1={(xForIndex(dividerIndex) + xForIndex(dividerIndex + 1)) / 2}
                y1={PAD_TOP - 8}
                x2={(xForIndex(dividerIndex) + xForIndex(dividerIndex + 1)) / 2}
                y2={CHART_HEIGHT - PAD_BOTTOM + 8}
                stroke="var(--color-milestone)"
                strokeWidth="1.5"
                strokeDasharray="4 3"
              />
              <text
                x={(xForIndex(dividerIndex) + xForIndex(dividerIndex + 1)) / 2 + 4}
                y={PAD_TOP - 10}
                className="momentum-divider-label"
              >
                Inn 2
              </text>
            </g>
          ) : null}

          {/* Momentum bars */}
          {points.map((pt, idx) => {
            const cx = xForIndex(idx)
            const isPositive = pt.score >= 0
            const scoreY = yForScore(pt.score)
            const rectY = isPositive ? scoreY : ZERO_Y
            const rectH = isPositive
              ? Math.max(pt.score > 0 ? 3 : 2, ZERO_Y - scoreY)
              : Math.max(3, scoreY - ZERO_Y)
            const ptKey = momentumPointKey(pt)
            const isSelected = activePoint ? momentumPointKey(activePoint) === ptKey : false
            const fill = pt.score < 0 ? `url(#${hatchId})` : 'var(--color-primary)'
            const showXLabel =
              points.length <= 12 ||
              pt.overNumber === 1 ||
              pt.overNumber % 5 === 0 ||
              idx === points.length - 1

            const wicketY = isPositive
              ? Math.max(PAD_TOP - 10, rectY - 10)
              : Math.min(CHART_HEIGHT - PAD_BOTTOM + 10, rectY + rectH + 10)

            const dominantText = getTeamLabel(match, pt.dominantSide)
            const ariaText = `Innings ${pt.inningsNumber}, Over ${pt.overNumber}: ${pt.runs} runs, ${pt.wickets} wicket${pt.wickets === 1 ? '' : 's'}, momentum score ${formatScore(pt.score)}, ${dominantText}${pt.isCompleteOver ? '' : ' (in progress)'}`

            return (
              <g
                key={ptKey}
                className={`momentum-bar-group${isSelected ? ' is-selected' : ''}`}
                tabIndex={0}
                role="button"
                aria-label={ariaText}
                onMouseEnter={() => setSelectedKey(ptKey)}
                onFocus={() => setSelectedKey(ptKey)}
                onClick={() => setSelectedKey(ptKey)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setSelectedKey(ptKey)
                  }
                }}
              >
                <rect
                  x={cx - Math.max(barWidth, 14) / 2}
                  y={PAD_TOP - 12}
                  width={Math.max(barWidth, 14)}
                  height={PLOT_HEIGHT + 24}
                  fill="transparent"
                />
                <rect
                  x={cx - barWidth / 2}
                  y={rectY}
                  width={barWidth}
                  height={rectH}
                  rx="2"
                  fill={fill}
                  stroke={isSelected ? 'var(--color-text)' : 'none'}
                  strokeWidth={isSelected ? 1.5 : 0}
                  className="momentum-bar-rect"
                />
                {pt.wickets > 0 ? (
                  <g aria-hidden="true">
                    <polygon
                      points={`${cx},${wicketY - 5} ${cx + 5},${wicketY} ${cx},${wicketY + 5} ${cx - 5},${wicketY}`}
                      fill="var(--color-live)"
                      stroke="var(--color-canvas)"
                      strokeWidth="1"
                    />
                  </g>
                ) : null}
                {showXLabel ? (
                  <text
                    x={cx}
                    y={CHART_HEIGHT - 16}
                    textAnchor="middle"
                    className="momentum-axis-label"
                  >
                    {pt.overNumber}
                  </text>
                ) : null}
              </g>
            )
          })}

          <text
            x={PAD_LEFT + plotWidth / 2}
            y={CHART_HEIGHT - 3}
            textAnchor="middle"
            className="momentum-axis-caption"
          >
            Over number (scale −100 {teamBShort} to +100 {teamAShort})
          </text>
        </svg>
      </div>

      {activePoint ? (
        <div className="momentum-readout">
          <div className="momentum-readout-title">
            <strong>
              Innings {activePoint.inningsNumber} · Over {activePoint.overNumber}
            </strong>
            <span className="momentum-readout-status">
              {activePoint.isCompleteOver ? 'Completed over' : 'In progress'}
            </span>
          </div>
          <dl className="momentum-readout-grid">
            <div>
              <dt>Runs</dt>
              <dd>{activePoint.runs}</dd>
            </div>
            <div>
              <dt>Wickets</dt>
              <dd>{activePoint.wickets}</dd>
            </div>
            <div>
              <dt>4s / 6s</dt>
              <dd>
                {activePoint.fours} / {activePoint.sixes}
              </dd>
            </div>
            <div>
              <dt>Extras</dt>
              <dd>{activePoint.extras}</dd>
            </div>
            <div>
              <dt>Score</dt>
              <dd>{formatScore(activePoint.score)}</dd>
            </div>
            <div>
              <dt>Edge</dt>
              <dd>{getTeamShort(match, activePoint.dominantSide)}</dd>
            </div>
          </dl>
        </div>
      ) : null}

      {/* Screen-reader accessible tabular representation */}
      <table className="sr-only">
        <caption>Match momentum data by over</caption>
        <thead>
          <tr>
            <th scope="col">Innings</th>
            <th scope="col">Over</th>
            <th scope="col">Runs</th>
            <th scope="col">Wickets</th>
            <th scope="col">Score</th>
            <th scope="col">Dominant side</th>
          </tr>
        </thead>
        <tbody>
          {points.map((pt) => (
            <tr key={`sr-${momentumPointKey(pt)}`}>
              <td>{pt.inningsNumber}</td>
              <td>{pt.overNumber}</td>
              <td>{pt.runs}</td>
              <td>{pt.wickets}</td>
              <td>{formatScore(pt.score)}</td>
              <td>{getTeamLabel(match, pt.dominantSide)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

export function AnalyticsTab({ match, analytics, status, errorMessage, onRetry }) {
  if (status === 'loading' || status === 'idle') {
    return <LoadingSkeleton count={2} label="Loading match analytics" />
  }

  if (status === 'error') {
    return (
      <ErrorState
        title="Could not load analytics"
        message={errorMessage || 'Unable to load win probability and momentum data.'}
        onRetry={onRetry}
      />
    )
  }

  if (!analytics) {
    return (
      <EmptyState
        title="Analytics unavailable"
        body="No analytics payload was returned for this match."
        action={
          onRetry ? (
            <button type="button" className="btn" onClick={onRetry}>
              Retry
            </button>
          ) : null
        }
      />
    )
  }

  return (
    <div className="analytics-stack">
      <WinProbabilityCard match={match} winProbability={analytics.winProbability} />
      <MomentumChartCard match={match} momentum={analytics.momentum} />
    </div>
  )
}
