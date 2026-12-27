import { useMemo, useState } from 'react'
import { EmptyState } from '../AsyncState.jsx'

function getOutcomeChip(ball) {
  if (ball.isWicket) return { label: 'W', variant: 'wicket', title: 'Wicket' }
  if (ball.extraType === 'wide') {
    return {
      label: ball.runsExtras > 1 ? `${ball.runsExtras}Wd` : 'Wd',
      variant: 'extra',
      title: 'Wide',
    }
  }
  if (ball.extraType === 'no_ball') {
    return {
      label: ball.runsBatter > 0 ? `${ball.runsBatter}Nb` : 'Nb',
      variant: 'extra',
      title: 'No ball',
    }
  }
  if (ball.extraType === 'bye') {
    return { label: `${ball.runsExtras}B`, variant: 'extra', title: 'Bye' }
  }
  if (ball.extraType === 'leg_bye') {
    return { label: `${ball.runsExtras}Lb`, variant: 'extra', title: 'Leg bye' }
  }
  if (ball.runsBatter === 6) return { label: '6', variant: 'six', title: 'Six' }
  if (ball.runsBatter === 4) return { label: '4', variant: 'four', title: 'Four' }
  if (ball.runsBatter === 0) return { label: '•', variant: 'dot', title: 'Dot ball' }
  return { label: String(ball.runsBatter), variant: 'run', title: `${ball.runsBatter} run(s)` }
}

function formatBallLabel(ball) {
  const overIndex = Math.max(0, ball.overNumber - 1)
  if (!ball.isLegalBall) {
    return `Ov ${ball.overNumber}`
  }
  return `${overIndex}.${ball.ballInOver}`
}

export function BallFeed({
  balls,
  aiCommentaryByDeliveryId,
  matchStatus,
  hasMoreHistory,
  loadingMore,
  onLoadMore,
}) {
  const [inningsFilter, setInningsFilter] = useState('all')

  const availableInnings = useMemo(() => {
    const set = new Set()
    for (const ball of balls) {
      if (ball.inningsNumber === 1 || ball.inningsNumber === 2) {
        set.add(ball.inningsNumber)
      }
    }
    return [...set].sort((a, b) => a - b)
  }, [balls])

  const visibleBalls = useMemo(() => {
    const filtered =
      inningsFilter === 'all'
        ? balls
        : balls.filter((b) => String(b.inningsNumber) === inningsFilter)
    // Display newest delivery first while keeping strict seq ordering
    return [...filtered].sort((a, b) => b.seq - a.seq)
  }, [balls, inningsFilter])

  if (balls.length === 0) {
    return (
      <EmptyState
        title={matchStatus === 'upcoming' ? 'Play has not started yet' : 'No deliveries recorded'}
        body={
          matchStatus === 'upcoming'
            ? 'Ball-by-ball updates will appear here in real time once the match begins.'
            : 'There are no persisted deliveries for this match yet.'
        }
      />
    )
  }

  return (
    <section className="feed-section" aria-label="Ball-by-ball commentary feed">
      <div className="feed-toolbar">
        <span className="section-count">
          {visibleBalls.length} {visibleBalls.length === 1 ? 'delivery' : 'deliveries'}
        </span>

        {availableInnings.length > 1 ? (
          <div className="filter-pills" role="group" aria-label="Filter deliveries by innings">
            <button
              type="button"
              className={`filter-pill${inningsFilter === 'all' ? ' active' : ''}`}
              aria-pressed={inningsFilter === 'all'}
              onClick={() => setInningsFilter('all')}
            >
              All innings
            </button>
            {availableInnings.map((innNum) => {
              const key = String(innNum)
              return (
                <button
                  key={innNum}
                  type="button"
                  className={`filter-pill${inningsFilter === key ? ' active' : ''}`}
                  aria-pressed={inningsFilter === key}
                  onClick={() => setInningsFilter(key)}
                >
                  Innings {innNum}
                </button>
              )
            })}
          </div>
        ) : null}
      </div>

      <ol className="ball-list">
        {visibleBalls.map((ball) => {
          const outcome = getOutcomeChip(ball)
          const aiEntry = aiCommentaryByDeliveryId?.get(ball.id) ?? null
          const hasReadyAi = aiEntry?.status === 'ready' && Boolean(aiEntry.text)
          const commentary = hasReadyAi ? aiEntry.text : ball.commentaryText
          const rowClass = ball.isWicket
            ? ' is-wicket'
            : ball.runsBatter === 4 || ball.runsBatter === 6
              ? ' is-boundary'
              : ''

          return (
            <li key={ball.seq} className={`ball-row${rowClass}`}>
              <div className="ball-over-col">
                <span className="ball-over-num">{formatBallLabel(ball)}</span>
                <span className="ball-inn-tag">Inn {ball.inningsNumber}</span>
              </div>

              <div className="ball-badge-col">
                <span
                  className={`ball-chip ball-${outcome.variant}`}
                  aria-label={outcome.title}
                  title={outcome.title}
                >
                  {outcome.label}
                </span>
              </div>

              <div className="ball-body-col">
                <div className="ball-matchup">
                  <strong>{ball.bowlerName || 'Bowler'}</strong>
                  <span aria-hidden="true"> to </span>
                  <strong>{ball.strikerName || 'Batter'}</strong>
                  {ball.isWicket && ball.dismissedPlayerName ? (
                    <span className="ball-wicket-label">
                      {' '}
                      · OUT: {ball.dismissedPlayerName}
                      {ball.wicketKind ? ` (${ball.wicketKind.replace('_', ' ')})` : ''}
                    </span>
                  ) : null}
                  {!ball.isLegalBall && ball.extraType ? (
                    <span className="ball-extra-note">
                      {' '}
                      · {ball.extraType.replace('_', ' ')}
                    </span>
                  ) : null}
                </div>

                <p className="ball-commentary">
                  {commentary || `${ball.totalRuns} run${ball.totalRuns === 1 ? '' : 's'}.`}
                  {hasReadyAi ? (
                    <span className="ai-tag" title={aiEntry.model || 'AI commentary'}>
                      AI
                    </span>
                  ) : null}
                </p>
              </div>
            </li>
          )
        })}
      </ol>

      {hasMoreHistory ? (
        <div className="feed-more-row">
          <button
            type="button"
            className="btn"
            onClick={onLoadMore}
            disabled={loadingMore}
          >
            {loadingMore ? 'Loading remaining deliveries…' : 'Sync remaining deliveries'}
          </button>
        </div>
      ) : null}
    </section>
  )
}
