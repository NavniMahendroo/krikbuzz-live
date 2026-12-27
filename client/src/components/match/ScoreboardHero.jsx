import { formatScheduledTime } from '../../lib/format.js'
import { SimulatedBadge, StatusPill } from '../StatusPill.jsx'

function getTeamBySide(match, side) {
  if (side === 'A') return match.teamA
  if (side === 'B') return match.teamB
  return null
}

function formatBallChip(ball) {
  if (ball.isWicket) return { label: 'W', variant: 'wicket' }
  if (ball.extraType === 'wide') {
    return { label: ball.runsExtras > 1 ? `${ball.runsExtras}Wd` : 'Wd', variant: 'extra' }
  }
  if (ball.extraType === 'no_ball') {
    return { label: ball.runsBatter > 0 ? `${ball.runsBatter}Nb` : 'Nb', variant: 'extra' }
  }
  if (ball.extraType === 'bye') {
    return { label: `${ball.runsExtras}B`, variant: 'extra' }
  }
  if (ball.extraType === 'leg_bye') {
    return { label: `${ball.runsExtras}Lb`, variant: 'extra' }
  }
  if (ball.runsBatter === 6) return { label: '6', variant: 'six' }
  if (ball.runsBatter === 4) return { label: '4', variant: 'four' }
  if (ball.runsBatter === 0) return { label: '•', variant: 'dot' }
  return { label: String(ball.runsBatter), variant: 'run' }
}

function StreamStatusBadge({ status, message }) {
  const labels = {
    idle: 'Stream idle',
    connecting: 'Connecting…',
    replaying: 'Syncing…',
    live: 'Live feed',
    reconnecting: 'Reconnecting…',
    resyncing: 'Resyncing…',
    offline: 'Offline',
    error: 'Stream error',
  }
  const variantClass =
    status === 'live'
      ? 'stream-live'
      : status === 'error'
        ? 'stream-error'
        : 'stream-sync'

  return (
    <span className={`stream-badge ${variantClass}`} title={message || labels[status] || ''}>
      <span className="stream-dot" aria-hidden="true" />
      {labels[status] || 'Stream'}
    </span>
  )
}

