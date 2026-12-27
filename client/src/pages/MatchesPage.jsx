import { useCallback, useEffect, useMemo, useState } from 'react'
import { EmptyState, ErrorState, LoadingSkeleton } from '../components/AsyncState.jsx'
import { SimulatedBadge, StatusPill } from '../components/StatusPill.jsx'
import { matchesApi } from '../lib/api.js'
import { formatInningsScore, formatScheduledTime, getInningsForSide } from '../lib/format.js'
import { matchPath, navigate } from '../lib/router.js'

const STATUS_GROUPS = [
  { key: 'live', label: 'Live Now' },
  { key: 'upcoming', label: 'Upcoming Fixtures' },
  { key: 'completed', label: 'Completed Results' },
]

function MatchCard({ match }) {
  const href = matchPath(match.id)
  const teamAInnings = getInningsForSide(match.inningsSummary, 'A')
  const teamBInnings = getInningsForSide(match.inningsSummary, 'B')
  const teamAScore = formatInningsScore(teamAInnings)
  const teamBScore = formatInningsScore(teamBInnings)

  const handleOpen = (event) => {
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
    navigate(href)
  }

  return (
    <a
      href={href}
      className={`card match-card${match.status === 'live' ? ' is-live' : ''}`}
      onClick={handleOpen}
    >
      <div className="match-card-top">
        <div className="masthead-actions">
          <StatusPill status={match.status} />
          {match.isSimulated ? <SimulatedBadge label={match.simulationLabel} /> : null}
        </div>
        <span className="match-card-format">
          {match.format} · {match.totalOvers} ov
        </span>
      </div>

      <h3 className="match-card-title">{match.title}</h3>

      <div className="match-teams">
        <div className="match-team-row">
          <span className="team-label">
            <span className="team-short">{match.teamA?.short || 'TBA'}</span>
            <span className="team-name">{match.teamA?.name || 'Team A'}</span>
          </span>
          {teamAScore ? (
            <span className="team-score">
              {teamAScore.scoreText}
              <span className="team-overs">{teamAScore.oversText}</span>
            </span>
          ) : null}
        </div>

        <div className="match-team-row">
          <span className="team-label">
            <span className="team-short">{match.teamB?.short || 'TBA'}</span>
            <span className="team-name">{match.teamB?.name || 'Team B'}</span>
          </span>
          {teamBScore ? (
            <span className="team-score">
              {teamBScore.scoreText}
              <span className="team-overs">{teamBScore.oversText}</span>
            </span>
          ) : null}
        </div>
      </div>

      {match.resultSummary ? (
        <p className="match-result-line">{match.resultSummary}</p>
      ) : null}

      <div className="match-card-meta">
        <span>{match.venue || 'Venue TBD'}</span>
        <span>{formatScheduledTime(match.scheduledAt)}</span>
      </div>

      <div className="match-card-cta">
        <span>Open match centre</span>
        <span aria-hidden="true">→</span>
      </div>
    </a>
  )
}

export function MatchesPage() {
  const [matches, setMatches] = useState([])
  const [status, setStatus] = useState('loading')
  const [errorMessage, setErrorMessage] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [reloadToken, setReloadToken] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    let active = true

    matchesApi
      .list({ signal: controller.signal })
      .then((res) => {
        if (!active) return
        setMatches(Array.isArray(res?.matches) ? res.matches : [])
        setStatus('ready')
      })
      .catch((err) => {
        if (!active || err?.name === 'AbortError') return
        setErrorMessage(err?.message || 'Unable to load matches right now.')
        setStatus('error')
      })

    return () => {
      active = false
      controller.abort()
    }
  }, [reloadToken])

  const handleRetry = useCallback(() => {
    setStatus('loading')
    setErrorMessage('')
    setReloadToken((n) => n + 1)
  }, [])

  const grouped = useMemo(() => {
    const buckets = { live: [], upcoming: [], completed: [], other: [] }
    for (const match of matches) {
      const key = String(match.status || '').toLowerCase()
      if (key in buckets) {
        buckets[key].push(match)
      } else {
        buckets.other.push(match)
      }
    }
    return buckets
  }, [matches])

  return (
    <section>
      <header className="page-header">
        <p className="page-kicker">Today&rsquo;s Slate</p>
        <h1 className="page-title">Match Centre</h1>
        <p className="page-subtitle">
          Ball-by-ball coverage, scoreboards, and matchday analysis for every fixture on the
          card. Simulated fixtures are clearly marked.
        </p>
      </header>

      {status === 'loading' ? <LoadingSkeleton count={3} label="Loading fixtures" /> : null}

      {status === 'error' ? (
        <ErrorState
          title="Could not load matches"
          message={errorMessage}
          onRetry={handleRetry}
        />
      ) : null}

      {status === 'ready' && matches.length === 0 ? (
        <EmptyState
          title="No matches scheduled"
          body="There are currently no fixtures in the database. Check back once matches are published."
          action={
            <button type="button" className="btn" onClick={handleRetry}>
              Refresh slate
            </button>
          }
        />
      ) : null}

      {status === 'ready' && matches.length > 0 ? (
        <>
          <div className="matches-filter-bar" role="group" aria-label="Filter matches by status">
            {[
              { key: 'all', label: `All (${matches.length})` },
              { key: 'live', label: `Live (${grouped.live.length})` },
              { key: 'upcoming', label: `Upcoming (${grouped.upcoming.length})` },
              { key: 'completed', label: `Completed (${grouped.completed.length})` },
            ].map(({ key, label }) => (
              <button
                key={key}
                type="button"
                className={`filter-pill${statusFilter === key ? ' active' : ''}`}
                aria-pressed={statusFilter === key}
                onClick={() => setStatusFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>

          {STATUS_GROUPS.map(({ key, label }) => {
            if (statusFilter !== 'all' && statusFilter !== key) return null
            const items = grouped[key]
            if (items.length === 0) {
              if (statusFilter === key) {
                return (
                  <EmptyState
                    key={key}
                    title={`No ${key} matches`}
                    body="Switch back to All to browse every fixture on the slate."
                  />
                )
              }
              return null
            }
            return (
              <div key={key} className="section-block">
                <div className="section-heading">
                  <h2>{label}</h2>
                  <span className="section-count">
                    {items.length} {items.length === 1 ? 'match' : 'matches'}
                  </span>
                </div>
                <div className="match-grid">
                  {items.map((match) => (
                    <MatchCard key={match.id} match={match} />
                  ))}
                </div>
              </div>
            )
          })}

          {statusFilter === 'all' && grouped.other.length > 0 ? (
            <div className="section-block">
              <div className="section-heading">
                <h2>Other Fixtures</h2>
                <span className="section-count">
                  {grouped.other.length}{' '}
                  {grouped.other.length === 1 ? 'match' : 'matches'}
                </span>
              </div>
              <div className="match-grid">
                {grouped.other.map((match) => (
                  <MatchCard key={match.id} match={match} />
                ))}
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  )
}
