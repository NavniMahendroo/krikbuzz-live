import { useCallback, useEffect, useMemo, useState } from 'react'
import { EmptyState, ErrorState, LoadingSkeleton } from '../components/AsyncState.jsx'
import { SimulatedBadge, StatusPill } from '../components/StatusPill.jsx'
import { useNetworkAndPwa } from '../hooks/usePwaInstall.js'
import { matchesApi } from '../lib/api.js'
import { formatInningsScore, formatScheduledTime, getInningsForSide } from '../lib/format.js'
import { listOfflineScorecards } from '../lib/offlineScorecardStore.js'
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

function formatOfflineTimestamp(isoString) {
  if (!isoString) return 'Unknown'
  const date = new Date(isoString)
  if (Number.isNaN(date.getTime())) return 'Unknown'
  try {
    return date.toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return isoString
  }
}

function OfflineSavedCard({ entry }) {
  const { matchId, match, scoreboard, lastSyncedAt, completedSummaryCount } = entry
  const href = `${matchPath(matchId)}?tab=scorecard`
  const innList = Array.isArray(scoreboard?.innings) ? scoreboard.innings : []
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
    <a href={href} className="card match-card" onClick={handleOpen}>
      <div className="match-card-top">
        <div className="masthead-actions">
          <span className="pill-offline">Offline Snapshot</span>
          <StatusPill status={match.status} />
        </div>
        <span className="match-card-format">
          {match.format} · {match.totalOvers} ov
        </span>
      </div>
      <h3 className="match-card-title">{match.title || matchId}</h3>
      <div className="match-teams">
        {innList.map((inn) => {
          const team = inn.battingTeamSide === 'A' ? match.teamA : match.teamB
          return (
            <div key={inn.inningsNumber} className="match-team-row">
              <span className="team-label">
                <span className="team-short">{team?.short || inn.battingTeamSide}</span>
                <span className="team-name">{team?.name || 'Team'}</span>
              </span>
              <span className="team-score">
                {inn.runs}/{inn.wickets}
                <span className="team-overs">({inn.overs} ov)</span>
              </span>
            </div>
          )
        })}
      </div>
      {match.resultSummary ? <p className="match-result-line">{match.resultSummary}</p> : null}
      <div className="match-card-meta">
        <span>Last synced {formatOfflineTimestamp(lastSyncedAt)}</span>
        <span>
          {completedSummaryCount > 0
            ? `${completedSummaryCount} AI ${completedSummaryCount === 1 ? 'summary' : 'summaries'} saved`
            : 'Scorecard cached'}
        </span>
      </div>
      <div className="match-card-cta">
        <span>Open saved scorecard</span>
        <span aria-hidden="true">→</span>
      </div>
    </a>
  )
}

export function MatchesPage() {
  const { isOnline } = useNetworkAndPwa()
  const [matches, setMatches] = useState([])
  const [offlineEntries, setOfflineEntries] = useState([])
  const [isOfflineMode, setIsOfflineMode] = useState(false)
  const [status, setStatus] = useState('loading')
  const [errorMessage, setErrorMessage] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [reloadToken, setReloadToken] = useState(0)

  useEffect(() => {
    let active = true
    let currentController = null
    let timerId = null

    const showOfflineFallback = (fallbackError = '') => {
      listOfflineScorecards()
        .then((saved) => {
          if (!active) return
          setOfflineEntries(saved)
          setIsOfflineMode(true)
          setErrorMessage(fallbackError)
          setStatus('offline')
        })
        .catch(() => {
          if (!active) return
          setOfflineEntries([])
          setIsOfflineMode(true)
          setErrorMessage(fallbackError || 'Unable to load saved offline scorecards.')
          setStatus('offline')
        })
    }

    const fetchSlate = ({ silent = false } = {}) => {
      if (!active) return
      if (!isOnline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
        if (!silent) showOfflineFallback()
        return
      }
      currentController?.abort()
      const controller = new AbortController()
      currentController = controller

      matchesApi
        .list({ signal: controller.signal })
        .then((res) => {
          if (!active || currentController !== controller) return
          setMatches(Array.isArray(res?.matches) ? res.matches : [])
          setIsOfflineMode(false)
          setStatus('ready')
          setErrorMessage('')
        })
        .catch((err) => {
          if (!active || err?.name === 'AbortError' || currentController !== controller) return
          if (!silent) {
            showOfflineFallback(err?.message || 'Unable to load matches right now.')
          }
        })
        .finally(() => {
          if (currentController === controller) {
            currentController = null
          }
        })
    }

    fetchSlate({ silent: false })

    // Only poll when online AND tab is visible — stop automatic polling while offline.
    if (isOnline) {
      timerId = window.setInterval(() => {
        if (document.visibilityState === 'visible' && navigator.onLine !== false) {
          fetchSlate({ silent: true })
        }
      }, 2000)
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && isOnline && navigator.onLine !== false) {
        fetchSlate({ silent: true })
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      active = false
      if (timerId !== null) window.clearInterval(timerId)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      currentController?.abort()
    }
  }, [reloadToken, isOnline])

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

      {status === 'offline' || isOfflineMode ? (
        <div className="section-block">
          <div className="offline-banner" role="status" aria-live="polite">
            <div className="offline-banner-copy">
              <div className="offline-banner-title">
                <span className="pill-offline">Offline</span>
                <span>Saved offline scorecards</span>
              </div>
              <p className="offline-banner-text">
                {errorMessage
                  ? `${errorMessage} Showing previously cached scorecards — data may be stale.`
                  : 'You are offline. Automatic polling is paused. Previously saved scorecards below may be stale.'}
              </p>
            </div>
            <div className="offline-banner-actions">
              <button type="button" className="btn btn-sm" onClick={handleRetry}>
                Retry sync
              </button>
            </div>
          </div>

          {offlineEntries.length === 0 ? (
            <EmptyState
              title="No offline scorecards saved yet"
              body="Open any match centre while online to save its public scorecard (and completed AI innings summaries) for offline viewing."
              action={
                <button type="button" className="btn" onClick={handleRetry}>
                  Retry connection
                </button>
              }
            />
          ) : (
            <div className="match-grid">
              {offlineEntries.map((entry) => (
                <OfflineSavedCard key={entry.matchId} entry={entry} />
              ))}
            </div>
          )}
        </div>
      ) : null}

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
