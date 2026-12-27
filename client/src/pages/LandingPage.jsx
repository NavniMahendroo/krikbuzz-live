import { useEffect, useMemo, useState } from 'react'
import { SimulatedBadge, StatusPill } from '../components/StatusPill.jsx'
import { useAuth } from '../context/authStore.js'
import { leaderboardApi, matchesApi } from '../lib/api.js'
import { formatInningsScore, formatScheduledTime, getInningsForSide } from '../lib/format.js'
import { matchPath, navigate } from '../lib/router.js'

function handleSpaClick(event, to) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return
  }
  event.preventDefault()
  navigate(to)
}

function getTeamBySide(match, side) {
  if (!match) return null
  return side === 'A' ? match.teamA : side === 'B' ? match.teamB : null
}

function formatShortBallChip(ball) {
  if (ball.isWicket) return { label: 'W', variant: 'wicket' }
  if (ball.extraType === 'wide') return { label: ball.runsExtras > 1 ? `${ball.runsExtras}Wd` : 'Wd', variant: 'extra' }
  if (ball.extraType === 'no_ball') return { label: ball.runsBatter > 0 ? `${ball.runsBatter}Nb` : 'Nb', variant: 'extra' }
  if (ball.extraType === 'bye') return { label: `${ball.runsExtras}B`, variant: 'extra' }
  if (ball.extraType === 'leg_bye') return { label: `${ball.runsExtras}Lb`, variant: 'extra' }
  if (ball.runsBatter === 6) return { label: '6', variant: 'six' }
  if (ball.runsBatter === 4) return { label: '4', variant: 'four' }
  if (ball.runsBatter === 0) return { label: '•', variant: 'dot' }
  return { label: String(ball.runsBatter), variant: 'run' }
}