export function ScoreboardHero({
  match,
  scoreboard,
  streamStatus,
  streamMessage,
  isOfflineSnapshot = false,
  onOpenScorecard = null,
}) {
  const inningsList = Array.isArray(scoreboard?.innings) ? scoreboard.innings : []
  const activeInnings =
    inningsList.find((inn) => inn.inningsNumber === scoreboard?.currentInnings) ||
    inningsList[inningsList.length - 1] ||
    null

  const hasStarted = match.status !== 'upcoming'
  const battingTeam = activeInnings ? getTeamBySide(match, activeInnings.battingTeamSide) : null
  const tossWinner = match.toss ? getTeamBySide(match, match.toss.winnerSide) : null

  return (
    <section className="mc-hero card" aria-label="Match scoreboard">
      <div className="mc-hero-top">
        <div className="pill-group">
          <StatusPill status={match.status} />
          {match.isSimulated ? <SimulatedBadge label={match.simulationLabel} /> : null}
          {activeInnings?.isFreeHit && match.status === 'live' ? (
            <span className="pill pill-free-hit">Free Hit</span>
          ) : null}
        </div>
        <div className="pill-group">
          <span className="match-card-format">
            {match.format} · {match.totalOvers} ov
          </span>
          <StreamStatusBadge
            status={isOfflineSnapshot ? 'offline' : streamStatus}
            message={
              isOfflineSnapshot
                ? 'Viewing saved offline snapshot. Live updates are paused.'
                : streamMessage
            }
          />
        </div>
      </div>

      <h1 className="mc-title">{match.title}</h1>

      <div className="mc-meta-row">
        <span>{match.venue || 'Venue TBD'}</span>
        <span aria-hidden="true">·</span>
        <span>{formatScheduledTime(match.scheduledAt)}</span>
        {tossWinner && match.toss ? (
          <>
            <span aria-hidden="true">·</span>
            <span>
              Toss: {tossWinner.short || tossWinner.name} chose to {match.toss.decision}
            </span>
          </>
        ) : null}
      </div>

      {hasStarted && inningsList.length > 0 ? (
        <div className="mc-scores-grid">
          {inningsList.map((inn) => {
            const team = getTeamBySide(match, inn.battingTeamSide)
            const isPending = inn.status === 'pending' && inn.legalBalls === 0 && inn.runs === 0
            const isCurrent = inn.inningsNumber === activeInnings?.inningsNumber
            return (
              <div
                key={inn.inningsNumber}
                className={`mc-innings-box${isCurrent ? ' is-current' : ''}`}
              >
                <div className="mc-innings-label">
                  <span>
                    Innings {inn.inningsNumber} · {team?.short || inn.battingTeamSide}
                  </span>
                  <span className="mc-innings-status">
                    {inn.status === 'in_progress'
                      ? 'Batting'
                      : inn.status === 'completed'
                        ? 'Completed'
                        : 'Pending'}
                  </span>
                </div>
                {isPending ? (
                  <p className="mc-pending-score">Yet to bat</p>
                ) : (
                  <div className="mc-score-line">
                    <span className="mc-score-figures">
                      {inn.runs}/{inn.wickets}
                    </span>
                    <span className="mc-score-overs">({inn.overs} ov)</span>
                    <span className="mc-score-rr">RR {inn.runRate.toFixed(2)}</span>
                  </div>
                )}
                {inn.status === 'completed' && !isOfflineSnapshot && typeof onOpenScorecard === 'function' ? (
                  <button
                    type="button"
                    className="mc-summary-link"
                    onClick={onOpenScorecard}
                  >
                    Innings summary &amp; scorecard →
                  </button>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : (
        <div className="mc-upcoming-band">
          <div className="mc-versus-row">
            <span className="mc-vs-team">{match.teamA?.name || 'Team A'}</span>
            <span className="mc-vs-sep">vs</span>
            <span className="mc-vs-team">{match.teamB?.name || 'Team B'}</span>
          </div>
          <p className="field-hint">
            Match has not started yet. Scores will appear once play begins.
          </p>
        </div>
      )}

      {match.resultSummary ? (
        <p className="mc-result-banner">{match.resultSummary}</p>
      ) : null}

      {activeInnings &&
      match.status === 'live' &&
      activeInnings.targetRuns !== null ? (
        <div className="mc-chase-banner">
          <span>
            Target <strong>{activeInnings.targetRuns}</strong>
          </span>
          {activeInnings.runsNeeded !== null ? (
            <span>
              {battingTeam?.short || 'Batting side'} need{' '}
              <strong>{activeInnings.runsNeeded}</strong> run
              {activeInnings.runsNeeded === 1 ? '' : 's'} in{' '}
              <strong>{activeInnings.ballsRemaining}</strong> ball
              {activeInnings.ballsRemaining === 1 ? '' : 's'}
            </span>
          ) : null}
          {activeInnings.requiredRunRate !== null ? (
            <span>
              RRR <strong>{activeInnings.requiredRunRate.toFixed(2)}</strong>
            </span>
          ) : null}
        </div>
      ) : null}

      {match.status === 'live' && activeInnings?.activeState ? (
        <div className="mc-crease-row">
          <div className="mc-crease-players">
            {activeInnings.activeState.striker ? (
              <span className="mc-crease-item">
                <span className="mc-crease-role">Striker</span>
                <strong>{activeInnings.activeState.striker.name}*</strong>
              </span>
            ) : null}
            {activeInnings.activeState.nonStriker ? (
              <span className="mc-crease-item">
                <span className="mc-crease-role">Non-striker</span>
                <span>{activeInnings.activeState.nonStriker.name}</span>
              </span>
            ) : null}
            {activeInnings.activeState.bowler ? (
              <span className="mc-crease-item">
                <span className="mc-crease-role">Bowler</span>
                <strong>{activeInnings.activeState.bowler.name}</strong>
              </span>
            ) : null}
          </div>

          {Array.isArray(activeInnings.currentOverDeliveries) &&
          activeInnings.currentOverDeliveries.length > 0 ? (
            <div className="mc-this-over" aria-label="Deliveries in current over">
              <span className="mc-crease-role">
                Over {activeInnings.activeState.overNumber}
              </span>
              <div className="mc-over-chips">
                {activeInnings.currentOverDeliveries.map((ball) => {
                  const chip = formatBallChip(ball)
                  return (
                    <span key={ball.seq} className={`ball-chip ball-${chip.variant}`}>
                      {chip.label}
                    </span>
                  )
                })}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