function formatOverBall(item) {
  const overIdx = Math.max(0, (item.overNumber ?? 1) - 1)
  return `${overIdx}.${item.ballInOver ?? 0}`
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export function LandingPage() {
  const { user } = useAuth()
  const [matches, setMatches] = useState([])
  const [loadingMatches, setLoadingMatches] = useState(true)
  const [matchesError, setMatchesError] = useState('')

  const [spotlightDetail, setSpotlightDetail] = useState(null)
  const [analyticsMatch, setAnalyticsMatch] = useState(null)
  const [analytics, setAnalytics] = useState(null)
  const [commentaryMatch, setCommentaryMatch] = useState(null)
  const [commentaryItems, setCommentaryItems] = useState([])
  const [commentaryLoaded, setCommentaryLoaded] = useState(false)
  const [leaderboard, setLeaderboard] = useState(null)
  const [leaderboardLoaded, setLeaderboardLoaded] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    let active = true

    matchesApi
      .list({ signal: controller.signal })
      .then(async (res) => {
        if (!active) return
        const list = Array.isArray(res?.matches) ? res.matches : []
        setMatches(list)
        setLoadingMatches(false)

        if (list.length === 0) {
          setCommentaryLoaded(true)
          return
        }

        const live = list.find((m) => m.status === 'live') ?? null
        const completed = list.find((m) => m.status === 'completed') ?? null
        const primaryMatch = live ?? completed ?? list[0]
        // Prefer match with real deliveries for Analytics & Commentary previews
        const richMatch =
          (live && live.lastEventSeq > 0 ? live : null) ??
          (completed && completed.lastEventSeq > 0 ? completed : null) ??
          list.find((m) => m.lastEventSeq > 0) ??
          primaryMatch

        setAnalyticsMatch(richMatch)
        setCommentaryMatch(richMatch)

        // Fetch real spotlight detail, analytics, and commentary in parallel (best-effort)
        await Promise.allSettled([
          matchesApi.detail(primaryMatch.id, { signal: controller.signal }).then((detail) => {
            if (active && detail) setSpotlightDetail(detail)
          }),
          matchesApi.analytics(richMatch.id, { signal: controller.signal }).then((data) => {
            if (active && data) setAnalytics(data)
          }),
          matchesApi
            .commentary(richMatch.id, { sinceSeq: 0, limit: 100, signal: controller.signal })
            .then((data) => {
              if (!active) return
              const items = Array.isArray(data?.items) ? data.items : []
              // Prefer items with ready AI commentary, otherwise latest deliveries with honest fallback label
              const readyItems = items.filter((item) => item?.aiCommentary?.status === 'ready' && item?.aiCommentary?.text)
              const chosen =
                readyItems.length > 0
                  ? readyItems.slice(-4).reverse()
                  : items.slice(-4).reverse()
              setCommentaryItems(chosen)
              setCommentaryLoaded(true)
            }),
        ])
        if (active) setCommentaryLoaded(true)
      })
      .catch((err) => {
        if (!active || err?.name === 'AbortError') return
        setMatchesError(err?.message || 'Unable to load match fixtures right now.')
        setLoadingMatches(false)
        setCommentaryLoaded(true)
      })

    leaderboardApi
      .get({ limit: 5, signal: controller.signal })
      .then((res) => {
        if (!active) return
        setLeaderboard(res)
        setLeaderboardLoaded(true)
      })
      .catch(() => {
        if (active) setLeaderboardLoaded(true)
      })

    return () => {
      active = false
      controller.abort()
    }
  }, [])

  const liveMatch = useMemo(() => matches.find((m) => m.status === 'live') ?? null, [matches])
  const completedMatch = useMemo(() => matches.find((m) => m.status === 'completed') ?? null, [matches])
  const spotlightMatch = liveMatch ?? completedMatch ?? matches[0] ?? null
  const otherMatches = useMemo(
    () => matches.filter((m) => m.id !== spotlightMatch?.id).slice(0, 2),
    [matches, spotlightMatch],
  )
  const primaryMatchId = spotlightMatch?.id ?? null

  const spotlightScoreboard = spotlightDetail?.scoreboard ?? null
  const spotlightInnings = Array.isArray(spotlightScoreboard?.innings)
    ? spotlightScoreboard.innings
    : []
  const activeInnings =
    spotlightInnings.find((inn) => inn.inningsNumber === spotlightScoreboard?.currentInnings) ??
    spotlightInnings[spotlightInnings.length - 1] ??
    null
  const recentBalls = Array.isArray(activeInnings?.currentOverDeliveries)
    ? activeInnings.currentOverDeliveries.slice(-6)
    : []

  const winProb = analytics?.winProbability ?? null
  const hasProbs =
    winProb?.available &&
    Number.isFinite(winProb?.teamA?.probability) &&
    Number.isFinite(winProb?.teamB?.probability)
  const momentumPoints = Array.isArray(analytics?.momentum?.points)
    ? analytics.momentum.points.slice(-14)
    : []
  const readyAiCount = commentaryItems.filter(
    (item) => item?.aiCommentary?.status === 'ready' && item?.aiCommentary?.text,
  ).length
  const leaderboardEntries = Array.isArray(leaderboard?.entries) ? leaderboard.entries : []
  const ctaHref = (authedPath) => (user ? authedPath : '/auth')

  return (
    <div className="landing-page">
      {/* ====================================================================
          HERO — Full-Width Editorial Cricket Stadium Centrepiece
          ==================================================================== */}
      <section className="hero-band" aria-label="Krikbuzz Live hero">
        <img
          src="/hero-stadium.jpg"
          alt="Atmospheric cricket stadium at dusk with a batter playing a cover drive beside wooden stumps"
          className="hero-photo"
          width="1600"
          height="900"
        />
        <div className="hero-scrim" aria-hidden="true" />

        <div className="container hero-content">
          <p className="hero-eyebrow">
            <span className="hero-live-dot" aria-hidden="true" />
            Editorial Matchday · Ball-by-Ball · Real-Time
          </p>

          <h1 className="hero-headline">
            Every ball.
            <br />
            Every shift.
            <br />
            <span className="hero-headline-accent">Decoded live.</span>
          </h1>

          <p className="hero-copy">
            Ordered WebSocket ball-by-ball coverage, heuristic win probability and momentum
            curves, async AI commentary, over-run predictions, and moderated fan chat — built
            for how cricket is actually watched.
          </p>

          <div className="hero-cta-row">
            <a
              href={ctaHref('/matches')}
              className="btn hero-btn-primary"
              onClick={(e) => handleSpaClick(e, ctaHref('/matches'))}
            >
              Explore Matches
            </a>
            {primaryMatchId ? (
              <a
                href={ctaHref(matchPath(primaryMatchId))}
                className="btn hero-btn-secondary"
                onClick={(e) => handleSpaClick(e, ctaHref(matchPath(primaryMatchId)))}
              >
                {liveMatch ? 'Open Live Match Centre' : 'Explore Match Centre'}
              </a>
            ) : null}
            {!user ? (
              <a
                href="/auth"
                className="btn hero-btn-ghost"
                onClick={(e) => handleSpaClick(e, '/auth')}
              >
                Sign In
              </a>
            ) : (
              <a
                href="/leaderboard"
                className="btn hero-btn-ghost"
                onClick={(e) => handleSpaClick(e, '/leaderboard')}
              >
                Leaderboard
              </a>
            )}
          </div>

          {spotlightMatch ? (
            <a
              href={ctaHref(matchPath(spotlightMatch.id))}
              className="hero-ticker"
              onClick={(e) => handleSpaClick(e, ctaHref(matchPath(spotlightMatch.id)))}
            >
              <div className="hero-ticker-meta">
                <StatusPill status={spotlightMatch.status} />
                {spotlightMatch.isSimulated ? (
                  <SimulatedBadge label={spotlightMatch.simulationLabel} />
                ) : null}
                <span className="hero-ticker-format">
                  {spotlightMatch.format} · {spotlightMatch.totalOvers} ov
                </span>
              </div>
              <div className="hero-ticker-score">
                <span className="hero-ticker-team">{spotlightMatch.teamA?.short || 'A'}</span>
                <span className="hero-ticker-vs">vs</span>
                <span className="hero-ticker-team">{spotlightMatch.teamB?.short || 'B'}</span>
                {(() => {
                  const innA = getInningsForSide(spotlightMatch.inningsSummary, 'A')
                  const scoreA = formatInningsScore(innA)
                  return scoreA ? (
                    <span className="hero-ticker-figures">
                      {scoreA.scoreText} <span className="hero-ticker-overs">{scoreA.oversText}</span>
                    </span>
                  ) : null
                })()}
              </div>
              <span className="hero-ticker-cta" aria-hidden="true">
                Match Centre →
              </span>
            </a>
          ) : null}
        </div>
      </section>

      {/* ====================================================================
          1. LIVE MATCH SPOTLIGHT
          ==================================================================== */}
      <section id="spotlight" className="landing-section container" aria-labelledby="spotlight-heading">
        <div className="landing-section-head">
          <div>
            <p className="page-kicker">Matchday Spotlight</p>
            <h2 id="spotlight-heading" className="landing-section-title">
              {liveMatch ? 'Live on the field' : 'Featured fixture'}
            </h2>
          </div>
          <a
            href={ctaHref('/matches')}
            className="landing-text-link"
            onClick={(e) => handleSpaClick(e, ctaHref('/matches'))}
          >
            All fixtures →
          </a>
        </div>

        {loadingMatches ? (
          <div className="skeleton-card" aria-label="Loading live match spotlight" />
        ) : matchesError ? (
          <p className="alert alert-error" role="alert">
            {matchesError}
          </p>
        ) : spotlightMatch ? (
          <div className="spotlight-layout">
            <a
              href={ctaHref(matchPath(spotlightMatch.id))}
              className="spotlight-main"
              onClick={(e) => handleSpaClick(e, ctaHref(matchPath(spotlightMatch.id)))}
            >
              <div className="spotlight-badges">
                <StatusPill status={spotlightMatch.status} />
                {spotlightMatch.isSimulated ? (
                  <SimulatedBadge label={spotlightMatch.simulationLabel} />
                ) : null}
                <span className="match-card-format">
                  {spotlightMatch.format} · {spotlightMatch.totalOvers} ov
                </span>
              </div>

              <h3 className="spotlight-title">{spotlightMatch.title}</h3>
              <p className="spotlight-venue">
                {spotlightMatch.venue || 'Venue TBD'} · {formatScheduledTime(spotlightMatch.scheduledAt)}
              </p>

              <div className="spotlight-innings-row">
                {['A', 'B'].map((side) => {
                  const team = getTeamBySide(spotlightMatch, side)
                  const inn = getInningsForSide(spotlightMatch.inningsSummary, side)
                  const score = formatInningsScore(inn)
                  return (
                    <div key={side} className="spotlight-team-block">
                      <span className="spotlight-team-code">{team?.short || side}</span>
                      <span className="spotlight-team-name">{team?.name || `Team ${side}`}</span>
                      <span className="spotlight-team-score">
                        {score ? (
                          <>
                            {score.scoreText}{' '}
                            <span className="spotlight-team-overs">{score.oversText}</span>
                          </>
                        ) : spotlightMatch.status === 'upcoming' ? (
                          <span className="spotlight-yet">Scheduled</span>
                        ) : (
                          <span className="spotlight-yet">Yet to bat</span>
                        )}
                      </span>
                    </div>
                  )
                })}
              </div>

              {spotlightMatch.resultSummary ? (
                <p className="spotlight-result">{spotlightMatch.resultSummary}</p>
              ) : activeInnings && activeInnings.runRate > 0 ? (
                <p className="spotlight-result">
                  Current run rate: <strong>{activeInnings.runRate.toFixed(2)}</strong>
                  {activeInnings.activeState?.striker ? (
                    <> · At the crease: {activeInnings.activeState.striker.name}*</>
                  ) : null}
                </p>
              ) : null}

              {recentBalls.length > 0 ? (
                <div className="spotlight-over-strip">
                  <span className="mc-crease-role">
                    This over ({activeInnings?.activeState?.overNumber ?? 1})
                  </span>
                  <div className="mc-over-chips">
                    {recentBalls.map((ball) => {
                      const chip = formatShortBallChip(ball)
                      return (
                        <span key={ball.seq} className={`ball-chip ball-${chip.variant}`}>
                          {chip.label}
                        </span>
                      )
                    })}
                  </div>
                </div>
              ) : null}

              <span className="spotlight-cta">Enter Match Centre →</span>
            </a>

            {otherMatches.length > 0 ? (
              <div className="spotlight-side">
                {otherMatches.map((m) => {
                  const innA = getInningsForSide(m.inningsSummary, 'A')
                  const innB = getInningsForSide(m.inningsSummary, 'B')
                  const scoreA = formatInningsScore(innA)
                  const scoreB = formatInningsScore(innB)
                  return (
                    <a
                      key={m.id}
                      href={ctaHref(matchPath(m.id))}
                      className="spotlight-mini-card"
                      onClick={(e) => handleSpaClick(e, ctaHref(matchPath(m.id)))}
                    >
                      <div className="match-card-top">
                        <div className="pill-group">
                          <StatusPill status={m.status} />
                          {m.isSimulated ? <SimulatedBadge label={m.simulationLabel} /> : null}
                        </div>
                        <span className="match-card-format">{m.format}</span>
                      </div>
                      <h3 className="spotlight-mini-title">{m.title}</h3>
                      <div className="spotlight-mini-scores">
                        <span>
                          <strong>{m.teamA?.short}</strong> {scoreA ? `${scoreA.scoreText} ${scoreA.oversText}` : '—'}
                        </span>
                        <span>
                          <strong>{m.teamB?.short}</strong> {scoreB ? `${scoreB.scoreText} ${scoreB.oversText}` : '—'}
                        </span>
                      </div>
                      {m.resultSummary ? (
                        <p className="spotlight-mini-result">{m.resultSummary}</p>
                      ) : (
                        <p className="spotlight-mini-result">{m.venue}</p>
                      )}
                    </a>
                  )
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {/* ====================================================================
          2. THE MATCH, DECODED — Real Win Probability & Momentum
          ==================================================================== */}
      <section id="decoded" className="landing-band" aria-labelledby="decoded-heading">
        <div className="container landing-decoded-grid">
          <div className="landing-decoded-copy">
            <p className="page-kicker">Analytics · Heuristic Model</p>
            <h2 id="decoded-heading" className="landing-section-title">
              The match, decoded
            </h2>
            <p className="landing-lead">
              Every delivery recomputes momentum swings and win probability directly from
              persisted innings state — never fabricated numbers. Live win probability is a
              deterministic <strong>heuristic estimate</strong> ({analytics?.winProbability?.methodologyVersion || 'heuristic-t20-v1'}),
              not calibrated AI.
            </p>
            <div className="landing-inline-links">
              {analyticsMatch ? (
                <>
                  <a
                    href={ctaHref(matchPath(analyticsMatch.id, 'analytics'))}
                    className="btn btn-primary btn-sm"
                    onClick={(e) => handleSpaClick(e, ctaHref(matchPath(analyticsMatch.id, 'analytics')))}
                  >
                    Open Analytics
                  </a>
                  <a
                    href={ctaHref(matchPath(analyticsMatch.id, 'ask'))}
                    className="btn btn-ghost btn-sm"
                    onClick={(e) => handleSpaClick(e, ctaHref(matchPath(analyticsMatch.id, 'ask')))}
                  >
                    Ask Match AI
                  </a>
                </>
              ) : null}
            </div>
          </div>

          <div className="decoded-panel card">
            <div className="decoded-panel-head">
              <span className="decoded-panel-label">
                {analyticsMatch ? `${analyticsMatch.teamA?.short} vs ${analyticsMatch.teamB?.short}` : 'Match Analytics'}
              </span>
              <span className={winProb?.state === 'final' ? 'pill pill-completed' : 'pill pill-estimate'}>
                {winProb?.state === 'final' ? 'Final result' : 'Heuristic estimate'}
              </span>
            </div>

            {hasProbs ? (
              <>
                <div className="decoded-prob-row">
                  <div className="decoded-prob-team">
                    <span className="wp-swatch wp-swatch-a" aria-hidden="true" />
                    <span>{analyticsMatch?.teamA?.short || 'A'}</span>
                    <strong className="decoded-prob-pct">{winProb.teamA.probability.toFixed(1)}%</strong>
                  </div>
                  <div className="decoded-prob-team">
                    <strong className="decoded-prob-pct">{winProb.teamB.probability.toFixed(1)}%</strong>
                    <span>{analyticsMatch?.teamB?.short || 'B'}</span>
                    <span className="wp-swatch wp-swatch-b" aria-hidden="true" />
                  </div>
                </div>
                <div
                  className="wp-bar"
                  role="img"
                  aria-label={`${analyticsMatch?.teamA?.name || 'Team A'} ${winProb.teamA.probability.toFixed(1)}%, ${analyticsMatch?.teamB?.name || 'Team B'} ${winProb.teamB.probability.toFixed(1)}%`}
                >
                  <div
                    className="wp-segment wp-segment-a"
                    style={{ width: `${clamp(winProb.teamA.probability, 0, 100)}%` }}
                  />
                  <div
                    className="wp-segment wp-segment-b"
                    style={{ width: `${clamp(winProb.teamB.probability, 0, 100)}%` }}
                  />
                </div>
              </>
            ) : (
              <p className="analytics-note">
                Win probability will appear as soon as match analytics load.
              </p>
            )}

            {momentumPoints.length > 0 ? (
              <div className="decoded-momentum">
                <div className="decoded-momentum-head">
                  <span className="mc-crease-role">Over-by-over momentum (latest {momentumPoints.length})</span>
                </div>
                <div className="decoded-bars" role="img" aria-label={`Momentum trend across ${momentumPoints.length} overs`}>
                  {momentumPoints.map((pt) => {
                    const pct = Math.max(8, Math.min(100, Math.abs(pt.score)))
                    const positive = pt.score >= 0
                    return (
                      <div
                        key={`${pt.inningsNumber}-${pt.overNumber}`}
                        className="decoded-bar-col"
                        title={`Inn ${pt.inningsNumber} Ov ${pt.overNumber}: ${pt.runs}/${pt.wickets} (score ${pt.score.toFixed(1)})`}
                      >
                        <div className="decoded-bar-half is-top">
                          {positive ? (
                            <span className="decoded-bar is-a" style={{ height: `${pct}%` }} />
                          ) : null}
                        </div>
                        <div className="decoded-bar-half is-bottom">
                          {!positive ? (
                            <span className="decoded-bar is-b" style={{ height: `${pct}%` }} />
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : (
              <p className="analytics-note">
                Momentum bars populate once deliveries are bowled in the match.
              </p>
            )}
          </div>
        </div>
      </section>

      {/* ====================================================================
          3. AI COMMENTARY — Strictly Real Persisted Deliveries
          ==================================================================== */}
      <section id="commentary" className="landing-section container" aria-labelledby="commentary-heading">
        <div className="landing-section-head">
          <div>
            <p className="page-kicker">Async AI Commentary</p>
            <h2 id="commentary-heading" className="landing-section-title">
              From the commentary box
            </h2>
          </div>
          {commentaryMatch ? (
            <a
              href={ctaHref(matchPath(commentaryMatch.id, 'feed'))}
              className="landing-text-link"
              onClick={(e) => handleSpaClick(e, ctaHref(matchPath(commentaryMatch.id, 'feed')))}
            >
              Full ball-by-ball →
            </a>
          ) : null}
        </div>

        <p className="landing-section-note">
          AI commentary runs asynchronously after each delivery commits so live scoring never
          blocks. When AI is pending or unavailable, deterministic fallback commentary is
          shown honestly.
          {commentaryLoaded && commentaryItems.length > 0 ? (
            <>
              {' '}
              Showing <strong>{commentaryMatch?.title}</strong> (
              {readyAiCount > 0 ? `${readyAiCount} AI-generated` : 'fallback commentary'}).
            </>
          ) : null}
        </p>

        {!commentaryLoaded ? (
          <div className="skeleton-card" aria-label="Loading commentary preview" />
        ) : commentaryItems.length === 0 ? (
          <div className="state-panel">
            <p className="state-body">
              No persisted deliveries are available yet for a commentary preview. Open a live
              match to start scoring.
            </p>
          </div>
        ) : (
          <ol className="comm-strip">
            {commentaryItems.map((item) => {
              const isAiReady =
                item?.aiCommentary?.status === 'ready' && Boolean(item?.aiCommentary?.text)
              const aiStatus = item?.aiCommentary?.status ?? 'pending'
              const text = isAiReady ? item.aiCommentary.text : item.fallbackCommentary
              return (
                <li key={item.deliveryId ?? item.seq} className="comm-entry">
                  <div className="comm-entry-meta">
                    <span className="comm-over">
                      Inn {item.inningsNumber} · {formatOverBall(item)}
                    </span>
                    <span className={isAiReady ? 'ai-tag' : 'pill pill-simulated'}>
                      {isAiReady
                        ? 'AI Generated'
                        : aiStatus === 'failed' || aiStatus === 'unavailable'
                          ? 'Fallback · AI unavailable'
                          : 'Fallback · AI pending'}
                    </span>
                  </div>
                  <p className="comm-entry-text">{text || 'Delivery recorded.'}</p>
                </li>
              )
            })}
          </ol>
        )}
      </section>

      {/* ====================================================================
          4. MAKE YOUR CALL — Predictions Editorial Split
          ==================================================================== */}
      <section id="predictions" className="landing-band" aria-labelledby="predictions-heading">
        <div className="container call-layout">
          <div className="call-copy">
            <p className="page-kicker">Over Predictions</p>
            <h2 id="predictions-heading" className="landing-section-title">
              Make your call before the first ball
            </h2>
            <p className="landing-lead">
              Call the run range for any unstarted over. Predictions lock automatically on the
              very first delivery (including wides and no-balls) and settle the moment six
              legal balls complete.
            </p>
            <div className="landing-inline-links">
              {primaryMatchId ? (
                <a
                  href={ctaHref(matchPath(primaryMatchId, 'predictions'))}
                  className="btn btn-primary btn-sm"
                  onClick={(e) => handleSpaClick(e, ctaHref(matchPath(primaryMatchId, 'predictions')))}
                >
                  Open Predictions
                </a>
              ) : null}
              <a
                href={ctaHref('/leaderboard')}
                className="btn btn-ghost btn-sm"
                onClick={(e) => handleSpaClick(e, ctaHref('/leaderboard'))}
              >
                View Standings
              </a>
            </div>
          </div>

          <div className="call-rules">
            <div className="call-bucket-row">
              <div className="call-bucket">
                <span className="call-bucket-range">0–5</span>
                <span className="call-bucket-desc">Quiet over</span>
              </div>
              <div className="call-bucket is-featured">
                <span className="call-bucket-range">6–10</span>
                <span className="call-bucket-desc">Steady over</span>
              </div>
              <div className="call-bucket">
                <span className="call-bucket-range">11+</span>
                <span className="call-bucket-desc">Big over</span>
              </div>
            </div>

            <dl className="call-scoring-strip">
              <div>
                <dt>Exact Hit</dt>
                <dd>+10 pts</dd>
              </div>
              <div>
                <dt>Adjacent</dt>
                <dd>+3 pts</dd>
              </div>
              <div>
                <dt>Miss</dt>
                <dd>0 pts</dd>
              </div>
              <div>
                <dt>Streaks</dt>
                <dd>Exact only</dd>
              </div>
            </dl>
          </div>
        </div>
      </section>

      {/* ====================================================================
          5. FAN EXPERIENCE — Live Leaderboard + Moderated Chat
          ==================================================================== */}
      <section id="fans" className="landing-section container" aria-labelledby="fans-heading">
        <div className="landing-section-head">
          <div>
            <p className="page-kicker">Community</p>
            <h2 id="fans-heading" className="landing-section-title">
              Built for matchday fans
            </h2>
          </div>
        </div>

        <div className="fan-split">
          <div className="fan-column">
            <div className="fan-col-head">
              <h3 className="fan-col-title">Prediction Leaderboard</h3>
              <a
                href={ctaHref('/leaderboard')}
                className="landing-text-link"
                onClick={(e) => handleSpaClick(e, ctaHref('/leaderboard'))}
              >
                Full table →
              </a>
            </div>

            {!leaderboardLoaded ? (
              <div className="skeleton-card" />
            ) : leaderboardEntries.length === 0 ? (
              <div className="fan-empty">
                <p>
                  No fans have settled predictions yet. Sign up, call an over in the Match
                  Centre, and claim the top spot.
                </p>
                <a
                  href={user ? '/matches' : '/auth'}
                  className="btn btn-sm btn-primary"
                  onClick={(e) => handleSpaClick(e, user ? '/matches' : '/auth')}
                >
                  {user ? 'Go to Matches' : 'Create fan account'}
                </a>
              </div>
            ) : (
              <ol className="fan-lb-preview">
                {leaderboardEntries.map((entry) => (
                  <li key={`${entry.rank}-${entry.name}`} className="fan-lb-row">
                    <span className="fan-lb-rank">#{entry.rank}</span>
                    <span className="fan-lb-name">{entry.name}</span>
                    <span className="fan-lb-meta">
                      {entry.exactCount} exact · streak {entry.bestStreak}
                    </span>
                    <strong className="fan-lb-pts">{entry.totalPoints} pts</strong>
                  </li>
                ))}
              </ol>
            )}
          </div>

          <div className="fan-column fan-chat-callout">
            <div className="fan-col-head">
              <h3 className="fan-col-title">AI-Moderated Live Chat</h3>
              <span className="pill pill-simulated">Fail-closed</span>
            </div>
            <p className="landing-lead">
              Every message passes server-side Gemini moderation before it appears in the
              match thread. Rate-limited at 5 messages per 10 seconds with admin soft-delete
              broadcast live over WebSockets.
            </p>
            <div className="landing-inline-links">
              {primaryMatchId ? (
                <a
                  href={ctaHref(matchPath(primaryMatchId, 'chat'))}
                  className="btn btn-primary btn-sm"
                  onClick={(e) => handleSpaClick(e, ctaHref(matchPath(primaryMatchId, 'chat')))}
                >
                  Join Match Chat
                </a>
              ) : null}
              <a
                href="/auth"
                className="btn btn-ghost btn-sm"
                onClick={(e) => handleSpaClick(e, '/auth')}
              >
                {user ? 'Account' : 'Sign in to chat'}
              </a>
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}
